import assert from "node:assert/strict";
import { statSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { WakeBell } from "../src/wakebell.ts";
import { DAY, HOUR, httpAgent, MINUTE, SECOND, setUp, tempFolder } from "./helpers.ts";

const call = { handler: "agent" };

describe("ringing", () => {
  it("rings once at the time, with the payload as it came", async (t) => {
    const { bells, calls, pass } = setUp(t);
    const payload = { task: "stretch", list: [1, null, { deep: "é" }] };
    const bell = bells.add({ name: "Stretch", in: "10m", call, payload });
    assert.equal(bell.next_ring_at, "2027-01-01T08:10:00.000Z");

    await pass(9 * MINUTE + 59 * SECOND);
    assert.equal(calls.length, 0);
    await pass(2 * MINUTE);
    const [ring] = bells.rings();
    assert.deepEqual(calls, [
      {
        ring: ring!.id,
        bell: bell.id,
        name: "Stretch",
        due_at: "2027-01-01T08:10:00.000Z",
        late: false,
        reminder: 0,
        payload,
        called_at: "2027-01-01T08:10:00.000Z",
      },
    ]);
    assert.equal(ring!.status, "done");
    assert.equal(bells.get(bell.id).status, "finished");
    assert.equal(bells.get(bell.id).next_ring_at, null);
  });

  it("repeats, by interval and by cron", async (t) => {
    const { bells, calls, pass } = setUp(t);
    bells.set("interval", { every: "20m", call });
    bells.set("cron", { cron: "30 * * * *", timezone: "UTC", call });
    await pass(HOUR, 10 * SECOND);
    assert.deepEqual(
      calls.map((c) => [c.bell, c.called_at.slice(11, 16)]),
      [
        ["interval", "08:20"],
        ["cron", "08:30"],
        ["interval", "08:40"],
        ["interval", "09:00"],
      ],
    );
  });

  it("finishes after until", async (t) => {
    const { bells, calls, pass } = setUp(t);
    const { id } = bells.add({ every: "10m", until: "2027-01-01T08:25:00Z", call });
    await pass(HOUR, MINUTE);
    assert.equal(calls.length, 2);
    assert.equal(bells.get(id).status, "finished");
  });

  it("turns many missed rings into one, late, and goes on", async (t) => {
    const { bells, calls, jump, pass } = setUp(t);
    bells.add({ every: "10m", call });
    await jump(3 * DAY + 4 * MINUTE);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.late, true);
    assert.equal(calls[0]!.due_at, "2027-01-04T08:00:00.000Z");
    await pass(6 * MINUTE);
    assert.equal(calls.length, 2);
    assert.equal(calls[1]!.late, false);
  });

  it("skips what was missed when told to, and keeps a record of it", async (t) => {
    const { bells, calls, jump, pass } = setUp(t);
    const once = bells.add({ in: "10m", missed: "skip", call });
    const repeating = bells.add({ every: "1h", missed: "skip", call });
    await jump(90 * MINUTE);
    assert.equal(calls.length, 0);
    assert.equal(bells.get(once.id).status, "finished");
    assert.equal(bells.rings({ bell: once.id })[0]!.status, "skipped");
    await pass(30 * MINUTE);
    assert.deepEqual(
      calls.map((c) => c.bell),
      [repeating.id],
    );
  });

  it("never has two calls going on for one bell: what came due meanwhile becomes one", async (t) => {
    const { bells, calls, agent, move, jump } = setUp(t);
    let answer = () => {};
    agent(() => new Promise<void>((resolve) => (answer = resolve)));
    bells.add({ every: "1m", call });
    for (let i = 0; i < 3; i++) {
      move(MINUTE);
      await new Promise(setImmediate);
      assert.equal(calls.length, 1);
    }
    answer();
    await bells.settled();
    agent(() => undefined);
    await jump(0);
    assert.deepEqual(
      calls.map((c) => c.due_at.slice(11, 16)),
      ["08:01", "08:03"],
    );
    assert.deepEqual(
      bells.rings().map((r) => r.status),
      ["done", "superseded", "done"],
    );
  });

  it("rings now when asked, without touching its own times", async (t) => {
    const { bells, calls, jump } = setUp(t);
    const bell = bells.add({ in: "10m", call });
    bells.ring(bell.id);
    await jump(0);
    assert.equal(calls.length, 1);
    assert.equal(bells.get(bell.id).next_ring_at, bell.next_ring_at);
  });

  it("limits the calls going on at the same time", async (t) => {
    let going = 0;
    let most = 0;
    const { bells, calls, agent, jump } = setUp(t, { concurrency: 3 });
    agent(async () => {
      most = Math.max(most, ++going);
      await new Promise((resolve) => setTimeout(resolve, 2));
      going--;
    });
    for (let i = 0; i < 10; i++) bells.add({ in: "1m", call });
    await jump(MINUTE);
    for (let i = 0; i < 5; i++) await jump(0);
    assert.equal(calls.length, 10);
    assert.equal(most, 3);
  });
});

