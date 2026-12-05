import assert from "node:assert/strict";
import { test } from "node:test";
import { readApiEnv, readJobDefaults, readWebEnv, readWorkerEnv, readWorkerQueueEnv } from "../../packages/config/dist/index.js";

test("API and worker reject migration credentials without reporting their values", () => {
  const secret = "synthetic-migration-secret";
  for (const read of [readApiEnv, readWorkerEnv]) {
    assert.throws(() => read({ DB_CONTROL_DIRECT_URL: secret }),
      (error) => error.message.includes("DB_CONTROL_DIRECT_URL") && !error.message.includes(secret));
  }
});

test("uses isolated app defaults and ignores unrelated process variables", () => {
  assert.deepEqual(readApiEnv({ UNRELATED: "ignored" }), { NODE_ENV: "development", PORT: 4000 });
  assert.deepEqual(readWorkerEnv({}), { NODE_ENV: "development", WORKER_HEALTH_PORT: 4001, WORKER_HEALTH_HOST: "127.0.0.1" });
  assert.deepEqual(readWebEnv({}), { NODE_ENV: "development", APP_NAME: "Marketing SaaS" });
});

test("validates worker timing, limits, identity and retry defaults", () => {
  assert.equal(readWorkerQueueEnv({}).WORKER_CONCURRENCY, 2);
  assert.equal(readJobDefaults({}).JOB_DEFAULT_MAX_ATTEMPTS, 5);
  assert.throws(() => readJobDefaults({ JOB_DEFAULT_MAX_ATTEMPTS: "21" }), /JOB_DEFAULT_MAX_ATTEMPTS/);
  assert.throws(() => readWorkerQueueEnv({ WORKER_CONCURRENCY: "100" }), /WORKER_CONCURRENCY/);
  assert.throws(() => readWorkerQueueEnv({ WORKER_ID: "has spaces" }), /WORKER_ID/);
  assert.throws(() => readWorkerQueueEnv({ WORKER_LEASE_MS: "1000" }), /WORKER_HEARTBEAT_MS/);
  assert.throws(() => readWorkerQueueEnv({ DB_STATEMENT_TIMEOUT_MS: "60000" }), /WORKER_LEASE_MS/);
  assert.throws(() => readWorkerQueueEnv({ WORKER_BACKOFF_BASE_MS: "500", WORKER_BACKOFF_CAP_MS: "200" }), /WORKER_BACKOFF_CAP_MS/);
});

test("validates decimal ports, runtime mode, and the web display name", () => {
  assert.equal(readApiEnv({ PORT: "65535" }).PORT, 65535);
  for (const PORT of ["", " 4000", "0", "65536", "1e3", "12.5"]) {
    assert.throws(() => readApiEnv({ PORT }), { message: "Invalid environment variables: PORT" });
  }
  assert.throws(() => readWorkerEnv({ NODE_ENV: "staging" }), /NODE_ENV/);
  assert.throws(() => readWorkerEnv({ WORKER_HEALTH_PORT: "0" }), /WORKER_HEALTH_PORT/);
  assert.throws(() => readWebEnv({ APP_NAME: " " }), /APP_NAME/);
  assert.equal(readWebEnv({ APP_NAME: "  Workspace  " }).APP_NAME, "Workspace");
});

test("validates production TLS configuration and redacts malformed values", () => {
  const NODE_ENV = "production";
  const uri = "postgresql://test:redaction-sentinel@db.example.test/example";
  assert.throws(() => readApiEnv({ NODE_ENV }), /DATABASE_URL/);
  for (const DATABASE_URL of [
    uri,
    uri + "?sslmode=disable",
    uri + "?sslmode=require&sslmode=disable",
    uri + "?sslmode=require&sslrootcert=unexpected",
    uri.replace("db.example.test", "127.0.0.1") + "?sslmode=require",
    uri.replace("db.example.test", "invalid_host") + "?sslmode=require",
    uri.replace("redaction-sentinel", "%not-encoded") + "?sslmode=require",
  ]) {
    assert.throws(() => readApiEnv({ NODE_ENV, DATABASE_URL }), {
      message: "Invalid environment variables: DATABASE_URL",
    });
  }
  assert.deepEqual(readApiEnv({
    NODE_ENV,
    DATABASE_URL: uri + "?sslmode=require&channel_binding=require",
  }).DATABASE_URL, { connectionString: uri, tls: true, enableChannelBinding: true });
});

test("accepts only browser API origins suitable for the shell's connection policy", () => {
  for (const API_ORIGIN of ["https://api.example.test", "http://127.0.0.1:4000"]) {
    assert.equal(readWebEnv({ API_ORIGIN }).API_ORIGIN, API_ORIGIN);
  }
  for (const API_ORIGIN of ["http://api.example.test", "https://api.example.test/", "https://user@api.example.test",
    "https://api.example.test;script-src", "null", "https://api.example.test#fragment"]) {
    assert.throws(() => readWebEnv({ API_ORIGIN }), { message: "Invalid environment variables: API_ORIGIN" });
  }
});
