import { AsyncLocalStorage } from "node:async_hooks";
import { randomInt } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { readDatabaseEndpoint, readDatabaseTuning, readJobDefaults, readShardEndpoints } from "@marketing/config";
import { workspaceSettingsRemoved } from "@marketing/contracts";
import type { VerifiedWebhook } from "@marketing/contracts";
import { sql } from "drizzle-orm";
import { createAuthStore } from "./auth.ts";
import { createPrimaryConnection, createReplicaConnection } from "./connection.ts";
import type { DatabaseConnection, DatabaseSession } from "./connection.ts";
import { verifyNeonEndpoint } from "./database-roles.ts";
import { createShardDirectory } from "./directory.ts";
import type { ShardRoute } from "./directory.ts";
import { databaseError, failure } from "./errors.ts";
import { createPoolCache } from "./pool-cache.ts";
import { createReplicaHealth } from "./replica-health.ts";
import { requireRuntimeSchema } from "./schema-version.ts";
import { createTenantManagement } from "./tenant-management.ts";
import { authorizedScope, canonicalWorkspaceScope, canonicalWorkspaceTarget, tenantContextFromAuthorization } from "./tenant-context.ts";
import type { TenantContext, WorkspaceScope } from "./tenant-context.ts";
import { createWorkspaceSettingsScope } from "./workspace-settings.ts";
import type { WorkspaceSettings } from "./workspace-settings.ts";
import { createWorkspaceJobs } from "./workspace-jobs.ts";
import type { WorkspaceJobs } from "./workspace-jobs.ts";
import { createWorkspaceOutbox } from "./workspace-outbox.ts";
import type { EventMetadata, WorkspaceOutbox } from "./workspace-outbox.ts";
import { acceptWebhook, resolveWebhook, takeWebhookRate } from "./webhooks.ts";
import type { WebhookDisposition } from "./webhooks.ts";
import { authorizeBoundConnection, createWorkspaceConnections } from "./workspace-connections.ts";
import type { WorkspaceConnections } from "./workspace-connections.ts";
import { connectionPolicy, connectionProof, fenceConnection } from "./connection-authorization.ts";
import { createCredentialCipher } from "./credential-encryption.ts";
import { createCredentialRepository } from "./workspace-credentials.ts";

export const AccessMode = { WRITE: "WRITE", CONSISTENT_READ: "CONSISTENT_READ", EVENTUAL_READ: "EVENTUAL_READ" } as const;
export type AccessMode = typeof AccessMode[keyof typeof AccessMode];
const activeTenant = new AsyncLocalStorage<TenantContext>();
type WorkspaceOperation<T> = (repositories: {
  settings: WorkspaceSettings & { removeWithEvent: (metadata: EventMetadata) => ReturnType<WorkspaceOutbox["record"]> };
  jobs: WorkspaceJobs;
  outbox: WorkspaceOutbox;
  connections: WorkspaceConnections;
}) => Promise<T>;
type WorkspaceTarget = Omit<WorkspaceScope, "actorId">;

export function createTenantRouter(env: NodeJS.ProcessEnv) {
  return createTenantServices(env).router;
}

/** Internal actor store. Deliberately omitted from the package entry point and metadata router. */
export function createProviderCredentialStore(env: NodeJS.ProcessEnv, keyRing: unknown) {
  const cipher = createCredentialCipher(keyRing);
  const { credentialTransaction, router } = createTenantServices(env);
  return { ...createCredentialRepository(cipher, credentialTransaction), close: router.close };
}