describe("an agent that is off", () => {
  it("is tried again, with longer and longer waits", async (t) => {
    const { bells, calls, agent, pass } = setUp(t);
    agent(() => {
      throw new Error("restarting");
    });
    const { id } = bells.add({ in: "1m", call });
    await pass(3 * MINUTE);
    assert.deepEqual(
      calls.map((c) => c.called_at.slice(11, 19)),
      ["08:01:00", "08:01:05", "08:01:20", "08:01:50", "08:02:50"],
    );
    assert.equal(new Set(calls.map((c) => c.ring)).size, 1);
    assert.equal(bells.rings({ bell: id })[0]!.last_error, "restarting");
    agent(() => undefined);
    await pass(10 * MINUTE);
    assert.equal(bells.rings({ bell: id })[0]!.status, "done");
    assert.equal(bells.rings({ bell: id })[0]!.last_error, null);
  });

  it("is given up on after the retries", async (t) => {
    const { bells, calls, agent, pass } = setUp(t);
    agent(() => Promise.reject(new Error("no")));
    bells.add({ in: "1m", retries: 2, call });
    await pass(HOUR, SECOND * 5);
    assert.equal(calls.length, 3);
    const ring = bells.rings()[0]!;
    assert.deepEqual([ring.status, ring.attempts, ring.deliveries], ["failed", 3, 0]);
  });

  it("keeps trying for about six hours by default", async (t) => {
    const { bells, calls, agent, pass, now } = setUp(t);
    agent(() => Promise.reject(new Error("no")));
    bells.add({ in: "1m", call });
    const began = now() + MINUTE;
    await pass(8 * HOUR, 5 * SECOND);
    assert.equal(calls.length, 11);
    const hours = (Date.parse(calls.at(-1)!.called_at) - began) / HOUR;
    assert.ok(hours > 5.5 && hours < 6.5, String(hours));
  });

  it("is not called about an old ring once a new one came", async (t) => {
    const { bells, calls, agent, pass } = setUp(t);
    agent(() => Promise.reject(new Error("no")));
    bells.add({ every: "1m", call });
    await pass(2 * MINUTE);
    agent(() => undefined);
    await pass(10 * SECOND);
    const [second, first] = bells.rings();
    assert.equal(first!.status, "superseded");
    assert.equal(second!.status, "done");
    assert.equal(calls.at(-1)!.ring, second!.id);
  });

  it("is cut off when it takes too long", async (t) => {
    const { bells, agent, jump } = setUp(t);
    agent(() => new Promise(() => {}));
    bells.add({ in: "1m", timeout: "1s", retries: 0, call });
    await jump(MINUTE);
    const ring = bells.rings()[0]!;
    assert.deepEqual([ring.status, ring.last_error], ["failed", "no answer in 1s"]);
  });
});

