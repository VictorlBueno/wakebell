#!/usr/bin/env node
import { createServer } from "node:http";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { WakeBellClient } from "./client.ts";
import { WakeBellError } from "./errors.ts";
import { DEFAULT_PORT, home, readOrMakeSecret, readOrMakeToken, readSecret, readToken } from "./home.ts";
import { verify } from "./signature.ts";
import type {
  Agenda,
  Bell,
  BellChanges,
  BellInput,
  BellStatus,
  Json,
  Ring,
  RingStatus,
  Weekday,
} from "./types.ts";
import { VERSION } from "./version.ts";

const HELP = `Wake Bell ${VERSION}. Scheduler for Agents.

  wakebell start [--port ${DEFAULT_PORT}] [--host 127.0.0.1] [--allow-commands]
                 [--check-every 1m]  The longest time without looking at the clock
  wakebell listen [port]             Print the calls it gets, to try things out

  wakebell add [name] <when> <who>   Set a bell
    when   --in 10m | --at 2027-01-31T09:00 | --every 2h | --cron "0 9 * * 1-5"
    who    --url http://127.0.0.1:3000/ring | -- command and its arguments
    also   --id my-bell              Your own id; setting it again replaces the bell
           --payload '{"any":"json"}'
           --tag health              To find it later; can be repeated
           --timezone Europe/Lisbon
           --until 2027-12-31T23:59
           --weekdays mon,tue,wed
           --between 08:00-22:00
           --until-done 10m:5        Call again every 10m, 5 times, until "wakebell done"
           --missed skip             Do not ring late
           --retries 10  --timeout 30s  --header "Name: value"

  wakebell list [--status active] [--name part] [--tag health]
                                     The bells, the next to ring first
  wakebell agenda [--from 2027-01-31] [--to 2027-02-01]
                                     What is to come: the next day by default
  wakebell show <bell or ring>
  wakebell change <bell> [--name]    Change only what you write, with the options of add
  wakebell skip <bell> [--until 2027-02-01]
                                     Leave out the next ring, or all before a day
  wakebell move <bell> <time>        Give only the next ring another time
  wakebell pause | resume | remove <bell>
  wakebell ring <bell>               Ring it now
  wakebell rings [bell] [--status failed] [--limit 20]
  wakebell done <ring>
  wakebell snooze <ring> <10m>

  wakebell token                     The key agents send to Wake Bell
  wakebell secret                    The key that signs what Wake Bell sends

  Add --json to any command to get JSON.
  WAKEBELL_HOME, WAKEBELL_URL, WAKEBELL_TOKEN and WAKEBELL_SECRET change the defaults.
`;

/** A mistake in the command itself. */
class UsageError extends Error {}

const OPTIONS = {
  port: { type: "string" },
  host: { type: "string" },
  "allow-commands": { type: "boolean" },
  "check-every": { type: "string" },
  in: { type: "string" },
  at: { type: "string" },
  every: { type: "string" },
  cron: { type: "string" },
  url: { type: "string" },
  id: { type: "string" },
  name: { type: "string" },
  tag: { type: "string", multiple: true },
  from: { type: "string" },
  to: { type: "string" },
  payload: { type: "string" },
  timezone: { type: "string" },
  until: { type: "string" },
  weekdays: { type: "string" },
  between: { type: "string" },
  "until-done": { type: "string" },
  missed: { type: "string" },
  retries: { type: "string" },
  timeout: { type: "string" },
  header: { type: "string", multiple: true },
  status: { type: "string" },
  limit: { type: "string" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
} as const;

function parse(argv: string[]) {
  const split = argv.indexOf("--");
  const own = split < 0 ? argv : argv.slice(0, split);
  try {
    const { values, positionals } = parseArgs({ args: own, options: OPTIONS, allowPositionals: true });
    return { values, positionals, command: split < 0 ? undefined : argv.slice(split + 1) };
  } catch (error) {
    throw new UsageError((error as Error).message);
  }
}

type Values = ReturnType<typeof parse>["values"];

function number(value: string, option: string): number {
  if (!/^\d+$/.test(value)) throw new UsageError(`--${option} must be a whole number`);
  return Number(value);
}

function json(value: string): Json {
  try {
    return JSON.parse(value);
  } catch {
    throw new UsageError("--payload must be JSON; a text needs its quotes, as in --payload '\"hello\"'");
  }
}

function bellFrom(name: string | undefined, values: Values, command: string[] | undefined): BellInput {
  if (values.url === undefined && !command?.length) {
    throw new UsageError("say who to call: --url http://..., or a command after --");
  }
  return fieldsFrom(name, values, command) as BellInput;
}

function fieldsFrom(name: string | undefined, values: Values, command: string[] | undefined): BellChanges {
  if (values.url !== undefined && command) throw new UsageError("use --url or a command after --, not both");
  if (values.header && values.url === undefined) throw new UsageError("--header goes with --url");
  const headers = (values.header ?? []).map((line) => {
    const colon = line.indexOf(":");
    if (colon < 1) throw new UsageError('--header must be like "Name: value"');
    return [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
  });
  const only = {
    ...(values.weekdays !== undefined && { weekdays: values.weekdays.split(",") as Weekday[] }),
    ...(values.between !== undefined && { between: values.between.split("-") as [string, string] }),
  };
  const [again, times] = (values["until-done"] ?? "").split(":");
  if (values["until-done"] !== undefined && !times) throw new UsageError("--until-done must be like 10m:5");
  const { at, every, cron, timezone, until, timeout } = values;
  return JSON.parse(
    JSON.stringify({
      name,
      tags: values.tag,
      at,
      in: values.in,
      every,
      cron,
      timezone,
      until,
      timeout,
      only: Object.keys(only).length > 0 ? only : undefined,
      call: command
        ? { command, cwd: process.cwd() }
        : values.url === undefined
          ? undefined
          : { url: values.url, headers: headers.length > 0 ? Object.fromEntries(headers) : undefined },
      payload: values.payload === undefined ? undefined : json(values.payload),
      missed: values.missed,
      retries: values.retries === undefined ? undefined : number(values.retries, "retries"),
      until_done: times ? { every: again, times: number(times, "until-done") } : undefined,
    }),
  );
}

const local = (time: string | null) =>
  time === null ? "-" : new Date(time).toLocaleString("sv-SE", { dateStyle: "short", timeStyle: "medium" });

function table(rows: string[][]): string {
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => row[i]!.length)));
  return rows
    .map((row) =>
      row
        .map((cell, i) => cell.padEnd(widths[i]!))
        .join("  ")
        .trimEnd(),
    )
    .join("\n");
}

