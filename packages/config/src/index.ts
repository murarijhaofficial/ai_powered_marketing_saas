import { isIP } from "node:net";
import { z } from "zod";

const nodeEnv = z.enum(["development", "test", "production"]).default("development");
const port = z.string().regex(/^\d{1,5}$/).transform(Number).pipe(z.number().int().min(1).max(65535));

const dnsLabel = /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i;

function isDnsHostname(hostname: string) {
  const name = hostname.replace(/\.$/, "");
  return name.length <= 253 && isIP(name) === 0 && name.split(".").every((label) => dnsLabel.test(label));
}

const metaGraphVersion = "v26.0";
const metaGraphBaseUrl = `https://graph.facebook.com/${metaGraphVersion}`;
export const metaOAuthContract = Object.freeze({
  enabled: false,
  flow: "facebook_login_for_business_user_token",
  graphVersion: metaGraphVersion,
  authorizationEndpoint: `https://www.facebook.com/${metaGraphVersion}/dialog/oauth`,
  graphBaseUrl: metaGraphBaseUrl,
  tokenEndpoint: `${metaGraphBaseUrl}/oauth/access_token`,
  tokenInspectionEndpoint: `${metaGraphBaseUrl}/debug_token`,
  callbackPath: "/v1/oauth/meta/callback",
  responseType: "code",
  pkce: "undocumented",
} as const);

const metaOAuthEnv = z.object({
  PROVIDER_META_APP_ID: z.string().regex(/^[1-9][0-9]*$/),
  PROVIDER_META_LOGIN_CONFIG_ID: z.string().regex(/^[1-9][0-9]*$/),
  PROVIDER_META_REDIRECT_URI: z.string().max(2048).refine((value) => {
    const url = URL.parse(value);
    return !!url && url.protocol === "https:" && isDnsHostname(url.hostname) &&
      value === url.origin + metaOAuthContract.callbackPath;
  }),
});

/** Validates inert configuration. Provider activation and credentials have no environment entry point. */
export function readMetaOAuthEnv(raw: NodeJS.ProcessEnv) {
  const provided = Object.keys(raw).filter((name) => name.startsWith("PROVIDER_META_") && raw[name] !== undefined);
  if (provided.length === 0) return undefined;
  if (provided.some((name) => !Object.hasOwn(metaOAuthEnv.shape, name))) {
    throw new Error("Invalid environment variables: PROVIDER_META_* contains unsupported settings");
  }
  const env = parseEnv(metaOAuthEnv, raw);
  return Object.freeze({ appId: env.PROVIDER_META_APP_ID, loginConfigId: env.PROVIDER_META_LOGIN_CONFIG_ID,
    redirectUri: env.PROVIDER_META_REDIRECT_URI });
}

const databaseUrl = z.string().transform((value, context) => {
  try {
    if (/[\s\\]/u.test(value)) throw new Error();
    const url = new URL(value);
    const sslmode = url.searchParams.get("sslmode");
    const channelBinding = url.searchParams.get("channel_binding");
    const allowedParameters = new Set(["sslmode", "channel_binding"]);

    if (
      !["postgres:", "postgresql:"].includes(url.protocol) ||
      !url.hostname || !url.username || url.port === "0" ||
      !/^\/[^/]+$/u.test(url.pathname) || url.hash ||
      Array.from(url.searchParams.keys()).some((key) => !allowedParameters.has(key)) ||
      url.searchParams.getAll("sslmode").length > 1 ||
      url.searchParams.getAll("channel_binding").length > 1 ||
      (sslmode !== null && !["disable", "require", "verify-full"].includes(sslmode)) ||
      (channelBinding !== null && channelBinding !== "require")
    ) {
      throw new Error();
    }

    // Decode now so malformed escapes fail at startup rather than during a probe.
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    decodeURIComponent(url.pathname);

    const tls = sslmode === "require" || sslmode === "verify-full";
    if (!tls && channelBinding !== null) throw new Error();

    // Keep TLS configuration in the driver options, where the URI cannot override it.
    url.search = "";
    return { connectionString: url.href, tls, enableChannelBinding: tls };
  } catch {
    context.addIssue({ code: "custom", message: "Invalid PostgreSQL URL" });
    return z.NEVER;
  }
});

