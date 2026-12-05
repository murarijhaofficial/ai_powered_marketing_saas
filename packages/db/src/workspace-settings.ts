import { and, eq } from "drizzle-orm";
import { jsonb, pgSchema, primaryKey, uuid } from "drizzle-orm/pg-core";
import type { DatabaseSession } from "./connection.ts";
import { failure } from "./errors.ts";

type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
export interface JsonObject { [key: string]: JsonValue }

const workspaceSettings = pgSchema("tenant").table("workspace_settings", {
  organizationId: uuid("organization_id").notNull(),
  workspaceId: uuid("workspace_id").notNull(),
  settings: jsonb("settings").$type<JsonObject>().notNull(),
}, (table) => [primaryKey({ columns: [table.organizationId, table.workspaceId] })]);

export function createWorkspaceSettingsScope(db: DatabaseSession, organizationId: string, workspaceId: string, writable: boolean) {
  const scope = and(eq(workspaceSettings.organizationId, organizationId), eq(workspaceSettings.workspaceId, workspaceId));
  let active = true;
  let pending = 0;
  let operationFailed = false;

  function execute<T>(run: () => Promise<T>, mutation = false): Promise<T> {
    if (!active) return Promise.reject(failure("tenant_context"));
    if (mutation && !writable) return Promise.reject(failure("read_only"));
    pending++;
    const result = run();
    void result.then(() => { pending--; }, () => { pending--; operationFailed = true; });
    return result;
  }

  return {
    execute,
    settings: {
      get: () => execute(async () => {
        const rows = await db.select({ settings: workspaceSettings.settings }).from(workspaceSettings).where(scope);
        return rows[0]?.settings ?? null;
      }),
      replace: (settings: JsonObject) => execute(async () => {
        await db.insert(workspaceSettings).values({ organizationId, workspaceId, settings })
          .onConflictDoUpdate({ target: [workspaceSettings.organizationId, workspaceSettings.workspaceId], set: { settings } });
      }, true),
      remove: () => execute(async () => {
        await db.delete(workspaceSettings).where(scope);
      }, true),
    },
    finish() {
      active = false;
      if (pending > 0 || operationFailed) throw failure("unexpected");
    },
  };
}

export type WorkspaceSettings = ReturnType<typeof createWorkspaceSettingsScope>["settings"];
