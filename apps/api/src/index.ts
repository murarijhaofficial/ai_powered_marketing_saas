import { createServer } from "node:http";
import { createHmac } from "node:crypto";
import { readApiEnv, readAuthEnv, readDatabaseTuning, readMetaOAuthEnv } from "@marketing/config";
import { createControlAuth, createDatabase, createTenantRouter } from "@marketing/db";
import { createApp } from "./app.ts";
import { syntheticWebhookAdapter } from "./webhook-adapters.ts";
import { configureSyntheticOAuth } from "./synthetic-oauth.ts";

function start() {
  const env = readApiEnv(process.env);
  readMetaOAuthEnv(process.env);
  const syntheticSecret = process.env.WEBHOOK_SYNTHETIC_SECRET;
  if (syntheticSecret !== undefined && (env.NODE_ENV !== "test" || !/^[0-9a-f]{64}$/.test(syntheticSecret))) {
    throw new Error("Invalid environment variables: WEBHOOK_SYNTHETIC_SECRET");
  }
  const authConfig = readAuthEnv(process.env);
  const oauth = configureSyntheticOAuth(process.env);
  if (oauth && !authConfig) throw new Error("Invalid environment variables: AUTH_ORIGIN");
  const tenants = process.env.DB_SHARD_ENDPOINT_REFS !== undefined ? createTenantRouter(process.env) : undefined;
  const control = tenants ?? (authConfig ? createControlAuth(process.env) : undefined);
  const database = control ?? (env.DATABASE_URL && createDatabase(env.DATABASE_URL, readDatabaseTuning(process.env)));
  const auth = authConfig && control ? { config: authConfig, store: control.auth } : undefined;
  const management = auth && tenants?.management;
  if (syntheticSecret && !tenants) throw new Error("Invalid environment variables: DB_SHARD_ENDPOINT_REFS");
  const webhooks = syntheticSecret && tenants ? {
    providers: [syntheticWebhookAdapter(syntheticSecret)],
    receive: tenants.receiveWebhook,
    takeRate: (provider: string, source: string) => tenants.takeWebhookRate(provider,
      createHmac("sha256", Buffer.from(syntheticSecret, "hex")).update("webhook-rate:" + source).digest("hex")),
    observe: (data: object) => console.info(JSON.stringify({ service: "api", event: "webhook_ingress", ...data })),
  } : undefined;
  let draining = false;
  const metrics = setInterval(() => {
    if (database) console.info(JSON.stringify({ service: "api", event: "database_pool_snapshot", ...database.poolMetrics() }));
  }, 60_000);
  metrics.unref();
  const server = createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000 },
    createApp(async () => {
      if (draining) return false;
      const ready = await (management ? management.check() : auth ? auth.store.check() : database?.check());
      return ready === true && !draining;
    }, auth, management, undefined, webhooks, oauth),
  );
  const host = env.NODE_ENV === "production" ? "0.0.0.0" : "127.0.0.1";

  server.once("error", () => {
    console.error(JSON.stringify({ service: "api", event: "server_error" }));
    process.exitCode = 1;
    shutdown();
  });
  server.listen(env.PORT, host, () => {
    console.info(JSON.stringify({ service: "api", event: "listening", port: env.PORT }));
  });

  function shutdown() {
    if (draining) return;
    draining = true;
    clearInterval(metrics);

    const deadline = setTimeout(() => {
      console.error(JSON.stringify({ service: "api", event: "shutdown_timeout" }));
      process.exit(1);
    }, 10_000);
    deadline.unref();

    server.close(() => {
      void Promise.all([database?.close(), oauth?.store.close()]).catch(() => {
        console.error(JSON.stringify({ service: "api", event: "database_close_error" }));
        process.exitCode = 1;
      });
    });
  }

  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

try {
  start();
} catch (error) {
  const message = error instanceof Error && error.message.startsWith("Invalid environment variables: ")
    ? error.message
    : "Startup failed.";
  console.error(JSON.stringify({ service: "api", event: "startup_error", message }));
  process.exitCode = 1;
}