describe("until done", () => {
  const until_done = { every: "10m", times: 2 };

  it("calls again until the agent says done", async (t) => {
    const { bells, calls, pass } = setUp(t);
    bells.add({ in: "1m", until_done, call });
    await pass(12 * MINUTE);
    assert.deepEqual(
      calls.map((c) => c.reminder),
      [0, 1],
    );
    const ring = bells.rings()[0]!;
    assert.equal(ring.status, "waiting");
    assert.equal(bells.done(ring.id).status, "done");
    await pass(HOUR);
    assert.equal(calls.length, 2);
  });

  it("gives up after the last reminder", async (t) => {
    const { bells, calls, pass } = setUp(t);
    bells.add({ in: "1m", until_done, call });
    await pass(HOUR);
    assert.equal(calls.length, 3);
    assert.equal(bells.rings()[0]!.status, "unanswered");
  });

  it("takes done and snooze in the answer to the call", async (t) => {
    const { bells, calls, agent, pass } = setUp(t);
    agent(({ reminder }) => (reminder === 0 ? { snooze: "30m" } : { done: true }));
    bells.add({ in: "1m", until_done, call });
    await pass(2 * HOUR);
    assert.deepEqual(
      calls.map((c) => c.called_at.slice(11, 16)),
      ["08:01", "08:31"],
    );
    assert.equal(bells.rings()[0]!.status, "done");
  });

  it("takes done and snooze during the call", async (t) => {
    const { bells, calls, agent, pass } = setUp(t);
    agent(({ ring, reminder }) => {
      if (reminder === 0) bells.snooze(ring, "5m");
      else bells.done(ring);
    });
    bells.add({ in: "1m", until_done, call });
    await pass(2 * HOUR);
    assert.deepEqual(
      calls.map((c) => c.called_at.slice(11, 16)),
      ["08:01", "08:06"],
    );
    const ring = bells.rings()[0]!;
    assert.deepEqual([ring.status, ring.deliveries], ["done", 2]);
  });

  it("starts the reminders over after a snooze", async (t) => {
    const { bells, calls, pass } = setUp(t);
    bells.add({ in: "1m", until_done, call });
    await pass(HOUR);
    bells.snooze(bells.rings()[0]!.id, "1h");
    await pass(2 * HOUR);
    assert.equal(calls.length, 6);
    assert.equal(bells.rings()[0]!.status, "unanswered");
  });

  it("does not take a broken snooze for an error of the call", async (t) => {
    const { bells, agent, pass } = setUp(t);
    agent(() => ({ snooze: "a while" }));
    bells.add({ in: "1m", call });
    await pass(2 * MINUTE);
    const ring = bells.rings()[0]!;
    assert.equal(ring.status, "done");
    assert.match(ring.last_error!, /asked to snooze/);
  });
});

describe("changing a bell", () => {
  it("keeps the next ring when set again with the same time", async (t) => {
    const { bells, calls, pass } = setUp(t);
    const input = { every: "10m", call, payload: 1 };
    assert.equal(bells.set("mine", input).created, true);
    await pass(9 * MINUTE);
    const again = bells.set("mine", { ...input, payload: 2 });
    assert.equal(again.created, false);
    assert.equal(again.bell.next_ring_at, "2027-01-01T08:10:00.000Z");
    await pass(MINUTE);
    assert.equal(calls[0]!.payload, 2);
  });

  it("does not ring a past time twice when set again", async (t) => {
    const { bells, calls, pass } = setUp(t);
    const input = { at: "2027-01-01T08:05:00Z", call };
    bells.set("once", input);
    await pass(HOUR, MINUTE);
    assert.equal(bells.set("once", input).bell.status, "finished");
    await pass(HOUR, MINUTE);
    assert.equal(calls.length, 1);
  });

  it("rings at the new time only", async (t) => {
    const { bells, calls, agent, pass } = setUp(t);
    agent(() => Promise.reject(new Error("no")));
    bells.set("mine", { in: "1m", call });
    await pass(MINUTE);
    agent(() => undefined);
    bells.set("mine", { in: "30m", call });
    await pass(HOUR, SECOND * 10);
    assert.deepEqual(
      calls.map((c) => c.called_at.slice(11, 16)),
      ["08:01", "08:31"],
    );
    assert.deepEqual(
      bells.rings().map((r) => r.status),
      ["done", "cancelled"],
    );
  });

  it("is silent while paused, and does not catch up", async (t) => {
    const { bells, calls, pass } = setUp(t);
    const { id } = bells.add({ every: "10m", call });
    assert.equal(bells.pause(id).next_ring_at, null);
    await pass(HOUR, MINUTE);
    assert.equal(calls.length, 0);
    assert.equal(bells.resume(id).next_ring_at, "2027-01-01T09:10:00.000Z");
    await pass(10 * MINUTE);
    assert.equal(calls.length, 1);
  });

  it("does not try again after a pause during the call", async (t) => {
    const { bells, calls, agent, pass } = setUp(t);
    const { id } = bells.add({ every: "1m", call });
    agent(() => {
      bells.pause(id);
      throw new Error("no");
    });
    await pass(HOUR, 10 * SECOND);
    assert.equal(calls.length, 1);
    assert.equal(bells.rings()[0]!.status, "cancelled");
    assert.equal(bells.get(id).status, "paused");
  });

  it("survives a removal during the call", async (t) => {
    const { bells, agent, pass } = setUp(t);
    const { id } = bells.add({ in: "1m", call });
    agent(() => bells.remove(id));
    await pass(2 * MINUTE);
    assert.deepEqual(bells.list(), []);
    assert.deepEqual(bells.rings(), []);
    assert.throws(() => bells.get(id), { code: "not_found" });
  });

  it("forgets old rings and long finished bells", async (t) => {
    const { bells, pass, jump } = setUp(t);
    const repeating = bells.add({ every: "1m", call });
    const once = bells.add({ in: "1m", call });
    await pass(150 * MINUTE, MINUTE);
    assert.equal(bells.rings({ bell: repeating.id, limit: 500 }).length, 100);
    assert.equal(bells.get(once.id).status, "finished");
    await jump(31 * DAY);
    assert.throws(() => bells.get(once.id), { code: "not_found" });
    assert.equal(bells.list().length, 1);
  });
});

