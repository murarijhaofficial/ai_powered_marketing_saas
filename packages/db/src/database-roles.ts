import type { DatabaseEndpoint } from "@marketing/config";
import { failure } from "./errors.ts";
import type { MigrationStream } from "./schema-version.ts";

export const databaseRoles = {
  control: {
    database: "marketing_control",
    legacy: { migrator: "marketing_directory_migrator", runtime: "marketing_directory_runtime" },
    restricted: { migrator: "control_migrator", runtime: "control_runtime" },
  },
  tenant: {
    database: "marketing_shard_01",
    legacy: { migrator: "marketing_tenant_migrator", runtime: "marketing_tenant_runtime" },
    restricted: { migrator: "shard_migrator", runtime: "shard_runtime" },
  },
} as const;

export const shardReader = "shard_reader";
export const jobDatabaseRoles = { control: "control_job_worker", tenant: "shard_job_worker" } as const;

export function verifyNeonEndpoint(endpoint: DatabaseEndpoint, stream: MigrationStream, kind: "migration" | "primary" | "replica" | "jobs",
  developmentHost?: string) {
  const url = new URL(endpoint.connectionString);
  if (!url.hostname.endsWith(".neon.tech")) return;

  const roles = databaseRoles[stream];
  const [label, ...domain] = url.hostname.split(".");
  const pooled = label?.endsWith("-pooler");
  const role = decodeURIComponent(url.username);
  const validRole = kind === "jobs" ? role === jobDatabaseRoles[stream] : kind === "migration" ? role === roles.restricted.migrator
    : role === roles.restricted.runtime || (stream === "tenant" && kind === "replica" && role === shardReader);
  const database = decodeURIComponent(url.pathname.slice(1));
  const validDatabase = stream === "control" ? database === roles.database : /^marketing_shard_\d+$/.test(database);
  if (!endpoint.tls || pooled !== (kind !== "migration") || (url.port && url.port !== "5432") ||
      !validDatabase || !validRole) throw failure("configuration");
  if (developmentHost !== undefined) {
    const directHost = [label?.replace(/-pooler$/, ""), ...domain].join(".");
    if (!/^ep-[a-z0-9-]+\.(?:c-\d+\.)?us-east-2\.aws\.neon\.tech$/.test(developmentHost) ||
        directHost !== developmentHost) throw failure("configuration");
  }
}