const apiEnv = z.object({
  NODE_ENV: nodeEnv,
  PORT: port.default(4000),
  DATABASE_URL: databaseUrl.optional(),
}).superRefine((env, context) => {
  if (env.NODE_ENV !== "production") return;

  const database = env.DATABASE_URL;
  const hostname = database && new URL(database.connectionString).hostname;
  // pg sets TLS servername for DNS names. Require one for verified production TLS.
  if (!database?.tls || !hostname || !isDnsHostname(hostname)) {
    context.addIssue({ code: "custom", path: ["DATABASE_URL"], message: "Production requires a TLS database URL with a DNS hostname" });
  }
});

const workerEnv = z.object({
  NODE_ENV: nodeEnv,
  WORKER_HEALTH_PORT: port.default(4001),
  WORKER_HEALTH_HOST: z.enum(["127.0.0.1", "0.0.0.0"]).default("127.0.0.1"),
});

const webEnv = z.object({
  NODE_ENV: nodeEnv,
  APP_NAME: z.string().trim().min(1).max(60).default("Marketing SaaS"),
  API_ORIGIN: z.string().optional(),
}).superRefine((env, context) => {
  if (env.API_ORIGIN !== undefined && !isBrowserOrigin(env.API_ORIGIN, true)) {
    context.addIssue({ code: "custom", path: ["API_ORIGIN"], message: "Invalid browser API origin" });
  }
});

function isBrowserOrigin(value: string, allowLoopbackHttp: boolean) {
  try {
    const url = new URL(value);
    const loopback = allowLoopbackHttp && url.protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    return url.origin === value && (isDnsHostname(hostname) || isIP(hostname) !== 0) &&
      (url.protocol === "https:" || loopback);
  } catch {
    return false;
  }
}

function parseEnv<Schema extends z.ZodType>(schema: Schema, raw: NodeJS.ProcessEnv): z.output<Schema> {
  const result = schema.safeParse(raw);
  if (result.success) return result.data;

  const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
  throw new Error(`Invalid environment variables: ${fields.join(", ")}`);
}

export type DatabaseEndpoint = z.output<typeof databaseUrl>;

export function readDatabaseEndpoint(raw: NodeJS.ProcessEnv, name: string, direct = false): DatabaseEndpoint {
  const mode = nodeEnv.safeParse(raw.NODE_ENV);
  if (!mode.success) throw new Error("Invalid environment variables: NODE_ENV");
  if (!/^[A-Z][A-Z0-9_]{0,62}$/.test(name) || !Object.hasOwn(raw, name)) {
    throw new Error("Database endpoint configuration is missing or invalid");
  }
  const result = databaseUrl.safeParse(raw[name]);
  if (!result.success) throw new Error("Database endpoint configuration is missing or invalid");
  const hostname = new URL(result.data.connectionString).hostname;
  if ((mode.data === "production" && (!result.data.tls || !isDnsHostname(hostname))) ||
      (direct && hostname.toLowerCase().split(".")[0]?.endsWith("-pooler"))) {
    throw new Error("Database endpoint configuration is missing or invalid");
  }
  return result.data;
}

function boundedInteger(min: number, max: number) {
  return z.string().regex(/^\d{1,8}$/).transform(Number).pipe(z.number().int().min(min).max(max));
}

const workerQueue = z.object({
  WORKER_ID: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/).optional(),
  WORKER_POLL_MS: boundedInteger(25, 60_000).default(1_000),
  WORKER_CONCURRENCY: boundedInteger(1, 32).default(2),
  WORKER_SHARD_CONCURRENCY: boundedInteger(1, 8).default(2),
  WORKER_LEASE_MS: boundedInteger(1_000, 600_000).default(30_000),
  WORKER_HEARTBEAT_MS: boundedInteger(100, 120_000).default(5_000),
  WORKER_JOB_TIMEOUT_MS: boundedInteger(100, 900_000).default(60_000),
  WORKER_BACKOFF_BASE_MS: boundedInteger(100, 60_000).default(1_000),
  WORKER_BACKOFF_CAP_MS: boundedInteger(100, 3_600_000).default(60_000),
  WORKER_SHUTDOWN_MS: boundedInteger(100, 120_000).default(10_000),
}).superRefine((env, context) => {
  if (env.WORKER_HEARTBEAT_MS * 3 > env.WORKER_LEASE_MS) {
    context.addIssue({ code: "custom", path: ["WORKER_HEARTBEAT_MS"], message: "Heartbeat must fit three times within the lease" });
  }
  if (env.WORKER_BACKOFF_CAP_MS < env.WORKER_BACKOFF_BASE_MS) {
    context.addIssue({ code: "custom", path: ["WORKER_BACKOFF_CAP_MS"], message: "Backoff cap must cover the base" });
  }
});

const jobDefaults = z.object({ JOB_DEFAULT_MAX_ATTEMPTS: boundedInteger(1, 20).default(5) });

