import assert from "node:assert/strict";
import { test } from "node:test";
import { readApiEnv, readWebEnv, readWorkerEnv } from "../../packages/config/dist/index.js";

test("API and worker reject migration credentials without reporting their values", () => {
  const secret = "synthetic-migration-secret";
  for (const read of [readApiEnv, readWorkerEnv]) {
    assert.throws(() => read({ DB_CONTROL_DIRECT_URL: secret }),
      (error) => error.message.includes("DB_CONTROL_DIRECT_URL") && !error.message.includes(secret));
  }
});

test("uses isolated app defaults and ignores unrelated process variables", () => {
  assert.deepEqual(readApiEnv({ UNRELATED: "ignored" }), { NODE_ENV: "development", PORT: 4000 });
  assert.deepEqual(readWorkerEnv({}), { NODE_ENV: "development", WORKER_HEALTH_PORT: 4001 });
  assert.deepEqual(readWebEnv({}), { NODE_ENV: "development", APP_NAME: "Marketing SaaS" });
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
