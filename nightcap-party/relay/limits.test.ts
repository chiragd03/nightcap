// Run: npm test (from nightcap-party/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { empty, give, settle, take } from "./limits.ts";

const T0 = 1_700_000_000_000;

test("places an hour: up to the most, each stamp its own, given back one at a time", () => {
  const p = settle(null, T0);
  const a = take(p, T0, 3), b = take(p, T0, 3), c = take(p, T0, 3);
  assert.deepEqual([a.stamp, b.stamp, c.stamp], [T0, T0 + 1, T0 + 2]);
  assert.deepEqual(take(p, T0, 3), { stamp: null, why: "too_many" });
  // (Two rooms in one millisecond: giving one back gives back only that one.)
  give(p, b.stamp!);
  assert.deepEqual(p.made, [T0, T0 + 2]);
  assert.equal(settle(p, T0 + 3600_000 + 1).made.length, 1);
  assert.equal(empty(settle(p, T0 + 3600_000 + 2)), true);
});

test("a nonce: used with its place, given back with it, kept through its last millisecond", () => {
  const p = settle(null, T0);
  const until = T0 + 6 * 60_000;
  const got = take(p, T0, 10, "n1", until);
  assert.deepEqual(take(p, T0, 10, "n1", until), { stamp: null, why: "used" });
  // (Refused, so nothing was taken.)
  assert.equal(p.made.length, 1);
  give(p, got.stamp!, "n1");
  assert.equal(take(p, T0, 10, "n1", until).stamp, T0);
  // The ticket's time check still takes it at exactly until: so is the nonce still kept then.
  assert.deepEqual(take(settle(p, until), until, 10, "n1", until), { stamp: null, why: "used" });
  assert.equal(take(settle(p, until + 1), until + 1, 10, "n1", until).stamp, until + 1);
});