const when = (bell: Bell) => bell.cron ?? (bell.every ? `every ${bell.every}` : "once");

function showBells(bells: Bell[]): string {
  if (bells.length === 0) return "No bells yet.";
  return table([
    ["ID", "NAME", "STATUS", "WHEN", "NEXT RING"],
    ...bells.map((b) => [b.id, b.name ?? "-", b.status, when(b), local(b.next_ring_at)]),
  ]);
}

function showAgenda({ from, to, calls, more }: Agenda): string {
  if (calls.length === 0) return `Nothing from ${local(from)} to ${local(to)}.`;
  const rows = calls.map((c) => [local(c.at), c.bell, c.name ?? "-", c.ring ? "again" : ""]);
  return (
    table([["TIME", "BELL", "NAME", ""], ...rows]) + (more ? "\nThere is more; use --limit or --to." : "")
  );
}

function showRings(rings: Ring[]): string {
  if (rings.length === 0) return "No rings yet.";
  return table([
    ["ID", "BELL", "STATUS", "DUE", "TRIES", "LAST ERROR"],
    ...rings.map((r) => [
      r.id,
      r.bell,
      r.status,
      local(r.due_at),
      String(r.attempts),
      (r.last_error ?? "-").replace(/\s+/g, " ").slice(0, 80),
    ]),
  ]);
}

async function start(values: Values): Promise<void> {
  // Node 22 calls its own SQLite experimental on every start; nothing here for the reader to do.
  const warn = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
    if (!String(warning).includes("SQLite")) (warn as (...all: unknown[]) => void)(warning, ...rest);
  }) as typeof process.emitWarning;
  const [{ WakeBell }, { createApi }] = await Promise.all([import("./wakebell.ts"), import("./server.ts")]);

  const host = values.host ?? "127.0.0.1";
  const port = values.port === undefined ? DEFAULT_PORT : number(values.port, "port");
  const bells = new WakeBell({
    file: join(home(), "wakebell.db"),
    secret: readOrMakeSecret(),
    allowCommands: values["allow-commands"] ?? false,
    ...(values["check-every"] !== undefined && { checkEvery: values["check-every"] }),
    onRing: (ring) => {
      const error = ring.last_error && ring.status !== "delivering" ? ` (${ring.last_error})` : "";
      console.log(`${local(new Date().toISOString())}  ${ring.bell}  ${ring.id}  ${ring.status}${error}`);
    },
  });
  const server = createApi(bells, { token: readOrMakeToken() });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject).listen(port, host, resolve);
    });
  } catch (error) {
    await bells.close();
    const { code } = error as NodeJS.ErrnoException;
    throw code === "EADDRINUSE"
      ? new WakeBellError("in_use", `port ${port} is taken; use --port, and WAKEBELL_URL for the agents`)
      : error;
  }
  bells.start();

  const address = server.address() as { port: number };
  console.log(`Wake Bell ${VERSION} is on http://${host.includes(":") ? `[${host}]` : host}:${address.port}`);
  console.log(`Bells and keys: ${home()}`);
  if (values["allow-commands"]) console.log("Commands are on: whoever has the key can run programs as you.");
  if (!["127.0.0.1", "localhost", "::1"].includes(host)) {
    console.log("Other computers may reach it, and the key travels in clear text: put HTTPS in front of it.");
  }

  const stop = async () => {
    process.once("SIGINT", () => process.exit(130));
    server.close();
    server.closeIdleConnections();
    await bells.close();
    process.exit(0);
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

function listen(port: number): void {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    const secret = readSecret();
    const signed = secret !== undefined && verify(secret, request.headers, body);
    console.log(
      `${local(new Date().toISOString())}  ${signed ? "signature ok" : "NOT SIGNED BY WAKE BELL"}  ${body}`,
    );
    response.writeHead(204).end();
  });
  server.on("error", (error) => fail(error));
  server.listen(port, "127.0.0.1", () => {
    console.log(`Waiting for rings on http://127.0.0.1:${(server.address() as { port: number }).port}`);
  });
}