describe("what an agent may send", () => {
  const wrong: [string, unknown, string][] = [
    ["no time", { call }, "bell"],
    ["two times", { in: "1m", every: "1m", call }, "bell"],
    ["a past time", { at: "2026-01-01T00:00:00Z", call }, "at"],
    ["a typo", { in: "1m", call, until_dnoe: {} }, "until_dnoe"],
    ["no one to call", { in: "1m" }, "call"],
    ["two to call", { in: "1m", call: { handler: "a", url: "http://a" } }, "call"],
    ["a file address", { in: "1m", call: { url: "file:///etc/passwd" } }, "call.url"],
    ["a password in the address", { in: "1m", call: { url: "http://a:b@localhost" } }, "call.url"],
    [
      "a false signature",
      { in: "1m", call: { url: "http://a", headers: { "Webhook-Id": "1" } } },
      "call.headers",
    ],
    ["a broken header", { in: "1m", call: { url: "http://a", headers: { a: "b\r\nc: d" } } }, "call.headers"],
    ["a command as text", { in: "1m", call: { command: "rm -rf" } }, "call.command"],
    ["a relative folder", { in: "1m", call: { command: ["ls"], cwd: "." } }, "call.cwd"],
    ["six cron fields", { cron: "* * * * * *", call }, "cron"],
    ["a wrong cron", { cron: "61 * * * *", call }, "cron"],
    ["an unknown zone", { cron: "* * * * *", timezone: "Mars/Base", call }, "timezone"],
    ["limits on one time", { in: "1m", only: { weekdays: ["mon"] }, call }, "only"],
    ["an empty limit", { every: "1h", only: {}, call }, "only"],
    ["an unknown day", { every: "1h", only: { weekdays: ["monday"] }, call }, "only.weekdays"],
    ["an unknown hour", { every: "1h", only: { between: ["8", "24:00"] }, call }, "only.between"],
    ["hours that never come", { cron: "0 9 * * *", only: { between: ["10:00", "11:00"] }, call }, "cron"],
    ["an end before the start", { every: "1h", until: "2027-01-01T08:30:00Z", call }, "every"],
    ["too many retries", { in: "1m", retries: 101, call }, "retries"],
    ["a huge payload", { in: "1m", payload: "x".repeat(70_000), call }, "payload"],
    ["reminders without end", { in: "1m", until_done: { every: "1m" }, call }, "until_done.times"],
    ["nothing", null, "bell"],
  ];
  for (const [what, input, field] of wrong) {
    it(`refuses ${what}`, (t) => {
      const { bells } = setUp(t);
      assert.throws(() => bells.add(input as never), { name: "WakeBellError", code: "invalid", field });
      assert.deepEqual(bells.list(), []);
    });
  }

  it("refuses strange ids, and commands unless allowed", (t) => {
    const { bells } = setUp(t);
    for (const id of ["", "../x", "a b", "-x", "x".repeat(101)]) {
      assert.throws(() => bells.set(id, { in: "1m", call }), { code: "invalid", field: "id" });
    }
    assert.throws(() => bells.add({ in: "1m", call: { command: ["ls"] } }), { code: "forbidden" });
  });

  it("never shows a header value again", (t) => {
    const { bells } = setUp(t);
    const bell = bells.add({
      in: "1m",
      call: { url: "http://localhost/", headers: { authorization: "s3cret" } },
    });
    assert.deepEqual(bell.call, { url: "http://localhost/", headers: { authorization: "(hidden)" } });
    assert.ok(!JSON.stringify(bells.list()).includes("s3cret"));
  });
});