function createTenantServices(env: NodeJS.ProcessEnv) {
  const permitsConnection = connectionPolicy(env);
  const tuning = readDatabaseTuning(env);
  const { JOB_DEFAULT_MAX_ATTEMPTS } = readJobDefaults(env);
  const endpoints = readShardEndpoints(env);
  if (endpoints.size === 0) throw failure("configuration");
  const directoryEndpoint = readDatabaseEndpoint(env, "DATABASE_URL");
  verifyNeonEndpoint(directoryEndpoint, "control", "primary");
  const directory = createPrimaryConnection(directoryEndpoint, tuning);
  const resolve = createShardDirectory(directory);
  const cache = createPoolCache(tuning.DB_SHARD_POOL_CACHE_MAX);
  const health = createReplicaHealth(tuning);
  let closing: Promise<void> | undefined;

  async function retrySafe<T>(run: () => Promise<T>, canRetry = () => true): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run();
      } catch (error) {
        const classified = databaseError(error);
        if (!canRetry() || !["connection", "timeout", "conflict"].includes(classified.category) ||
            attempt >= tuning.DB_SAFE_READ_ATTEMPTS) throw classified;
        await setTimeout(randomInt(1, 101 * 2 ** (attempt - 1)));
      }
    }
  }

  function useEndpoint<T>(reference: string, role: "primary" | "replica", run: (db: DatabaseConnection) => Promise<T>) {
    const endpoint = endpoints.get(reference);
    if (!endpoint) throw failure("configuration");
    verifyNeonEndpoint(endpoint, "tenant", role);
    return cache.use(`${role}:${reference}`, () => role === "primary"
      ? createPrimaryConnection(endpoint, tuning)
      : createReplicaConnection(endpoint, tuning), run);
  }

  async function runTransaction<T>(
    target: { context: TenantContext } | { workspace: WorkspaceScope } | { workspace: WorkspaceTarget; sessionDigest: string },
    mode: AccessMode,
    run: (repositories: Parameters<WorkspaceOperation<T>>[0], db: DatabaseSession, schema: number,
      route: ShardRoute, context: TenantContext) => Promise<T>,
  ): Promise<T> {
    try {
      if (closing) throw failure("unavailable");
      if (activeTenant.getStore()) throw failure("cross_shard");
      if (!Object.values(AccessMode).includes(mode)) throw failure("configuration");
      const scope = "context" in target ? authorizedScope(target.context) : canonicalWorkspaceTarget(target.workspace);
      const writable = mode === AccessMode.WRITE;
      const access = "context" in target ? undefined : {
        workspaceId: scope.workspaceId,
        writable,
        ...("sessionDigest" in target
          ? { sessionDigest: target.sessionDigest }
          : { actorId: canonicalWorkspaceScope(target.workspace).actorId }),
      };
      const route = await retrySafe(() => resolve(scope.organizationId, access, scope.workspaceId));
      const context = "context" in target ? target.context :
        tenantContextFromAuthorization({ ...scope, actorId: route.actorId ?? "" });
      let entered = false;
      const onConnection = (connection: DatabaseConnection, replica = false) => connection.transaction(!writable, async (db) => {
        const schema = await requireRuntimeSchema(db, "tenant", replica);
        await db.execute(sql`select set_config('app.organization_id', ${scope.organizationId}, true),
          set_config('app.workspace_id', ${scope.workspaceId}, true),
          set_config('app.authorization_expires_at', ${route.authorization_expires_at}, true)`);
        const fenced = await db.execute<{ matches: boolean }>(sql`
          select tenant.route_matches(${route.shard_id}::uuid, ${route.routing_version}::integer, ${writable}::boolean) as matches`);
        if (!fenced.rows[0]?.matches) throw failure("stale_route");
        const workspace = await db.execute(sql`select 1 from tenant.workspaces
          where organization_id = ${scope.organizationId}::uuid and id = ${scope.workspaceId}::uuid`);
        if (!workspace.rows.length) throw failure("permission");
        const repositories = createWorkspaceSettingsScope(db, scope.organizationId, scope.workspaceId, writable);
        const jobs = createWorkspaceJobs(db, authorizedScope(context), route, JOB_DEFAULT_MAX_ATTEMPTS, repositories.execute);
        const outbox = createWorkspaceOutbox(db, authorizedScope(context), route, repositories.execute);
        const connections = createWorkspaceConnections(db, scope.organizationId, scope.workspaceId, schema,
          !("context" in target) && mode !== AccessMode.EVENTUAL_READ, repositories.execute,
          (id) => connectionProof(directory, id, authorizedScope(context).actorId, scope.organizationId, scope.workspaceId), permitsConnection);
        const settings = {
          ...repositories.settings,
          removeWithEvent: (metadata: EventMetadata) => repositories.execute(async () => {
            const receipt = await outbox.record({ ...metadata, type: workspaceSettingsRemoved, version: 1, payload: {} });
            if (receipt.inserted) await repositories.settings.remove();
            return receipt;
          }, true),
        };
        entered = true;
        try {
          const result = await activeTenant.run(context, () => run({ settings, jobs, outbox, connections }, db, schema, route, context));
          repositories.finish();
          return result;
        } catch (error) {
          try { repositories.finish(); } catch { /* Keep the original failure. */ }
          throw error;
        }
      });

      if (mode === AccessMode.EVENTUAL_READ) {
        if (route.replica_ref) {
          try {
            return await useEndpoint(route.replica_ref, "replica", async (connection) => {
              if (!await health.healthy(connection)) throw failure("unavailable");
              try {
                return await onConnection(connection, true);
              } catch (error) {
                const classified = databaseError(error);
                if (["connection", "timeout", "schema_version"].includes(classified.category)) health.failed(connection);
                throw classified;
              }
            });
          } catch (error) {
            const classified = databaseError(error);
            // A callback is never replayed, even on an eligible read.
            if (entered || !["connection", "timeout", "unavailable", "schema_version", "stale_route"].includes(classified.category)) {
              throw classified;
            }
          }
        }
        if (tuning.DB_EVENTUAL_READ_FALLBACK === "reject") throw failure("unavailable");
      }
      const onPrimary = () => useEndpoint(route.primary_ref, "primary", onConnection);
      return await (writable ? onPrimary() : retrySafe(onPrimary, () => !entered));
    } catch (error) {
      throw databaseError(error);
    }
  }

  function credentialTransaction<T>(target: WorkspaceScope, id: string, revision: number,
    run: (db: DatabaseSession, scope: WorkspaceScope, connection: Awaited<ReturnType<typeof authorizeBoundConnection>>) => Promise<T>) {
    return runTransaction({ workspace: target }, AccessMode.WRITE, async (_repos, db, schema, _route, context) => {
      // Credential writes and reads require atomic cleanup on connection lifecycle changes.
      if (schema < 10) throw failure("schema_version");
      const scope = authorizedScope(context);
      const connection = await authorizeBoundConnection(db, scope.organizationId, scope.workspaceId, id, revision, "webhooks",
        (connectionId) => connectionProof(directory, connectionId, scope.actorId, scope.organizationId, scope.workspaceId), permitsConnection);
      return run(db, scope, connection);
    });
  }

  const router = {
    poolMetrics: () => ({ control: directory.stats(), shards: cache.stats() }),
    takeWebhookRate: (provider: string, source: string) => takeWebhookRate(directory, provider, source),
    async receiveWebhook(event: VerifiedWebhook, correlation: string, signal: AbortSignal): Promise<WebhookDisposition> {
      const workspace = await resolveWebhook(directory, event);
      signal.throwIfAborted();
      if (!workspace) return "unmapped";
      return runTransaction({ workspace }, AccessMode.WRITE, async (_repositories, db, schema, route) => {
        signal.throwIfAborted();
        if (workspace.connection && !await fenceConnection(db, workspace.organizationId, workspace.workspaceId,
          workspace.connection, permitsConnection)) throw failure("permission");
        return acceptWebhook(db, schema, route, workspace, event, correlation);
      });
    },
    auth: createAuthStore(directory),
    management: createTenantManagement(directory, (ref, run) => useEndpoint(ref, "primary", run),
      (sessionDigest, workspace) => runTransaction({ workspace, sessionDigest }, AccessMode.CONSISTENT_READ, async () => {})),
    transaction<T>(context: TenantContext, mode: AccessMode, run: WorkspaceOperation<T>) {
      return runTransaction({ context }, mode, run);
    },
    /** Use the actor ID from server-side authentication. Workspace and organization IDs are checked on the primary. */
    transactionForActor<T>(workspace: WorkspaceScope, mode: AccessMode, run: WorkspaceOperation<T>) {
      return runTransaction({ workspace }, mode, run);
    },
    /** Use the digest of the authenticated cookie. Session and membership are resolved on the control primary. */
    transactionForSession<T>(sessionDigest: string, workspace: WorkspaceTarget, mode: AccessMode, run: WorkspaceOperation<T>) {
      if (!/^[0-9a-f]{64}$/.test(sessionDigest)) return Promise.reject(failure("permission"));
      return runTransaction({ workspace, sessionDigest }, mode, run);
    },
    async check() {
      if (closing) return false;
      try {
        await retrySafe(() => directory.transaction(true, (db) => requireRuntimeSchema(db, "control")));
        return true;
      } catch {
        return false;
      }
    },
    close() {
      closing ??= Promise.all([cache.close(), directory.close()]).then(() => undefined);
      return closing;
    },
  };
  return { router, credentialTransaction };
}
