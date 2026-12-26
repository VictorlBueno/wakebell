import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";
import { WakeBellClient } from "../src/client.ts";
import { createApi, ROUTES } from "../src/server.ts";
import { newSecret, verify } from "../src/signature.ts";
import { WakeBell, type WakeBellOptions } from "../src/wakebell.ts";
import { atEnd, httpAgent, listen, tempFolder } from "./helpers.ts";

const token = "wb_test";
const openapi = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8"));
const later = { in: "1h", call: { url: "http://127.0.0.1:9/ring" } };

async function serve(t: TestContext, options: Partial<WakeBellOptions> = {}) {
  const bells = new WakeBell({ file: ":memory:", ...options }).start();
  atEnd(t, () => bells.close(0));
  const url = await listen(t, createApi(bells, { token }));
  const send = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
    fetch(url + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
      ...(body !== undefined && { body: typeof body === "string" ? body : JSON.stringify(body) }),
    });
  return { bells, url, send, client: new WakeBellClient({ url, token }) };
}

async function until(condition: () => unknown): Promise<void> {
  const began = Date.now();
  while (!condition()) {
    if (Date.now() - began > 5_000) throw new Error("waited too long");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** Checks a value against the few JSON Schema words openapi.json uses for answers. */
function fits(value: unknown, schema: Record<string, unknown>, path = "$"): void {
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.split("/").at(-1)!;
    fits(value, openapi.components.schemas[name], path);
    return;
  }
  if (Array.isArray(schema.enum)) assert.ok(schema.enum.includes(value), `${path}: ${value}`);
  if (schema.type !== undefined) {
    const type = value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
    const allowed = [schema.type].flat().map((name) => (name === "integer" ? "number" : name));
    assert.ok(allowed.includes(type), `${path} is ${type}, not ${allowed}`);
  }
  const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
  if (properties && typeof value === "object" && value !== null) {
    for (const name of (schema.required as string[]) ?? [])
      assert.ok(name in value, `${path}.${name} is missing`);
    for (const [name, inner] of Object.entries(value)) {
      assert.ok(properties[name], `${path}.${name} is not in openapi.json`);
      fits(inner, properties[name], `${path}.${name}`);
    }
  }
  if (Array.isArray(value) && schema.items) {
    for (const [i, item] of value.entries()) fits(item, schema.items as never, `${path}[${i}]`);
  }
}

describe("the API", () => {
  it("is what openapi.json says", () => {
    const written = Object.entries(openapi.paths as Record<string, object>)
      .flatMap(([path, methods]) =>
        Object.keys(methods)
          .filter((m) => m !== "parameters")
          .map((m) => `${m.toUpperCase()} ${path}`),
      )
      .filter((route) => route.includes("/v1/"));
    assert.deepEqual(written.sort(), ROUTES.map((r) => `${r.method} ${r.path}`).sort());
  });

  it("answers what openapi.json says, on every route", async (t) => {
    const { send } = await serve(t);
    const schemaOf = (method: string, path: string, status: number) =>
      openapi.paths[path][method.toLowerCase()].responses[status]?.content?.["application/json"].schema;
    const visit = async (method: string, path: string, status: number, body?: unknown, id = "") => {
      const response = await send(method, path.replace("{id}", id), body);
      assert.equal(response.status, status, `${method} ${path}`);
      if (status === 204) return { id };
      const answer = (await response.json()) as { id: string };
      fits(answer, schemaOf(method, path, status));
      return answer;
    };
    const full = {
      name: "All of it",
      tags: ["work"],
      cron: "0 9 * * *",
      timezone: "Europe/Lisbon",
      until: "2099-01-01T00:00:00Z",
      only: { weekdays: ["mon"], between: ["08:00", "10:00"] },
      call: { url: "http://127.0.0.1:9/ring", headers: { "x-a": "b" } },
      payload: { a: 1 },
      missed: "skip",
      retries: 3,
      timeout: "5s",
      until_done: { every: "5m", times: 3 },
    };
    const { id } = await visit("POST", "/v1/bells", 201, full);
    await visit("PUT", "/v1/bells/{id}", 201, { ...later, every: "1h", in: undefined }, "mine");
    await visit("PUT", "/v1/bells/{id}", 200, { ...later, every: "1h", in: undefined }, "mine");
    await visit("GET", "/v1/bells", 200);
    await visit("GET", "/v1/bells/{id}", 200, undefined, id);
    await visit("PATCH", "/v1/bells/{id}", 200, { name: null, retries: 4 }, id);
    await visit("POST", "/v1/bells/{id}/skip", 200, undefined, "mine");
    const soon = new Date(Date.now() + 2 * 3_600_000).toISOString();
    await visit("POST", "/v1/bells/{id}/move", 200, { to: soon }, "mine");
    await visit("GET", "/v1/bells/{id}", 200, undefined, "mine");
    await visit("GET", "/v1/agenda", 200);
    await visit("POST", "/v1/bells/{id}/pause", 200, undefined, id);
    await visit("POST", "/v1/bells/{id}/resume", 200, undefined, id);
    const ring = await visit("POST", "/v1/bells/{id}/ring", 202, undefined, id);
    await visit("GET", "/v1/rings", 200);
    await visit("GET", "/v1/rings/{id}", 200, undefined, ring.id);
    await visit("POST", "/v1/rings/{id}/snooze", 200, { for: "10m" }, ring.id);
    await visit("POST", "/v1/rings/{id}/done", 200, undefined, ring.id);
    await visit("DELETE", "/v1/bells/{id}", 204, undefined, id);
  });

  it("asks for the key everywhere but in /health and /openapi.json", async (t) => {
    const { url } = await serve(t);
    for (const { method, path } of ROUTES) {
      for (const headers of [{}, { authorization: "Bearer wrong" }, { authorization: token }]) {
        const response = await fetch(url + path, { method, headers: headers as Record<string, string> });
        assert.equal(response.status, 401, `${method} ${path}`);
      }
    }
    assert.equal((await fetch(`${url}/health`)).status, 200);
    assert.deepEqual(await (await fetch(`${url}/openapi.json`)).json(), openapi);
  });

  it("refuses a web page that took over a local address", async (t) => {
    const { url } = await serve(t);
    const { port } = new URL(url);
    const status = await new Promise((resolve, reject) => {
      const headers = { host: `evil.example:${port}` };
      request({ host: "127.0.0.1", port, path: "/health", headers }, (r) => resolve(r.resume().statusCode))
        .on("error", reject)
        .end();
    });
    assert.equal(status, 403);
  });

  it("says what is wrong", async (t) => {
    const { send } = await serve(t);
    const cases: [Response, number, string, string | undefined][] = [
      [await send("POST", "/v1/bells", { in: "soon", call: later.call }), 400, "invalid", "in"],
      [await send("POST", "/v1/bells", "{oops"), 400, "invalid", "body"],
      [await send("POST", "/v1/bells", "[]"), 400, "invalid", "body"],
      [await send("POST", "/v1/bells", later, { "content-type": "text/plain" }), 400, "invalid", "body"],
      [
        await send("POST", "/v1/bells", { ...later, payload: "x".repeat(300_000) }),
        413,
        "too_large",
        undefined,
      ],
      [await send("POST", "/v1/bells", { in: "1h", call: { handler: "x" } }), 400, "invalid", "call.handler"],
      [
        await send("POST", "/v1/bells", { in: "1h", call: { command: ["ls"] } }),
        403,
        "forbidden",
        "call.command",
      ],
      [await send("PUT", "/v1/bells/a%2Fb", later), 400, "invalid", "id"],
      [await send("GET", "/v1/bells/nope"), 404, "not_found", undefined],
      [await send("GET", "/v1/bells?status=nope"), 400, "invalid", "status"],
      [await send("GET", "/v1/bells?tags=work"), 400, "invalid", "tags"],
      [await send("GET", "/v1/bells/nope?x=1"), 400, "invalid", "x"],
      [await send("GET", "/v1/rings?limit=0"), 400, "invalid", "limit"],
      [await send("GET", "/v1/agenda?limit=1000"), 400, "invalid", "limit"],
      [await send("GET", "/v1/agenda?from=today"), 400, "invalid", "from"],
      [await send("PATCH", "/v1/bells/nope", { name: "x" }), 404, "not_found", undefined],
      [await send("POST", "/v1/bells/nope/skip", { unti: "2027-01-01" }), 400, "invalid", "unti"],
      [await send("POST", "/v1/bells/nope/move", { at: "2027-01-01" }), 400, "invalid", "at"],
      [await send("POST", "/v1/rings/nope/snooze", { wait: "1m" }), 400, "invalid", "wait"],
      [await send("POST", "/v1/rings/nope/done"), 404, "not_found", undefined],
      [await send("PATCH", "/v1/bells"), 404, "not_found", undefined],
      [await send("GET", "/"), 404, "not_found", undefined],
    ];
    for (const [response, status, code, field] of cases) {
      const { error } = (await response.json()) as { error: { code: string; field?: string } };
      assert.deepEqual([response.status, error.code, error.field], [status, code, field]);
      fits({ error }, { $ref: "Error" });
    }
  });
});

describe("the client", () => {
  it("does all the API does", async (t) => {
    const { client } = await serve(t);
    const { id } = await client.add(later);
    await client.set("mine", later);
    assert.equal((await client.list()).length, 2);
    assert.equal((await client.get(id)).id, id);
    assert.equal((await client.pause(id)).status, "paused");
    assert.deepEqual(
      (await client.list({ status: "paused" })).map((b) => b.id),
      [id],
    );
    assert.equal((await client.resume(id)).status, "active");
    assert.equal((await client.change(id, { name: "Tea & cake", tags: ["home"] })).name, "Tea & cake");
    assert.equal((await client.list({ name: "a & c", tag: "home" })).length, 1);
    const { next_ring_at } = await client.change(id, { every: "2h" });
    const agenda = await client.agenda({ limit: 1, to: new Date(Date.now() + 86_400_000).toISOString() });
    assert.deepEqual([agenda.calls.length, agenda.more], [1, true]);
    const moved = await client.move(id, new Date(Date.now() + 60_000).toISOString());
    assert.equal(moved.moved_from, next_ring_at);
    assert.ok((await client.skip(id)).next_ring_at! > next_ring_at!);
    assert.ok((await client.skip(id, "2099-01-01")).next_ring_at! > "2098-12-30");
    const ring = await client.ring(id);
    assert.equal((await client.rings({ bell: id, limit: 5 }))[0]!.id, ring.id);
    assert.equal((await client.snooze(ring.id, "10m")).status, "pending");
    assert.equal((await client.done(ring.id)).status, "done");
    assert.equal((await client.getRing(ring.id)).status, "done");
    assert.equal(await client.remove(id), undefined);
    await assert.rejects(client.get(id), { name: "WakeBellError", code: "not_found" });
    await assert.rejects(client.snooze(ring.id, "x"), { code: "not_found" });
    await assert.rejects(client.add({ ...later, retries: -1 }), { code: "invalid", field: "retries" });
  });

  it("says when Wake Bell is off", async () => {
    await assert.rejects(new WakeBellClient({ url: "http://127.0.0.1:9", token }).list(), {
      code: "unreachable",
    });
  });
});

describe("calls to an address", () => {
  it("are signed, carry the headers, and keep the id only for the same delivery", async (t) => {
    const secret = newSecret();
    let answers = [503, 204, 204];
    const agent = await httpAgent(t, (_, response) => response.writeHead(answers.shift() ?? 204).end());
    let time = Date.now();
    const bells = new WakeBell({ file: ":memory:", secret, now: () => time });
    atEnd(t, () => bells.close(0));
    const pass = async (ms: number) => {
      time += ms;
      bells.tick();
      await bells.settled();
    };
    bells.add({
      in: "1m",
      call: { url: agent.url, headers: { authorization: "Bearer mine" } },
      payload: "olá",
      until_done: { every: "1m", times: 1 },
    });
    await pass(60_000);
    await pass(5_000);
    await pass(60_000);
    answers = [];

    assert.equal(agent.received.length, 3);
    for (const { headers, body } of agent.received) {
      assert.equal(headers.authorization, "Bearer mine");
      assert.equal(headers["content-type"], "application/json");
      assert.equal(JSON.parse(body).payload, "olá");
      assert.ok(verify(secret, headers, body, time));
      assert.ok(verify(secret, new Headers(headers as Record<string, string>), body, time));
      assert.ok(!verify(secret, headers, `${body} `, time));
      assert.ok(!verify(newSecret(), headers, body, time));
      assert.ok(!verify(secret, headers, body, time + 10 * 60_000));
      assert.ok(!verify(secret, {}, body, time));
    }
    const ids = agent.received.map((r) => r.headers["webhook-id"]);
    assert.equal(ids[0], ids[1]);
    assert.notEqual(ids[1], ids[2]);
  });

  it("matches the example of Standard Webhooks", () => {
    const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
    const headers = {
      "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek",
      "webhook-timestamp": "1614265330",
      "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=",
    };
    assert.ok(verify(secret, headers, '{"test": 2432232314}', 1_614_265_330_000));
  });

  it("take an answer, and never follow a redirect", async (t) => {
    const { bells, client } = await serve(t);
    const finishing = await httpAgent(t, (_, response) => {
      response.setHeader("content-type", "application/json");
      response.end('{"done": true}');
    });
    const moved = await httpAgent(t, (_, response) =>
      response.writeHead(302, { location: finishing.url }).end(),
    );
    const until_done = { every: "10m", times: 5 };
    const a = await client.add({ in: "1h", call: { url: finishing.url }, until_done });
    const b = await client.add({ in: "1h", call: { url: moved.url } });
    await client.ring(a.id);
    await client.ring(b.id);
    await until(() => bells.rings({ bell: a.id })[0]!.status === "done");
    await until(() => bells.rings({ bell: b.id })[0]!.last_error);
    assert.match(bells.rings({ bell: b.id })[0]!.last_error!, /302; redirects are not followed/);
    assert.equal(finishing.received.length, 1);
  });

  it("say why an agent could not be reached", async (t) => {
    const { bells } = await serve(t);
    const { id } = bells.add(later);
    bells.ring(id);
    await until(() => bells.rings()[0]!.last_error);
    assert.match(bells.rings()[0]!.last_error!, /cannot reach the agent/);
  });
});

describe("calls to a command", () => {
  const node = (code: string) => ({ command: [process.execPath, "-e", code] });

  it("give it the ring on standard input, and tell how it ended", async (t) => {
    const { bells } = await serve(t, { allowCommands: true });
    const read = `
      const message = JSON.parse(require("fs").readFileSync(0, "utf8"));
      const ok = message.payload.a === "$HOME; 'x'" && process.env.WAKEBELL_RING_ID === message.ring;
      if (!ok) process.exit(1);`;
    const good = bells.add({ in: "1h", call: node(read), payload: { a: "$HOME; 'x'" } });
    const bad = bells.add({ in: "1h", call: node('console.error("no key"); process.exit(3)') });
    const missing = bells.add({ in: "1h", call: { command: ["wakebell-no-such-program"] } });
    const deaf = bells.add({ in: "1h", call: node(""), payload: "x".repeat(60_000) });
    for (const { id } of [good, bad, missing, deaf]) bells.ring(id);
    const last = (bell: { id: string }) => bells.rings({ bell: bell.id })[0]!;
    await until(() =>
      [good, bad, missing, deaf].every((b) => last(b).last_error || last(b).status === "done"),
    );
    assert.equal(last(good).status, "done");
    assert.equal(last(deaf).status, "done");
    assert.match(last(bad).last_error!, /ended with code 3: no key/);
    assert.match(last(missing).last_error!, /cannot run wakebell-no-such-program/);
  });

  it("reach a .cmd file through cmd", { skip: process.platform !== "win32" }, async (t) => {
    const { bells } = await serve(t, { allowCommands: true });
    const cwd = tempFolder(t);
    writeFileSync(join(cwd, "agent.cmd"), "@exit /b 7\r\n");
    const { id } = bells.add({ in: "1h", call: { command: ["cmd", "/c", "agent.cmd"], cwd } });
    bells.ring(id);
    await until(() => bells.rings()[0]!.last_error);
    assert.match(bells.rings()[0]!.last_error!, /ended with code 7/);
  });

  it("stop it when it takes too long", async (t) => {
    const { bells } = await serve(t, { allowCommands: true });
    const { id } = bells.add({
      in: "1h",
      timeout: "1s",
      retries: 0,
      call: node("setInterval(() => {}, 1000)"),
    });
    bells.ring(id);
    await until(() => bells.rings()[0]!.status === "failed");
    assert.equal(bells.rings()[0]!.last_error, "no answer in 1s");
  });
});
