import { createCipheriv, createDecipheriv, createHash, createSecretKey, randomBytes } from "node:crypto";
import { sql } from "drizzle-orm";
import type { DatabaseConnection, DatabaseSession } from "./connection.ts";
import { databaseError, failure } from "./errors.ts";
import { oauthTransactionVersion, requireRuntimeSchema } from "./schema-version.ts";

/** Construct from trusted server configuration, independently of callback input. */
export type OAuthProviderBinding = Readonly<{
  provider: string;
  issuer: string;
  redirectUri: string;
}>;

export type OAuthWorkspaceSession = Readonly<{
  /** Digest derived from the presented session cookie by the authentication boundary. */
  sessionDigest: string;
  organizationId: string;
  workspaceId: string;
  requestId: string;
}>;

export type OAuthStart = Readonly<{
  intentId: string;
  state: string;
  challenge: string;
  challengeMethod: "S256";
}>;

export type OAuthClaim = Readonly<{
  intentId: string;
  /** Sensitive. Keep inside the eventual exchange adapter. */
  verifier: string;
  /** Conservative monotonic deadline covering both the intent and session. */
  deadline: number;
}>;

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
function configuredUrl(value: string, issuer: boolean) {
  const parsed = typeof value === "string" && value.length <= 2048 && URL.parse(value);
  return parsed && value.startsWith("https://") && !/[\s\\#]/u.test(value) &&
    !parsed.username && !parsed.password && (!issuer || !value.includes("?")) &&
    (parsed.href === value || (issuer && parsed.href === `${value}/`));
}

/** Internal control-primary store. No package export, request handlers, or provider traffic. */
export function createOAuthTransactionStore(control: DatabaseConnection, binding: OAuthProviderBinding, verifierKey: Uint8Array) {
  const { provider, issuer, redirectUri } = binding;
  if (typeof provider !== "string" || !/^[a-z][a-z0-9_-]{0,63}$/.test(provider) ||
      !configuredUrl(issuer, true) || !configuredUrl(redirectUri, false) ||
      !(verifierKey instanceof Uint8Array) || verifierKey.byteLength !== 32) throw failure("configuration");
  const key = createSecretKey(verifierKey);

  function aad(scope: OAuthWorkspaceSession, stateHash: string) {
    return Buffer.from(JSON.stringify(["marketing-saas/oauth-pkce/v1", stateHash, scope.sessionDigest,
      scope.organizationId.toLowerCase(), scope.workspaceId.toLowerCase(), provider, issuer, redirectUri]));
  }

  async function run<T>(scope: OAuthWorkspaceSession, operation: (db: DatabaseSession) => Promise<T>): Promise<T | null> {
    if (typeof scope.sessionDigest !== "string" || !/^[0-9a-f]{64}$/.test(scope.sessionDigest) ||
        ![scope.organizationId, scope.workspaceId, scope.requestId].every((id) => typeof id === "string" && uuid.test(id))) return null;
    try {
      return await control.transaction(false, async (db) => {
        if (await requireRuntimeSchema(db, "control") < oauthTransactionVersion) throw failure("schema_version");
        return operation(db);
      });
    } catch (error) {
      throw databaseError(error);
    }
  }

  function parameters(scope: OAuthWorkspaceSession) {
    return sql`${scope.sessionDigest}, ${scope.organizationId}::uuid, ${scope.workspaceId}::uuid,
      ${provider}, ${issuer}, ${redirectUri}`;
  }

  function transition(db: DatabaseSession, scope: OAuthWorkspaceSession, stateHash: string | null, intentId: string | null,
    next: "claimed" | "cancelled" | "completed" | "failed") {
    return db.execute<{ id: string; envelope: Buffer | null; remaining_ms: number }>(sql`
      select * from control.oauth_transition(${parameters(scope)}, ${stateHash}, ${intentId}::uuid,
        ${next}, ${scope.requestId}::uuid)`);
  }

  return {
    async start(scope: OAuthWorkspaceSession): Promise<OAuthStart | null> {
      return run(scope, async (db) => {
        const state = randomBytes(32).toString("base64url");
        const stateHash = digest(state);
        const verifier = randomBytes(32);
        const nonce = randomBytes(12);
        try {
          const challenge = createHash("sha256").update(verifier.toString("base64url")).digest("base64url");
          const cipher = createCipheriv("aes-256-gcm", key, nonce).setAAD(aad(scope, stateHash));
          const envelope = Buffer.concat([Buffer.from([1]), nonce, cipher.update(verifier), cipher.final(), cipher.getAuthTag()]);
          const { rows: [row] } = await db.execute<{ id: string | null }>(sql`
            select control.oauth_start(${parameters(scope)}, ${stateHash}, ${envelope}, ${scope.requestId}::uuid) as id`);
          return row?.id ? { intentId: row.id, state, challenge, challengeMethod: "S256" } : null;
        } finally {
          verifier.fill(0);
        }
      });
    },
    async claim(scope: OAuthWorkspaceSession, callback: {
      state: string; provider: string; issuer: string; redirectUri: string;
    }): Promise<OAuthClaim | null> {
      if (callback.provider !== provider || callback.issuer !== issuer || callback.redirectUri !== redirectUri ||
          typeof callback.state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(callback.state)) return null;
      const stateHash = digest(callback.state);
      const startedAt = performance.now();
      const claim = await run(scope, async (db) => {
        const { rows: [row] } = await transition(db, scope, stateHash, null, "claimed");
        if (!row) return null;
        const envelope = row.envelope;
        if (!Buffer.isBuffer(envelope) || envelope.length !== 61 || envelope[0] !== 1) throw failure("unexpected");
        const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(1, 13))
          .setAAD(aad(scope, stateHash)).setAuthTag(envelope.subarray(45));
        const verifier = decipher.update(envelope.subarray(13, 45));
        try {
          decipher.final();
          return { intentId: row.id, verifier: verifier.toString("base64url"), deadline: startedAt + row.remaining_ms };
        } finally {
          verifier.fill(0);
        }
      });
      return claim && performance.now() < claim.deadline ? claim : null;
    },
    async cancel(scope: OAuthWorkspaceSession, state: string) {
      if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state)) return false;
      return (await run(scope, async (db) => !!(await transition(db, scope, digest(state), null, "cancelled")).rows[0])) ?? false;
    },
    async finish(scope: OAuthWorkspaceSession, intentId: string, result: "completed" | "failed") {
      if (typeof intentId !== "string" || !uuid.test(intentId) || (result !== "completed" && result !== "failed")) return false;
      return (await run(scope, async (db) => !!(await transition(db, scope, null, intentId, result)).rows[0])) ?? false;
    },
  };
}
