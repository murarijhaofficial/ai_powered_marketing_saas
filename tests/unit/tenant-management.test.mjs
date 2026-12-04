import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { page, readId, readMembershipRole, readName } from "../../apps/api/src/tenant-input.ts";
import { databaseError } from "../../packages/db/dist/index.js";

test("validates tenant IDs, canonical names and narrow update payloads", () => {
  const id = randomUUID();
  assert.equal(readId(id.toUpperCase()), id);
  for (const value of [undefined, [], id + " ", "00000000-0000-0000-0000-000000000000"]) assert.equal(readId(value), null);
  assert.equal(readName({ name: "  Cafe\u0301  " }), "Café");
  assert.equal(readName({ name: "🌱".repeat(120) }), "🌱".repeat(120));
  for (const body of [null, { name: " " }, { name: "a\u0000" }, { name: "\ud800" },
    { name: "🌱".repeat(121) }, { name: "valid", ownerId: id }]) assert.equal(readName(body), null);
  assert.equal(readMembershipRole({ role: null }), null);
  assert.equal(readMembershipRole({ role: "owner" }), "owner");
  assert.equal(readMembershipRole({ role: "admin", actorId: id }), undefined);
  assert.equal(readMembershipRole({ role: "editor" }), undefined);
});

test("uses the last returned ID as a lookahead pagination cursor", () => {
  const entries = Array.from({ length: 101 }, () => ({ id: randomUUID() }));
  assert.deepEqual(page(entries), { items: entries.slice(0, 100), nextCursor: entries[99].id });
  assert.deepEqual(page(entries.slice(1)), { items: entries.slice(1), nextCursor: null });
  assert.deepEqual(page([]), { items: [], nextCursor: null });
});

test("classifies management errors without returning database details", () => {
  for (const [code, category] of [["P0302", "not_found"], ["P0304", "idempotency_conflict"], ["P0305", "last_owner"]]) {
    const failure = databaseError(new Error("private query", { cause: { code, detail: "private row" } }));
    assert.equal(failure.category, category);
    assert.doesNotMatch(failure.message, /private/);
  }
});
