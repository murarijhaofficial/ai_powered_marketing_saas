import assert from "node:assert/strict";
import { test } from "node:test";
import { parseJob, probeJobType } from "../../packages/contracts/dist/index.js";

test("queue registry accepts the registered schema and rejects unknown types or fields", () => {
  const payload = { result: "success", delayMs: 15 };
  assert.deepEqual(parseJob(probeJobType, 1, payload), { type: probeJobType, version: 1, payload });
  assert.equal(parseJob("constructor", 1, payload), null);
  assert.equal(parseJob("provider.publish", 1, payload), null);
  assert.equal(parseJob(probeJobType, 2, payload), null);
  assert.equal(parseJob(probeJobType, 1, { ...payload, url: "https://example.test" }), null);
  assert.equal(parseJob(probeJobType, 1, { ...payload, delayMs: 30_001 }), null);
  assert.equal(parseJob(probeJobType, 1, { ...payload, result: "other" }), null);
});
