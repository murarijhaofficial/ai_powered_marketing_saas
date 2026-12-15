import { sql } from "drizzle-orm";
import { createProviderRegistry, providerRegistry } from "@marketing/contracts";
import type { DatabaseConnection, DatabaseSession } from "./connection.ts";
import { connectionDecisionDeadline } from "./connection-authorization.ts";
import { createCredentialCipher } from "./credential-encryption.ts";
import { failure } from "./errors.ts";
import type { OAuthProviderBinding, OAuthWorkspaceSession } from "./oauth-transactions.ts";
import { metaFixtureReservationVersion, requireRuntimeSchema } from "./schema-version.ts";
import { authenticateScopedCredential, writeScopedCredential } from "./workspace-credentials.ts";

export type FixtureAsset = Readonly<{ provider: "facebook" | "instagram"; id: string; pageId: string }>;
type Evidence = Readonly<{
  intentId: string;
  scope: OAuthWorkspaceSession;
  asset: FixtureAsset;
  expiresAtMs: number;
  deadline: number;
  isCurrent: () => boolean;
}>;
type Reservation = { binding_id: string; shard_id: string; routing_version: number; primary_ref: string; deadline: string };
const capability = "account_discovery";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const assetId = /^[1-9][0-9]{0,19}$/;

export function createMetaFixtureActivation(control: DatabaseConnection, binding: OAuthProviderBinding,
  tenant: { reference: string; connection: DatabaseConnection }, keyRing: unknown) {
  function requireFixture() {
    if (process.env.NODE_ENV !== "test" || !process.env.NODE_TEST_CONTEXT || binding.provider !== "meta-fixture" ||
        binding.issuer !== "https://meta-login.fixture.invalid" ||
        binding.redirectUri !== "https://meta-client.fixture.invalid/v1/oauth/meta/callback") throw failure("configuration");
  }
  requireFixture();
  const registry = createProviderRegistry([{ id: "synthetic", displayName: "Meta fixture storage", enabled: true,
    synthetic: true, accountTypes: ["account"], resourceTypes: ["resource"], authentication: ["oauth2"],
    capabilities: [capability], configuration: [], adapterVersion: 1 }], "test");
  const adapter = { providerId: "synthetic", version: 1, implementedCapabilities: [capability] } as const;
  const cipher = createCredentialCipher(keyRing);
  const disabledProviders = new Set(providerRegistry.list().filter(({ enabled }) => !enabled).map(({ id }) => id));

  async function reservation(db: DatabaseSession, evidence: Evidence, reserve: boolean) {
    if (await requireRuntimeSchema(db, "control") < metaFixtureReservationVersion) throw failure("schema_version");
    const { scope, intentId, asset } = evidence;
    const { rows: [row] } = await db.execute<Reservation>(sql`
      select * from control.meta_fixture_reservation(${scope.sessionDigest}, ${scope.organizationId}::uuid,
        ${scope.workspaceId}::uuid, ${intentId}::uuid, ${binding.issuer}, ${binding.redirectUri},
        ${asset.provider}, ${asset.id}, ${asset.pageId}, ${reserve})`);
    if (!row || row.primary_ref !== tenant.reference) throw failure("permission");
    return row;
  }

  return async function activate(evidence: Evidence) {
    const { scope, intentId, asset, deadline, expiresAtMs, isCurrent } = evidence;
    function revalidate() {
      requireFixture();
      if (!(performance.now() < deadline) || !(Date.now() < expiresAtMs) || !isCurrent()) throw failure("permission");
    }
    if (!uuid.test(intentId) || !assetId.test(asset.id) || !assetId.test(asset.pageId) ||
        (asset.provider !== "facebook" && asset.provider !== "instagram") ||
        !disabledProviders.has(asset.provider) ||
        !registry.supports("synthetic", adapter, "active", [capability], capability)) throw failure("permission");
    revalidate();
    const held = await control.transaction(false, (db) => reservation(db, evidence, true));
    return control.transaction(false, async (db) => {
      const locked = await reservation(db, evidence, false);
      if (locked.binding_id !== held.binding_id || locked.shard_id !== held.shard_id ||
          locked.routing_version !== held.routing_version) throw failure("permission");
      await db.execute(sql`select set_config('idle_in_transaction_session_timeout', '4s', true)`);
      revalidate();

      return tenant.connection.transaction(false, async (shard) => {
        if (await requireRuntimeSchema(shard, "tenant") < 10) throw failure("schema_version");
        await shard.execute(sql`select set_config('app.organization_id', ${scope.organizationId}, true),
          set_config('app.workspace_id', ${scope.workspaceId}, true),
          set_config('app.authorization_expires_at', least(${locked.deadline}::timestamptz,
            to_timestamp(${expiresAtMs}::double precision / 1000))::text, true)`);
        const { rows: [route] } = await shard.execute<{ matches: boolean }>(sql`
          select tenant.route_matches(${locked.shard_id}::uuid, ${locked.routing_version}::integer, true) as matches`);
        if (!route?.matches) throw failure("stale_route");
        await shard.execute(sql`insert into tenant.provider_connections (id, organization_id, workspace_id, provider)
          values (${intentId}::uuid, ${scope.organizationId}::uuid, ${scope.workspaceId}::uuid, 'synthetic')
          on conflict (id) do nothing`);
        const { rows: [entry] } = await shard.execute<{ provider: string; status: string; revision: number; binding_id: string | null }>(sql`
          select provider, status, authorization_revision as revision, binding_id
          from tenant.provider_connections where id = ${intentId}::uuid for update`);
        revalidate();
        if (entry?.provider !== "synthetic" || await connectionDecisionDeadline(shard) <= performance.now()) {
          throw failure("permission");
        }
        const connection = { id: intentId, bindingId: locked.binding_id, revision: 2, provider: "synthetic" } as const;
        if (entry.status === "pending" && entry.revision === 1 && entry.binding_id === null) {
          const result = await shard.execute(sql`update tenant.provider_connections set status = 'active',
            authorization_revision = 2, binding_id = ${connection.bindingId}::uuid
            where id = ${intentId}::uuid and status = 'pending' and authorization_revision = 1 returning id`);
          if (!result.rows[0]) throw failure("conflict");
          // The inspected synthetic User grant is the sole requirement for account discovery.
          const token = Buffer.from("fixture-access");
          try {
            await writeScopedCredential(shard, cipher, scope, connection, 0, expiresAtMs, token);
          } finally {
            token.fill(0);
          }
        } else if (entry.status === "active" && entry.revision === 2 && entry.binding_id === connection.bindingId) {
          const { rows: [receipt] } = await shard.execute<{ expires_at_ms: string; envelope: unknown }>(sql`
            select expires_at_ms, envelope
            from tenant.read_provider_credential(${intentId}::uuid, ${connection.bindingId}::uuid, 2, 1)`);
          if (receipt?.expires_at_ms !== String(expiresAtMs)) throw failure("conflict");
          const payload = authenticateScopedCredential(cipher, { organizationId: scope.organizationId, workspaceId: scope.workspaceId,
            connectionId: intentId, provider: "synthetic", purpose: "access_token" }, receipt.envelope,
          { connectionId: intentId, connectionRevision: 2, credentialRevision: 1 }, receipt.expires_at_ms);
          payload.fill(0);
        } else {
          throw failure("conflict");
        }
        revalidate();
        return { connectionId: intentId, revision: 2, status: "active" as const };
      });
    });
  };
}
