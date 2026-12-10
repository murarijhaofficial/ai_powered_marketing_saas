import { readDatabaseEndpoint, readDatabaseTuning } from "@marketing/config";
import { sql } from "drizzle-orm";
import { createPrimaryConnection } from "./connection.ts";
import type { DatabaseConnection, DatabaseSession } from "./connection.ts";
import { verifyNeonEndpoint } from "./database-roles.ts";
import { failure } from "./errors.ts";
import { accountActionsVersion, authenticationVersion, requireRuntimeSchema } from "./schema-version.ts";

type AccountAction = "verify-email" | "reset-password";

export function createAuthStore(control: DatabaseConnection) {
  async function run<T>(readOnly: boolean, query: (db: DatabaseSession) => Promise<T>, version = authenticationVersion): Promise<T> {
    return control.transaction(readOnly, async (db) => {
      if (await requireRuntimeSchema(db, "control") < version) throw failure("schema_version");
      return query(db);
    });
  }

  return {
    check: () => run(true, async () => true).catch(() => false),
    async allowAttempt(addressKey: string, accountKey: string, accountCeiling = 10): Promise<boolean> {
      return run(false, async (db) => {
        const address = await db.execute<{ allowed: boolean }>(sql`
          select control.auth_attempt(${addressKey}, 60) as allowed`);
        if (address.rows[0]?.allowed !== true) return false;
        const account = await db.execute<{ allowed: boolean }>(sql`
          select control.auth_attempt(${accountKey}, ${accountCeiling}) as allowed`);
        return account.rows[0]?.allowed === true;
      });
    },
    register(email: string, passwordHash: string, requestId: string) {
      return run(false, async (db) => {
        await db.execute(sql`select control.auth_register(${email}, ${passwordHash}, ${requestId}::uuid)`);
      });
    },
    credential(email: string) {
      return run(true, async (db) => {
        const result = await db.execute<{ hash: string | null }>(sql`select control.auth_credential(${email}) as hash`);
        return result.rows[0]?.hash ?? null;
      });
    },
    login(email: string, verifiedHash: string | null, previous: string | null, digest: string, requestId: string) {
      return run(false, async (db) => {
        const { rows: [result] } = await db.execute<{ expiry_ms: number | null }>(sql`
          select extract(epoch from control.auth_login(${email}, ${verifiedHash}, ${previous}, ${digest}, ${requestId}::uuid))
            ::float8 * 1000 as expiry_ms`);
        return result?.expiry_ms == null ? null : new Date(result.expiry_ms);
      });
    },
    actor(digest: string) {
      return run(true, async (db) => {
        const result = await db.execute<{ actor: string | null }>(sql`select control.auth_session_actor(${digest}) as actor`);
        return result.rows[0]?.actor ?? null;
      });
    },
    issueAccountAction(action: AccountAction, session: string | null, email: string | null, digest: string, request: string) {
      return run(false, async (db) => {
        const { rows: [row] } = await db.execute<{ value: { email: string; expiresAt: string } | null }>(sql`
          select control.auth_issue_action(${session}, ${email}, ${action}, ${digest}, ${request}::uuid) as value`);
        return row?.value ?? null;
      }, accountActionsVersion);
    },
    canReset(digest: string) {
      return run(true, async (db) => {
        const { rows: [row] } = await db.execute<{ allowed: boolean }>(sql`select control.auth_can_reset(${digest}) as allowed`);
        return row?.allowed === true;
      }, accountActionsVersion);
    },
    redeemAccountAction(action: AccountAction, session: string | null, digest: string, hash: string | null, request: string) {
      return run(false, async (db) => {
        const { rows: [row] } = await db.execute<{ accepted: boolean }>(sql`
          select control.auth_redeem_action(${session}, ${digest}, ${action}, ${hash}, ${request}::uuid) as accepted`);
        return row?.accepted === true;
      }, accountActionsVersion);
    },
    changeSession(digest: string, replacement: string | null, all: boolean, requestId: string) {
      return run(false, async (db) => {
        const { rows: [result] } = await db.execute<{ expiry_ms: number | null }>(sql`
          select extract(epoch from control.auth_change_session(${digest}, ${replacement}, ${all}, ${requestId}::uuid))
            ::float8 * 1000 as expiry_ms`);
        return result?.expiry_ms == null ? null : new Date(result.expiry_ms);
      });
    },
  };
}

export type AuthStore = ReturnType<typeof createAuthStore>;

export function createControlAuth(env: NodeJS.ProcessEnv) {
  const endpoint = readDatabaseEndpoint(env, "DATABASE_URL");
  verifyNeonEndpoint(endpoint, "control", "primary");
  const control = createPrimaryConnection(endpoint, readDatabaseTuning(env));
  const auth = createAuthStore(control);
  return { auth, check: auth.check, close: control.close, poolMetrics: () => ({ control: control.stats() }) };
}