function need(value: string | undefined, what: string): string {
  if (!value) throw new UsageError(`say which ${what}`);
  return value;
}

async function run(argv: string[]): Promise<void> {
  const { values, positionals, command } = parse(argv);
  const [action, first, second] = positionals;
  if (values.version) return console.log(VERSION);
  if (values.help || action === undefined || action === "help") return console.log(HELP);
  if (action === "start") return start(values);
  if (action === "listen") return listen(first === undefined ? 3000 : number(first, "port"));

  const print = (value: unknown, text: string) =>
    console.log(values.json ? JSON.stringify(value, null, 2) : text);
  if (action === "token" || action === "secret") {
    const key = action === "token" ? readToken() : readSecret();
    if (!key) throw new WakeBellError("not_found", 'there is no key yet; "wakebell start" makes it');
    return print({ [action]: key }, key);
  }

  const client = new WakeBellClient();
  const printBell = (bell: Bell) => print(bell, showBells([bell]));
  const printRing = (ring: Ring) => print(ring, showRings([ring]));
  switch (action) {
    case "add": {
      const input = bellFrom(first ?? values.name, values, command);
      return printBell(
        values.id === undefined ? await client.add(input) : await client.set(values.id, input),
      );
    }
    case "list": {
      const bells = await client.list({
        status: values.status as BellStatus | undefined,
        name: values.name,
        tag: values.tag?.[0],
      });
      return print(bells, showBells(bells));
    }
    case "agenda": {
      const { from, to, timezone } = values;
      const limit = values.limit === undefined ? undefined : number(values.limit, "limit");
      const agenda = await client.agenda({ from, to, timezone, limit });
      return print(agenda, showAgenda(agenda));
    }
    case "change": {
      const changes = fieldsFrom(values.name, values, command);
      if (Object.keys(changes).length === 0) throw new UsageError("say what to change, such as --every 2h");
      return printBell(await client.change(need(first, "bell"), changes));
    }
    case "skip":
      return printBell(await client.skip(need(first, "bell"), values.until));
    case "move":
      return printBell(
        await client.move(need(first, "bell"), need(second, "time, such as 2027-01-31T09:00")),
      );
    case "show": {
      const id = need(first, "bell or ring");
      const found = await (/^ring_[0-9a-f]{16}$/.test(id) ? client.getRing(id) : client.get(id));
      return console.log(JSON.stringify(found, null, 2));
    }
    case "remove":
      await client.remove(need(first, "bell"));
      return print({ removed: first }, `Removed ${first}.`);
    case "pause":
      return printBell(await client.pause(need(first, "bell")));
    case "resume":
      return printBell(await client.resume(need(first, "bell")));
    case "ring":
      return printRing(await client.ring(need(first, "bell")));
    case "rings": {
      const limit = values.limit === undefined ? 20 : number(values.limit, "limit");
      const rings = await client.rings({
        bell: first,
        status: values.status as RingStatus | undefined,
        limit,
      });
      return print(rings, showRings(rings));
    }
    case "done":
      return printRing(await client.done(need(first, "ring")));
    case "snooze":
      return printRing(await client.snooze(need(first, "ring"), need(second, "time, such as 10m")));
    default:
      throw new UsageError(`there is no command "${action}"`);
  }
}

function fail(error: unknown): void {
  const usage = error instanceof UsageError;
  const expected = usage || error instanceof WakeBellError || (error as NodeJS.ErrnoException)?.code;
  console.error(expected ? `wakebell: ${(error as Error).message}` : error);
  if (usage) console.error('Try "wakebell --help".');
  process.exitCode = usage ? 2 : 1;
}

run(process.argv.slice(2)).catch(fail);
