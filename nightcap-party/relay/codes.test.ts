// Run: npm test (from nightcap-party/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { BUCKETS, CodeBook, Recent, REST_MS, STRICT_PER_HOUR, WrongCodes, pickCode } from "./codes.ts";

const T0 = 1_700_000_000_000;
const HOUR = 3600_000, MINUTE = 60_000;

test("a code is 6 digits, found while its room is on, gone when freed or at its end", () => {
  const book = new CodeBook();
  const code = book.make("room-a", T0 + 6 * HOUR, T0)!;
  assert.match(code, /^[1-9]\d{5}$/);
  assert.equal(book.find(code, T0 + 1000), "room-a");
  assert.equal(book.find(code, T0 + 6 * HOUR), null);
  // (Only its own room frees it.)
  book.free(code, "room-b", T0 + 2000);
  assert.equal(book.find(code, T0 + 3000), "room-a");
  book.free(code, "room-a", T0 + 4000);
  assert.equal(book.find(code, T0 + 5000), null);
});

test("codes are unique among open rooms, and a freed or ended one rests an hour", () => {
  const book = new CodeBook();
  const seen = new Set<string>();
  for (let i = 0; i < 2000; i++) seen.add(book.make(`room-${i}`, T0 + HOUR, T0)!);
  assert.equal(seen.size, 2000);
  // (The picker skips every code still taken.)
  const taken = new Set(["123456"]);
  for (let i = 0; i < 200; i++) assert.notEqual(pickCode(c => taken.has(c)), "123456");
  assert.equal(pickCode(() => true), null);

  const one = new CodeBook();
  const code = one.make("room-a", T0 + HOUR, T0)!;
  one.free(code, "room-a", T0 + 10 * MINUTE);
  // (Every pick would be this code: refused while it rests, taken once its hour is over.)
  const only = (book: CodeBook, now: number) => {
    const random = crypto.getRandomValues;
    crypto.getRandomValues = (<T extends ArrayBufferView>(a: T) => { (a as any)[0] = Number(code) - 100000; return a; }) as any;
    try {
      return book.make("room-b", now + HOUR, now);
    } finally {
      crypto.getRandomValues = random;
    }
  };
  assert.equal(only(one, T0 + 10 * MINUTE + REST_MS - 1), null);
  assert.equal(only(one, T0 + 10 * MINUTE + REST_MS), code);
  // (Never freed: it rests an hour after its room's end.)
  const two = new CodeBook();
  assert.equal(only(two, T0), code);
  assert.equal(only(two, T0 + 2 * HOUR - 1), null);
  assert.equal(only(two, T0 + 2 * HOUR), code);
  two.tidy(T0 + 4 * HOUR);
  assert.equal(two.find(code, T0 + 4 * HOUR), null);
});

test("ten wrong codes a minute per address range, then too_many until the minute is over", () => {
  const guard = new WrongCodes(200);
  for (let i = 0; i < 10; i++) {
    assert.equal(guard.refusal("1.2.3.4", T0 + i), null);
    guard.wrong("1.2.3.4", T0 + i);
  }
  assert.equal(guard.refusal("1.2.3.4", T0 + 10), "too_many");
  assert.equal(guard.refusal("5.6.7.8", T0 + 10), null);
  assert.equal(guard.refusal("1.2.3.4", T0 + MINUTE), null);
});

test("strict mode: past the relay-wide cap only new wrong codes count, 3 an hour per range, then busy", () => {
  const guard = new WrongCodes(20);
  // 20 ranges make one wrong code each: the 20th reaches the cap.
  for (let i = 0; i < 20; i++) {
    assert.equal(guard.refusal(`10.0.0.${i}`, T0), null);
    guard.wrong(`10.0.0.${i}`, T0);
  }
  assert.equal(guard.state.strictSince, T0);
  // (Wrong codes from before strict mode don't count: each range still has its 3.)
  for (let i = 0; i < 3; i++) {
    assert.equal(guard.refusal("10.0.0.1", T0 + i), null);
    guard.wrong("10.0.0.1", T0 + i);
  }
  assert.equal(guard.refusal("10.0.0.1", T0 + 3), "busy");
  // An hour on, everyone's wrong codes are back under the cap: strict mode ends.
  assert.equal(guard.refusal("10.0.0.1", T0 + HOUR + MINUTE), null);
  assert.equal(guard.state.strictSince, null);
  assert.deepEqual(guard.state.slots, {});
});

test("strict mode: a range's 3 come back an hour after each, while strict mode goes on", () => {
  const guard = new WrongCodes(5);
  for (let i = 0; i < 5; i++) guard.wrong("10.0.0.1", T0 + i * 1000);
  assert.ok(guard.state.strictSince !== null);
  for (let i = 0; i < 3; i++) guard.wrong("10.0.0.2", T0 + 10 * MINUTE);
  assert.equal(guard.refusal("10.0.0.2", T0 + 10 * MINUTE), "busy");
  // (Others keep it strict: wrong codes every few minutes.)
  for (let m = 15; m <= 70; m += 5) guard.wrong(`10.1.0.${m}`, T0 + m * MINUTE);
  assert.ok(guard.state.strictSince !== null);
  assert.equal(guard.refusal("10.0.0.2", T0 + 70 * MINUTE), null);
});

