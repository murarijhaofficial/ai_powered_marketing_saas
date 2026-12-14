import { sql } from "drizzle-orm";
import { connectionDecisionDeadline } from "./connection-authorization.ts";
import type { DatabaseSession } from "./connection.ts";
import type { createCredentialCipher } from "./credential-encryption.ts";
import { failure } from "./errors.ts";
import type { WorkspaceScope } from "./tenant-context.ts";
import type { authorizeBoundConnection } from "./workspace-connections.ts";

type BoundConnection = Awaited<ReturnType<typeof authorizeBoundConnection>>;
type CredentialTransaction = <T>(scope: WorkspaceScope, id: string, connectionRevision: number,
  run: (db: DatabaseSession, scope: WorkspaceScope, connection: BoundConnection) => Promise<T>, minimumSchema?: number) => Promise<T>;

type Target = {
  connectionId: string;
  connectionRevision: number;
  credentialRevision: number;
};

const maxRevision = 2147483647;
const maxExpiry = 253402300799999;
const headerBytes = 16;

function credentialContext(scope: WorkspaceScope, connection: BoundConnection) {
  return { organizationId: scope.organizationId, workspaceId: scope.workspaceId, connectionId: connection.id,
    provider: connection.provider, purpose: "access_token" };
}

export function createCredentialRepository(cipher: ReturnType<typeof createCredentialCipher>, transact: CredentialTransaction) {
  async function selectCredential(scope: WorkspaceScope, target: Target, minimumSchema?: number) {
    const { connectionId, connectionRevision, credentialRevision } = target;
    if (!Number.isSafeInteger(credentialRevision) || credentialRevision < 1 || credentialRevision > maxRevision) {
      throw failure("constraint");
    }
    return transact(scope, connectionId, connectionRevision, async (db, authorized, connection) => {
      const started = performance.now();
      const { rows: [row] } = await db.execute<{ envelope: unknown; expires_at_ms: string; remaining_ms: number }>(sql`
        select * from tenant.read_provider_credential(${connection.id}::uuid, ${connection.bindingId}::uuid,
          ${connection.revision}::integer, ${credentialRevision}::integer)`);
      if (!row || !Number.isFinite(row.remaining_ms)) throw failure("permission");
      const deadline = Math.min(await connectionDecisionDeadline(db), started + row.remaining_ms);
      return { context: credentialContext(authorized, connection), row, deadline };
    }, minimumSchema);
  }

  function authenticate(selected: Awaited<ReturnType<typeof selectCredential>>, target: Target) {
    // Only encrypted data crosses COMMIT. Authenticate the row metadata before using the payload.
    if (selected.deadline <= performance.now()) throw failure("permission");
    let payload: Buffer;
    try {
      payload = cipher.decrypt(selected.context, selected.row.envelope);
    } catch {
      throw failure("permission");
    }
    if (payload.length <= headerBytes || payload.readUInt32BE(0) !== target.connectionRevision ||
        payload.readUInt32BE(4) !== target.credentialRevision ||
        payload.readBigUInt64BE(8).toString() !== selected.row.expires_at_ms || selected.deadline <= performance.now()) {
      payload.fill(0);
      throw failure("permission");
    }
    return payload;
  }

  return {
    async write(scope: WorkspaceScope, target: Target, expiresAtMs: number, plaintext: Buffer) {
      const { connectionId, connectionRevision, credentialRevision } = target;
      if (!Number.isSafeInteger(credentialRevision) || credentialRevision < 0 || credentialRevision >= maxRevision ||
          !Number.isSafeInteger(expiresAtMs) || expiresAtMs < 1 || expiresAtMs > maxExpiry ||
          !Buffer.isBuffer(plaintext) || plaintext.length < 1 || plaintext.length > 65536 - headerBytes) throw failure("constraint");
      return transact(scope, connectionId, connectionRevision, async (db, authorized, connection) => {
        // Authenticate the mutable database metadata inside the existing v1 envelope.
        const payload = Buffer.alloc(headerBytes + plaintext.length);
        const nextRevision = credentialRevision + 1;
        try {
          payload.writeUInt32BE(connection.revision, 0);
          payload.writeUInt32BE(nextRevision, 4);
          payload.writeBigUInt64BE(BigInt(expiresAtMs), 8);
          plaintext.copy(payload, headerBytes);
          const envelope = cipher.encrypt(credentialContext(authorized, connection), payload);
          const { rows: [row] } = await db.execute<{ revision: number }>(sql`
            select tenant.write_provider_credential(${connection.id}::uuid, ${connection.bindingId}::uuid,
              ${connection.revision}::integer, ${credentialRevision}::integer, ${expiresAtMs}::bigint,
              ${JSON.stringify(envelope)}::jsonb) as revision`);
          if (row?.revision !== nextRevision) throw failure("unexpected");
          return row.revision;
        } finally {
          payload.fill(0);
        }
      });
    },

    async rotate(scope: WorkspaceScope, target: Target): Promise<"rotated" | "current"> {
      // Keep the same scope and revisions through both independently authorized transactions.
      scope = { ...scope };
      target = { ...target };
      const selected = await selectCredential(scope, target, 10);
      const payload = authenticate(selected, target);
      let envelope: ReturnType<typeof cipher.encrypt>;
      try {
        // The cipher already validated and authenticated this exact key ID.
        if ((selected.row.envelope as { keyId: string }).keyId === cipher.activeKeyId) return "current";
        envelope = cipher.encrypt(selected.context, payload);
      } catch {
        throw failure("unexpected");
      } finally {
        payload.fill(0);
      }
      await transact(scope, target.connectionId, target.connectionRevision, async (db, _authorized, connection) => {
        await db.execute(sql`select tenant.rotate_provider_credential(${connection.id}::uuid, ${connection.bindingId}::uuid,
          ${connection.revision}::integer, ${target.credentialRevision}::integer, ${selected.row.expires_at_ms}::bigint,
          ${JSON.stringify(selected.row.envelope)}::jsonb, ${JSON.stringify(envelope)}::jsonb)`);
      }, 10);
      return "rotated";
    },

    async withCredential(scope: WorkspaceScope, target: Target, consume: (plaintext: Buffer) => undefined) {
      if (typeof consume !== "function") throw failure("constraint");
      target = { ...target };
      const selected = await selectCredential(scope, target);
      const payload = authenticate(selected, target);
      try {
        try {
          const result: unknown = consume(payload.subarray(headerBytes));
          if (result instanceof Promise) void result.catch(() => {});
          if (result !== undefined) throw failure("constraint");
        } catch {
          throw failure("unexpected");
        }
      } finally {
        payload.fill(0);
      }
    },
  };
}
