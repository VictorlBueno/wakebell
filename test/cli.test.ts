import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { httpAgent, tempFolder } from "./helpers.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

function setUp(t: TestContext) {
  const folder = tempFolder(t);
  const env: NodeJS.ProcessEnv = { ...process.env, WAKEBELL_HOME: join(folder, "home") };
  for (const name of ["WAKEBELL_URL", "WAKEBELL_TOKEN", "WAKEBELL_SECRET"]) delete env[name];

  function run(...args: string[]): Promise<{ code: number | null; out: string; err: string }> {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { env, cwd: folder });
      let out = "";
      let err = "";
      child.stdout.on("data", (text) => (out += text));
      child.stderr.on("data", (text) => (err += text));
      child.on("close", (code) => resolve({ code, out: out.trim(), err: err.trim() }));
    });
  }

  async function start(...args: string[]) {
    const child = spawn(process.execPath, [CLI, "start", "--port", "0", ...args], { env });
    t.after(() => stop(child, "SIGKILL"));
    let log = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (text) => (log += text));
    while (!log.includes("Bells and keys")) {
      if (child.exitCode !== null) throw new Error(log);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    env.WAKEBELL_URL = /http:\S+/.exec(log)![0];
    return { child, log: () => log };
  }
  return { folder, env, run, start };
}

async function stop(child: ChildProcess, signal: NodeJS.Signals): Promise<number | null> {
  if (child.exitCode !== null || child.signalCode !== null) return child.exitCode;
  const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
  child.kill(signal);
  return closed;
}

async function until(condition: () => unknown): Promise<void> {
  const began = Date.now();
  while (!condition()) {
    if (Date.now() - began > 8_000) throw new Error("waited too long");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("the command", () => {
  it("sets, shows, rings and removes bells", async (t) => {
    const { folder, env, run, start } = setUp(t);
    const { child, log } = await start("--allow-commands");
    const file = join(folder, "rang.json");
    const write = `require("fs").writeFileSync("rang.json", require("fs").readFileSync(0))`;
    const options = ["--id", "stretch", "--every", "1h", "--payload", '{"a":1}', "--until-done", "10m:3"];
    const added = await run("add", "Stretch", ...options, "--json", "--", process.execPath, "-e", write);
    assert.equal(added.err, "");
    const bell = JSON.parse(added.out);
    assert.deepEqual(
      [bell.id, bell.name, bell.until_done],
      ["stretch", "Stretch", { every: "10m", times: 3 }],
    );

    assert.match((await run("list")).out, /stretch +Stretch +active +every 1h/);
    assert.equal((await run("ring", "stretch")).code, 0);
    await until(() => log().includes("waiting"));
    const message = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(message.payload, { a: 1 });

    assert.match((await run("done", message.ring)).out, /done/);
    assert.match((await run("rings", "stretch")).out, /done/);
    assert.match((await run("snooze", message.ring, "5m")).out, /pending/);
    assert.match((await run("pause", "stretch")).out, /paused/);
    assert.match((await run("resume", "stretch")).out, /active/);
    assert.equal((await run("remove", "stretch")).out, "Removed stretch.");
    assert.equal((await run("list")).out, "No bells yet.");

    assert.ok(!log().includes("Experimental"), log());
    assert.ok(!log().includes((await run("token")).out));
    if (process.platform !== "win32") {
      for (const name of ["token", "secret", "wakebell.db"]) {
        assert.equal(statSync(join(env.WAKEBELL_HOME!, name)).mode & 0o777, 0o600, name);
      }
      assert.equal(await stop(child, "SIGTERM"), 0);
    }
  });

  it("explains mistakes", async (t) => {
    const { run } = setUp(t);
    const url = ["--url", "http://127.0.0.1:9"];
    const cases: [string[], number, RegExp][] = [
      [["dance"], 2, /no command "dance"/],
      [["add", "--in", "1m"], 2, /say who to call/],
      [["add", "--in", "1m", "--payload", "hello", ...url], 2, /--payload must be JSON/],
      [["add", "--soon", ...url], 2, /--soon/],
      [["done"], 2, /say which ring/],
      [["token"], 1, /there is no key yet/],
      [["list"], 1, /is "wakebell start" running\?|is not answering/],
    ];
    const results = await Promise.all(cases.map(([args]) => run(...args)));
    for (const [i, [args, code, message]] of cases.entries()) {
      assert.equal(results[i]!.code, code, args.join(" "));
      assert.match(results[i]!.err, message);
    }
    assert.match((await run("--help")).out, /wakebell add/);
    assert.match((await run("--version")).out, /^\d+\.\d+\.\d+$/);
  });

  it("loses nothing when it is killed", async (t) => {
    const { run, start } = setUp(t);
    let answer = false;
    const agent = await httpAgent(t, (_, response) => {
      if (answer) response.writeHead(204).end();
    });
    const first = await start();
    await run("add", "--in", "1s", "--url", agent.url, "--payload", '"keep me"');
    await until(() => agent.received.length === 1);
    await stop(first.child, "SIGKILL");
    answer = true;

    const second = await start();
    await until(() => second.log().includes("  done"));
    assert.equal(agent.received.length, 2);
    const [before, after] = agent.received.map((r) => JSON.parse(r.body));
    assert.equal(after.ring, before.ring);
    assert.equal(after.payload, "keep me");
  });

  it("does not start twice on the same bells", async (t) => {
    const { env, start } = setUp(t);
    await start();
    await assert.rejects(start(), /in use by another Wake Bell/);
    assert.ok(existsSync(env.WAKEBELL_HOME!));
  });
});