test("the guard's state is plain JSON and says when it changed", () => {
  const guard = new WrongCodes(200);
  assert.equal(guard.refusal("1.2.3.4", T0), null);
  assert.equal(guard.dirty, false);
  guard.wrong("1.2.3.4", T0);
  assert.equal(guard.dirty, true);
  const again = new WrongCodes(200, JSON.parse(JSON.stringify(guard.state)));
  assert.deepEqual(again.state, guard.state);
});

test("recent counts forget quiet keys, and a key on request", () => {
  const counts = new Recent(2);
  counts.add("a", T0);
  counts.add("a", T0 + 1);
  assert.equal(counts.full("a", T0 + 2), true);
  assert.equal(counts.full("a", T0 + MINUTE + 1), false);
  counts.add("b", T0);
  counts.add("b", T0);
  counts.forget("b");
  assert.equal(counts.full("b", T0), false);
  const hourly = new Recent(1, HOUR);
  hourly.add("c", T0);
  assert.equal(hourly.full("c", T0 + HOUR - 1), true);
  assert.equal(hourly.full("c", T0 + HOUR), false);
});

test("strict mode from many addresses: a flood from 300 ranges blocks only the buckets it shares", () => {
  const guard = new WrongCodes(5);
  for (let i = 0; i < 5; i++) guard.wrong(`10.0.0.${i}`, T0);
  assert.ok(guard.state.strictSince !== null);
  // An attacker with 300 addresses, as many wrong codes as each is let make.
  for (let i = 0; i < 300; i++) {
    const range = `172.16.${i >> 8}.${i & 255}`;
    for (let n = 0; n < 5; n++) if (!guard.refusal(range, T0 + 1000)) guard.wrong(range, T0 + 1000);
  }
  // (Its own ranges are all held back now.)
  assert.equal(guard.refusal("172.16.0.7", T0 + 2000), "busy");
  // Newcomers: most still get their code looked up (300 ranges fill at most 300 of 1024 buckets).
  const fresh = Array.from({ length: 1000 }, (_, i) => `192.0.${i >> 8}.${i & 255}`);
  const inside = fresh.filter(r => guard.refusal(r, T0 + 2000) === null).length;
  assert.ok(inside > 600 && inside < 900, `${inside} of 1000 got in`);
  // (The saved state stays small: one digit per bucket per 10 minutes.)
  assert.ok(JSON.stringify(guard.state).length < 2 * BUCKETS, `${JSON.stringify(guard.state).length} bytes`);
  // An hour on (others keeping it strict), the buckets are empty again.
  for (let m = 5; m <= 70; m += 5) for (let i = 0; i < 5; i++) guard.wrong(`10.0.0.${i}`, T0 + m * MINUTE);
  assert.ok(guard.state.strictSince !== null);
  assert.equal(guard.refusal("172.16.0.7", T0 + 70 * MINUTE), null);
});

test("buckets come from a salted hash: another relay (or a restart) puts ranges elsewhere", () => {
  const a = new WrongCodes(1), b = new WrongCodes(1);
  a.wrong("x", T0);
  b.wrong("x", T0);
  for (let i = 0; i < 3; i++) a.wrong("10.0.0.1", T0);
  // (About 1 range in 1024 shares 10.0.0.1's bucket.)
  const sharedWithA = Array.from({ length: 20_000 }, (_, i) => `10.${i >> 16}.${(i >> 8) & 255}.${i & 255}`).filter(r => a.refusal(r, T0) === "busy");
  assert.ok(sharedWithA.length > 3 && sharedWithA.length < 60, `${sharedWithA.length}`);
  for (let i = 0; i < 3; i++) b.wrong("10.0.0.1", T0);
  assert.ok(sharedWithA.some(r => b.refusal(r, T0) === null));
  // (Each strict spell draws a new salt.)
  const spell = new WrongCodes(1);
  const salts = new Set<string>();
  for (let h = 0; h < 3; h++) {
    spell.wrong("10.0.0.9", T0 + h * 2 * HOUR);
    assert.ok(spell.state.strictSince !== null);
    salts.add(spell.state.salt);
  }
  assert.equal(salts.size, 3);
  // (Kept with the saved state during a spell, so the codes object's buckets stay put.)
  assert.equal(new WrongCodes(1, JSON.parse(JSON.stringify(a.state))).refusal("10.0.0.1", T0), "busy");
});

test("a found code clears its range's minute, at most 3 times an hour, and never a bucket", () => {
  const guard = new WrongCodes(1000);
  for (let i = 0; i < 10; i++) guard.wrong("1.2.3.4", T0);
  assert.equal(guard.refusal("1.2.3.4", T0), "too_many");
  // (Its own code: the joins it made elsewhere no longer hold it back.)
  guard.found("1.2.3.4", T0);
  assert.equal(guard.refusal("1.2.3.4", T0), null);
  for (let n = 0; n < 2; n++) {
    for (let i = 0; i < 10; i++) guard.wrong("1.2.3.4", T0);
    guard.found("1.2.3.4", T0);
  }
  // (A known code can't be used to keep guessing: the 4th find in an hour clears nothing.)
  for (let i = 0; i < 10; i++) guard.wrong("1.2.3.4", T0);
  guard.found("1.2.3.4", T0);
  assert.equal(guard.refusal("1.2.3.4", T0), "too_many");
  // Strict: a find leaves the bucket's count as it was.
  const strict = new WrongCodes(1);
  strict.wrong("9.9.9.9", T0);
  for (let i = 0; i < STRICT_PER_HOUR; i++) strict.wrong("1.2.3.4", T0);
  strict.found("1.2.3.4", T0);
  assert.equal(strict.refusal("1.2.3.4", T0), "busy");
});
