import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingHttpHeaders, type RequestListener, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { RingHandler, RingMessage } from "../src/types.ts";
import { WakeBell, type WakeBellOptions } from "../src/wakebell.ts";

export const SECOND = 1_000;
export const MINUTE = 60 * SECOND;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export function tempFolder(t: TestContext): string {
  const folder = mkdtempSync(join(tmpdir(), "wakebell-"));
  t.after(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }));
  return folder;
}

/** A Wake Bell whose clock only moves when told, and an agent that writes down its calls. */
export function setUp(
  t: TestContext,
  options: Partial<WakeBellOptions> = {},
  start = "2027-01-01T08:00:00Z",
) {
  let time = Date.parse(start);
  const calls: (RingMessage & { called_at: string })[] = [];
  let agent: RingHandler = () => undefined;
  const bells = new WakeBell({
    file: ":memory:",
    now: () => time,
    handlers: {
      agent: (message, context) => {
        calls.push({ ...message, called_at: new Date(time).toISOString() });
        return agent(message, context);
      },
    },
    ...options,
  });
  t.after(() => bells.close(0));
  /** Lets time pass at once, as when a computer sleeps, and does not wait for the calls. */
  function move(ms: number): void {
    time += ms;
    bells.tick();
  }
  async function jump(ms: number): Promise<void> {
    move(ms);
    await bells.settled();
  }
  /** Lets time pass step by step. */
  async function pass(ms: number, step = SECOND): Promise<void> {
    for (const end = time + ms; time < end; ) await jump(Math.min(step, end - time));
  }
  /** What the agent does when called from now on. */
  function setAgent(behavior: RingHandler): void {
    agent = behavior;
  }
  return { bells, calls, now: () => time, move, jump, pass, agent: setAgent };
}

export interface Received {
  headers: IncomingHttpHeaders;
  body: string;
}

/** A local agent with an address. */
export async function httpAgent(
  t: TestContext,
  answer: RequestListener = (_, res) => res.writeHead(204).end(),
) {
  const received: Received[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request.setEncoding("utf8")) body += chunk;
    received.push({ headers: request.headers, body });
    answer(request, response);
  });
  return { url: `${await listen(t, server)}/ring`, received };
}

export async function listen(t: TestContext, server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}
