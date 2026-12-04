import assert from "node:assert/strict";
import { createServer } from "node:http";
import { test } from "node:test";
import { createApp } from "../../apps/api/dist/app.js";
import { readApiEnv } from "../../packages/config/dist/index.js";
import { createDatabase } from "../../packages/db/dist/index.js";
import { listen } from "../http.mjs";

test("API readiness executes a Drizzle query against local PostgreSQL", async (t) => {
  const databaseUrl = process.env.TEST_DATABASE_URL;
  assert.ok(databaseUrl, "Set TEST_DATABASE_URL for a disposable local PostgreSQL database.");
  const { DATABASE_URL: config } = readApiEnv({ NODE_ENV: "test", DATABASE_URL: databaseUrl });
  assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(new URL(config.connectionString).hostname),
    "A loopback PostgreSQL host is required for this test.");
  const database = createDatabase(config);
  t.after(() => database.close());

  const base = await listen(t, createServer(createApp(() => database.check())));
  const response = await fetch(base + "/health/ready");
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { service: "api", status: "ready" });
});