export function readJobDefaults(raw: NodeJS.ProcessEnv) {
  return parseEnv(jobDefaults, raw);
}

const databaseTuning = z.object({
  DB_POOL_MAX: boundedInteger(1, 50).default(5),
  DB_SHARD_POOL_CACHE_MAX: boundedInteger(1, 100).default(8),
  DB_CONNECT_TIMEOUT_MS: boundedInteger(100, 30_000).default(2_000),
  DB_STATEMENT_TIMEOUT_MS: boundedInteger(100, 60_000).default(2_000),
  DB_IDLE_TIMEOUT_MS: boundedInteger(100, 300_000).default(30_000),
  DB_REPLICA_PROBE_INTERVAL_MS: boundedInteger(100, 60_000).default(5_000),
  DB_REPLICA_MAX_REPLAY_AGE_MS: boundedInteger(1, 3_600_000).optional(),
  DB_EVENTUAL_READ_FALLBACK: z.enum(["primary", "reject"]).default("primary"),
  DB_SAFE_READ_ATTEMPTS: boundedInteger(1, 4).default(2),
});

export function readDatabaseTuning(raw: NodeJS.ProcessEnv) {
  return parseEnv(databaseTuning, raw);
}

export function readShardEndpoints(raw: NodeJS.ProcessEnv): ReadonlyMap<string, DatabaseEndpoint> {
  const names = raw.DB_SHARD_ENDPOINT_REFS?.split(",").map((name) => name.trim()) ?? [];
  const endpoints = new Map<string, DatabaseEndpoint>();
  for (const name of names) {
    if (!/^DB_SHARD_[A-Z0-9_]{1,50}_URL$/.test(name) || endpoints.has(name)) {
      throw new Error("Invalid environment variables: DB_SHARD_ENDPOINT_REFS");
    }
    endpoints.set(name, readDatabaseEndpoint(raw, name));
  }
  return endpoints;
}

function rejectMigrationCredentials(raw: NodeJS.ProcessEnv) {
  const migrationKeys = ["DB_CONTROL_DIRECT_URL", "DB_TENANT_DIRECT_URL", "DB_MIGRATION_APPLY"];
  const unexpected = migrationKeys.filter((key) => Object.hasOwn(raw, key));
  if (unexpected.length) throw new Error(`Invalid environment variables: ${unexpected.join(", ")}`);
}

export function readApiEnv(raw: NodeJS.ProcessEnv) {
  rejectMigrationCredentials(raw);
  return parseEnv(apiEnv, raw);
}

const authEnv = z.object({
  NODE_ENV: nodeEnv,
  AUTH_ORIGIN: z.string(),
  AUTH_RATE_LIMIT_KEY: z.string().regex(/^[a-f\d]{64}$/i),
  AUTH_TRUSTED_PROXIES: z.string().transform((value) => value.split(",").map((ip) => ip.trim()))
    .pipe(z.array(z.string().refine((ip) => isIP(ip) !== 0))).optional(),
}).superRefine((env, context) => {
  if (!isBrowserOrigin(env.AUTH_ORIGIN, env.NODE_ENV !== "production")) {
    context.addIssue({ code: "custom", path: ["AUTH_ORIGIN"], message: "Invalid browser origin" });
  }
});

export function readAuthEnv(raw: NodeJS.ProcessEnv) {
  if ([raw.AUTH_ORIGIN, raw.AUTH_RATE_LIMIT_KEY, raw.AUTH_TRUSTED_PROXIES].every((value) => value === undefined)) return;
  return parseEnv(authEnv, raw);
}

export function readWorkerEnv(raw: NodeJS.ProcessEnv) {
  rejectMigrationCredentials(raw);
  return parseEnv(workerEnv, raw);
}

export function readWorkerQueueEnv(raw: NodeJS.ProcessEnv) {
  rejectMigrationCredentials(raw);
  const options = parseEnv(workerQueue, raw);
  const database = readDatabaseTuning(raw);
  if (options.WORKER_HEARTBEAT_MS + database.DB_STATEMENT_TIMEOUT_MS + database.DB_CONNECT_TIMEOUT_MS >= options.WORKER_LEASE_MS) {
    throw new Error("Invalid environment variables: WORKER_LEASE_MS, WORKER_HEARTBEAT_MS, DB_STATEMENT_TIMEOUT_MS, DB_CONNECT_TIMEOUT_MS");
  }
  return options;
}

export function readWebEnv(raw: NodeJS.ProcessEnv) {
  return parseEnv(webEnv, raw);
}
