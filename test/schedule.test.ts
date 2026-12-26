import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { formatDuration, parseDuration } from "../src/duration.ts";
import { latestRing, nextRing, parseTime, type Schedule } from "../src/schedule.ts";

const at = (text: string) => Date.parse(text);
const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());
const NEW_YORK = "America/New_York";

function rings(schedule: Schedule, after: string, count: number): (string | null)[] {
  const found: (string | null)[] = [];
  let time: number | null = at(after);
  for (let i = 0; i < count && time !== null; i++) {
    time = nextRing(schedule, time);
    found.push(iso(time));
  }
  return found;
}

describe("durations", () => {
  it("reads and writes them", () => {
    assert.equal(parseDuration("90s", "in"), 90_000);
    assert.equal(parseDuration("1h30m", "in"), 5_400_000);
    assert.equal(formatDuration(parseDuration("1w2d3h4m5s", "in")), "1w2d3h4m5s");
    assert.equal(formatDuration(90_000), "1m30s");
  });

  it("refuses what is not one", () => {
    for (const wrong of ["", "10", "m", "0s", "10 minutes", "-5m", "30m1h", "99999w", 10, null]) {
      assert.throws(() => parseDuration(wrong, "in"), { code: "invalid", field: "in" }, String(wrong));
    }
  });
});

describe("times", () => {
  it("reads an offset, or the wall clock of the time zone", () => {
    assert.equal(iso(parseTime("2027-01-31T09:00:00-03:00", "at", NEW_YORK)), "2027-01-31T12:00:00.000Z");
    assert.equal(iso(parseTime("2027-01-31T09:00", "at", NEW_YORK)), "2027-01-31T14:00:00.000Z");
    assert.equal(iso(parseTime("2027-07-01T09:00:30.250", "at", NEW_YORK)), "2027-07-01T13:00:30.250Z");
    assert.equal(iso(parseTime("2027-01-31T09:00", "at", "Asia/Kathmandu")), "2027-01-31T03:15:00.000Z");
  });

  it("handles the nights the clock changes", () => {
    assert.equal(iso(parseTime("2027-03-14T02:30", "at", NEW_YORK)), "2027-03-14T07:30:00.000Z"); // 03:30
    assert.equal(iso(parseTime("2027-03-14T03:00", "at", NEW_YORK)), "2027-03-14T07:00:00.000Z");
    assert.equal(iso(parseTime("2027-11-07T01:30", "at", NEW_YORK)), "2027-11-07T05:30:00.000Z"); // the first
    assert.equal(iso(parseTime("2027-11-07T02:00", "at", NEW_YORK)), "2027-11-07T07:00:00.000Z");
  });

  it("refuses what is not a time", () => {
    for (const wrong of ["tomorrow", "2027-02-30T09:00", "2027-01-31", "2027-01-31T25:00", "", 5]) {
      assert.throws(() => parseTime(wrong, "at", "UTC"), { code: "invalid", field: "at" }, String(wrong));
    }
  });
});

describe("the next ring", () => {
  it("keeps the wall clock of a cron across a clock change", () => {
    assert.deepEqual(rings({ cron: "0 9 * * *", timezone: NEW_YORK }, "2027-03-13T00:00Z", 3), [
      "2027-03-13T14:00:00.000Z",
      "2027-03-14T13:00:00.000Z",
      "2027-03-15T13:00:00.000Z",
    ]);
  });

  it("rings a daily cron once on both nights the clock changes", () => {
    assert.deepEqual(rings({ cron: "30 2 * * *", timezone: NEW_YORK }, "2027-03-14T05:00Z", 2), [
      "2027-03-14T07:00:00.000Z",
      "2027-03-15T06:30:00.000Z",
    ]);
    assert.deepEqual(rings({ cron: "30 1 * * *", timezone: NEW_YORK }, "2027-11-07T04:00Z", 2), [
      "2027-11-07T05:30:00.000Z",
      "2027-11-08T06:30:00.000Z",
    ]);
  });

  it("does not drift with every", () => {
    const schedule = { every: 600_000, from: at("2027-01-01T00:10:00Z"), timezone: "UTC" };
    assert.deepEqual(rings(schedule, "2027-01-01T00:00:00Z", 2), [
      "2027-01-01T00:10:00.000Z",
      "2027-01-01T00:20:00.000Z",
    ]);
    assert.equal(iso(nextRing(schedule, at("2027-01-01T05:03:21Z"))), "2027-01-01T05:10:00.000Z");
  });

  it("stays within the days and hours of only", () => {
    const office: Schedule = {
      cron: "0 */4 * * *",
      timezone: NEW_YORK,
      only: { weekdays: ["mon", "fri"], between: ["08:00", "16:00"] },
    };
    assert.deepEqual(rings(office, "2027-01-01T00:00Z", 5), [
      "2027-01-01T13:00:00.000Z", // Friday 08:00
      "2027-01-01T17:00:00.000Z", // Friday 12:00; 16:00 is already out
      "2027-01-04T13:00:00.000Z", // Monday
      "2027-01-04T17:00:00.000Z",
      "2027-01-08T13:00:00.000Z",
    ]);
  });

  it("lets the hours cross midnight", () => {
    const night: Schedule = { cron: "0 * * * *", timezone: "UTC", only: { between: ["23:00", "02:00"] } };
    assert.deepEqual(rings(night, "2027-01-01T12:00Z", 4), [
      "2027-01-01T23:00:00.000Z",
      "2027-01-02T00:00:00.000Z",
      "2027-01-02T01:00:00.000Z",
      "2027-01-02T23:00:00.000Z",
    ]);
  });

  it("ends at until, and says so when it can never ring", () => {
    const until = at("2027-01-02T10:00Z");
    assert.deepEqual(rings({ cron: "0 9 * * *", timezone: "UTC", until }, "2027-01-01T00:00Z", 5), [
      "2027-01-01T09:00:00.000Z",
      "2027-01-02T09:00:00.000Z",
      null,
    ]);
    assert.equal(
      nextRing({ cron: "0 9 * * *", timezone: "UTC", only: { between: ["10:00", "11:00"] } }, 0),
      null,
    );
    assert.equal(nextRing({ cron: "0 0 31 2 *", timezone: "UTC" }, 0), null);
  });

  it("finds the latest of many missed ones quickly", () => {
    const minute: Schedule = { cron: "* * * * *", timezone: "UTC" };
    const began = performance.now();
    assert.equal(
      iso(latestRing(minute, at("2026-01-01T00:00Z"), at("2027-01-01T00:00:30Z"))),
      "2027-01-01T00:00:00.000Z",
    );
    assert.ok(performance.now() - began < 500);
    const yearly: Schedule = { cron: "0 9 1 1 *", timezone: "UTC" };
    assert.equal(
      iso(latestRing(yearly, at("2020-01-01T09:00Z"), at("2027-06-01T00:00Z"))),
      "2027-01-01T09:00:00.000Z",
    );
    const daily: Schedule = { cron: "0 9 * * *", timezone: "UTC" };
    assert.equal(
      iso(latestRing(daily, at("2027-01-01T09:00Z"), at("2027-01-01T09:00Z"))),
      "2027-01-01T09:00:00.000Z",
    );
  });
});
