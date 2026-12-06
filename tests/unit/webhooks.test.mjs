import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { parseEvent, parseJob, parseSyntheticWebhook, webhookJobType, webhookReceived } from "../../packages/contracts/dist/index.js";
import { event } from "../webhook-fixture.mjs";

test("synthetic ingress and worker contracts enforce an exact bounded versioned schema", () => {
  const body = event();
  const digest = "e".repeat(64);
  const expected = { provider: "synthetic", account: body.account, resource: body.resource, eventId: body.eventId,
    eventType: body.type, version: 1, payload: { result: "success", delayMs: 0 }, digest };
  assert.deepEqual(parseSyntheticWebhook(body, digest), expected);
  for (const overrides of [
    { organizationId: randomUUID() }, { workspaceId: randomUUID() }, { shard: "primary" }, { delayMs: 30_001 },
    { resource: "x".repeat(81) }, { type: "other" }, { version: 2 }, { result: "unknown" }, { eventId: "" },
  ]) assert.equal(parseSyntheticWebhook(event(overrides), digest), null);

  const work = { bindingId: randomUUID(), ...expected.payload };
  assert.deepEqual(parseEvent(webhookReceived, 1, work), { type: webhookReceived, payload: work, version: 1 });
  assert.deepEqual(parseJob(webhookJobType, 1, work), { type: webhookJobType, payload: work, version: 1 });
  for (const invalid of [{ ...work, bindingId: "x" }, { ...work, unknown: true }, { ...work, delayMs: -1 }]) {
    assert.equal(parseEvent(webhookReceived, 1, invalid), null);
    assert.equal(parseJob(webhookJobType, 1, invalid), null);
  }
  assert.equal(parseJob(webhookJobType, 2, work), null);
});
