import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEvent, workspaceSettingsRemoved } from "../../packages/contracts/dist/index.js";

test("event registry validates the exact type, version, and empty payload", () => {
  assert.deepEqual(parseEvent(workspaceSettingsRemoved, 1, {}), { type: workspaceSettingsRemoved, version: 1, payload: {} });
  for (const type of ["constructor", "content.scheduled"]) assert.equal(parseEvent(type, 1, {}), null);
  assert.equal(parseEvent(workspaceSettingsRemoved, 2, {}), null);
  for (const payload of [null, [], "", new Date(), Object.create({ hidden: true }), { label: "x".repeat(4096) }]) {
    assert.equal(parseEvent(workspaceSettingsRemoved, 1, payload), null);
  }
});
