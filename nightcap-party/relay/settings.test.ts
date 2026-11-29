// Run: npm test (from nightcap-party/)
import { test } from "node:test";
import assert from "node:assert/strict";
import { relayName, relaySettings } from "./settings.ts";
import { settingsProblem } from "./web.ts";

test("the relay's settings: missing or empty take today's defaults", () => {
  assert.deepEqual(relaySettings({}), {
    limits: { maxPeople: 10, lifeMs: 6 * 3600_000, liveLifeMs: 12 * 3600_000, awayMs: 30 * 60_000, emptyMs: 30 * 60_000, unusedMs: 2 * 60_000,
              maxCommands: 6000, maxStatuses: 1000 },
    perHour: 10, perKeyHour: 200, openMax: 200, wrongPerHour: 1000, name: "", relayId: null,
  });
  assert.deepEqual(relaySettings({ PARTY_MAX_PEOPLE: "", PARTY_MAX_HOURS: "  ", PARTIES_PER_HOUR: undefined }), relaySettings({}));
});

test("the relay's settings: good ones are taken, as text or numbers", () => {
  const s = relaySettings({
    PARTY_MAX_PEOPLE: "4", PARTY_MAX_HOURS: " 3 ", PARTY_MAX_HOURS_LIVE: "8", PARTY_EMPTY_END_MINUTES: "15", PARTY_AWAY_DROP_MINUTES: "10",
    PARTY_UNUSED_END_MINUTES: "5", PARTIES_PER_HOUR: 20, PARTIES_OPEN_MAX: "50", PARTY_MAX_COMMANDS: "100", PARTY_MAX_STATUSES: "200",
    PARTIES_PER_HOUR_PER_KEY: "30", PARTY_WRONG_CODES_PER_HOUR: "50", PARTY_NAME: " Sam's relay ", PARTY_RELAY_ID: "r_8f3K-x",
  });
  assert.deepEqual(s, {
    limits: { maxPeople: 4, lifeMs: 3 * 3600_000, liveLifeMs: 8 * 3600_000, awayMs: 10 * 60_000, emptyMs: 15 * 60_000, unusedMs: 5 * 60_000,
              maxCommands: 100, maxStatuses: 200 },
    perHour: 20, perKeyHour: 30, openMax: 50, wrongPerHour: 50, name: "Sam's relay", relayId: "r_8f3K-x",
  });
  // (A day is the longest party now: codes are the relay's own.)
  assert.equal(relaySettings({ PARTY_MAX_HOURS: "24", PARTY_MAX_HOURS_LIVE: "24" }).limits.liveLifeMs, 24 * 3600_000);
});

test("the relay's settings: a bad one stops it, saying which", () => {
  for (const [name, value] of [["PARTY_MAX_PEOPLE", "1"], ["PARTY_MAX_PEOPLE", "11"], ["PARTY_MAX_HOURS", "0"], ["PARTY_MAX_HOURS", "6.5"],
                               ["PARTY_MAX_HOURS", "25"], ["PARTY_MAX_HOURS_LIVE", "25"], ["PARTY_MAX_HOURS_LIVE", "0"], ["PARTIES_PER_HOUR", "-3"], ["PARTY_MAX_COMMANDS", "lots"], ["PARTIES_OPEN_MAX", "1e3"],
                               ["PARTY_AWAY_DROP_MINUTES", "99999999"], ["PARTIES_PER_HOUR_PER_KEY", "0"], ["PARTY_WRONG_CODES_PER_HOUR", "0"]]) {
    assert.throws(() => relaySettings({ [name]: value }), new RegExp(`^Error: ${name} must be a whole number from \\d+ to \\d+ \\(default \\d+\\)`), `${name}=${value}`);
  }
});

test("the relay's id: letters, digits, _ and - only, so it can sit in a ticket", () => {
  for (const id of ["a.b", "has space", "x".repeat(65), "é"]) {
    assert.throws(() => relaySettings({ PARTY_RELAY_ID: id }), /^Error: PARTY_RELAY_ID must be 1 to 64/, id);
  }
  assert.equal(relaySettings({ PARTY_RELAY_ID: "x".repeat(64) }).relayId, "x".repeat(64));
});

test("the relay's name: no control, invisible or direction-changing characters, at most 30", () => {
  assert.equal(relayName("Sam\u202E's\u2066 relay\n\u200B"), "Sam's relay");
  assert.equal(relayName("a".repeat(40)), "a".repeat(30));
  assert.equal(relayName("🎬".repeat(31)), "🎬".repeat(30));
  assert.equal(relayName("\u0000\u0007 "), "");
});

test("only a setting's own name counts (never one objects already have)", () => {
  assert.deepEqual(relaySettings(Object.create({ PARTY_MAX_PEOPLE: "3" })), relaySettings({}));
});

test("a Worker with a bad setting answers 503, saying which only in its log; good ones answer nothing", async () => {
  assert.equal(settingsProblem(() => relaySettings({ PARTY_MAX_HOURS: "6" })), null);
  const said = console.error;
  let logged = "";
  console.error = (m: string) => (logged += m);
  try {
    const bad = settingsProblem(() => relaySettings({ PARTIES_PER_HOUR: "zero" }))!;
    assert.equal(bad.status, 503);
    assert.equal(bad.headers.get("access-control-allow-origin"), "*");
    assert.deepEqual(await bad.json(), { error: "settings" });
    assert.match(logged, /PARTIES_PER_HOUR must be a whole number from 1 to 10000 \(default 10\), not "zero"/);
  } finally {
    console.error = said;
  }
});