describe("the file", () => {
  it("brings everything back, and a call cut by a crash is made again", async (t) => {
    const file = join(tempFolder(t), "deep", "bells.db");
    const first = setUp(t, { file });
    const bell = first.bells.add({ in: "1m", call, payload: { a: 1 } });
    first.agent(() => new Promise(() => {}));
    first.move(MINUTE);
    assert.equal(first.bells.rings()[0]!.status, "delivering");
    await first.bells.close(0);

    const second = setUp(t, { file }, "2027-01-01T08:01:30Z");
    await second.jump(0);
    assert.equal(second.calls.length, 1);
    assert.deepEqual(second.calls[0]!.payload, { a: 1 });
    assert.equal(second.bells.rings({ bell: bell.id })[0]!.attempts, 2);
    if (process.platform !== "win32") assert.equal(statSync(file).mode & 0o777, 0o600);
  });

  it("keeps the answer of an agent that closes it during the call", async (t) => {
    const file = join(tempFolder(t), "bells.db");
    const first = setUp(t, { file });
    let closed: Promise<void> | undefined;
    first.agent(() => {
      closed = first.bells.close();
      return { done: true };
    });
    first.bells.add({ in: "1m", call });
    first.move(MINUTE);
    await new Promise(setImmediate);
    await closed;
    assert.equal(setUp(t, { file }).bells.rings()[0]!.status, "done");
  });

  it("belongs to one Wake Bell at a time", async (t) => {
    const file = join(tempFolder(t), "bells.db");
    const first = new WakeBell({ file });
    assert.throws(() => new WakeBell({ file }), { code: "in_use" });
    await first.close();
    await new WakeBell({ file }).close();
  });
});

describe("the real clock", () => {
  it("sleeps until the next ring, and never longer than checkEvery", (t) => {
    const time = Date.parse("2027-01-01T08:00:00Z");
    const waits: number[] = [];
    t.mock.method(globalThis, "setTimeout", (_: unknown, wait: number) => waits.push(wait));
    for (const checkEvery of [undefined, "10s"]) {
      const options = checkEvery === undefined ? {} : { checkEvery };
      const bells = new WakeBell({ file: ":memory:", now: () => time, ...options }).start();
      bells.add({ in: "2h", call });
      bells.add({ in: "5s", call });
      void bells.close();
    }
    assert.deepEqual(waits, [HOUR, MINUTE, 5 * SECOND, HOUR, 10 * SECOND, 5 * SECOND]);
    assert.throws(() => new WakeBell({ file: ":memory:", checkEvery: "2d" }), { field: "checkEvery" });
  });

  it("rings by itself after start", async (t) => {
    const agent = await httpAgent(t);
    const bells = new WakeBell({ file: ":memory:" }).start();
    t.after(() => bells.close(0));
    const began = Date.now();
    bells.add({ in: "1s", call: { url: agent.url } });
    while (agent.received.length === 0 && Date.now() - began < 5_000) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const took = Date.now() - began;
    assert.ok(took >= 1_000 && took < 2_000, `${took} ms`);
  });
});
