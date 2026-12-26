import { createHash, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { type ErrorCode, invalid, WakeBellError } from "./errors.ts";
import type { AgendaInput, BellInput, BellStatus, RingStatus } from "./types.ts";
import { object } from "./validate.ts";
import { VERSION } from "./version.ts";
import type { WakeBell } from "./wakebell.ts";

export interface ServerOptions {
  /** The key every request to `/v1` must carry. */
  token: string;
}

const LARGEST_BODY = 256 * 1024;
const BELL_STATUSES: BellStatus[] = ["active", "paused", "finished"];
const RING_STATUSES: RingStatus[] = [
  "pending",
  "delivering",
  "waiting",
  "done",
  "failed",
  "unanswered",
  "superseded",
  "skipped",
  "cancelled",
];
const HTTP_STATUS: Record<ErrorCode, number> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_large: 413,
  in_use: 409,
  unreachable: 502,
};

interface Request {
  id: string;
  query: Record<string, string | undefined>;
  /** The JSON body, `{}` when there is none. */
  body: () => Promise<Record<string, unknown>>;
}

interface Answer {
  status: number;
  body?: unknown;
}

interface Route {
  method: string;
  /** As in openapi.json. */
  path: string;
  /** What may come after the "?". */
  query?: string[];
  run: (bells: WakeBell, request: Request) => Answer | Promise<Answer>;
}

const ok = (body: unknown): Answer => ({ status: 200, body });

export const ROUTES: Route[] = [
  {
    method: "GET",
    path: "/v1/bells",
    query: ["status", "name", "tag"],
    run: (bells, { query: { status, name, tag } }) =>
      ok({ bells: bells.list({ status: oneOf(status, "status", BELL_STATUSES), name, tag }) }),
  },
  {
    method: "POST",
    path: "/v1/bells",
    run: async (bells, { body }) => ({ status: 201, body: bells.add(remote(await body())) }),
  },
  { method: "GET", path: "/v1/bells/{id}", run: (bells, { id }) => ok(bells.get(id)) },
  {
    method: "PUT",
    path: "/v1/bells/{id}",
    run: async (bells, { id, body }) => {
      const { bell, created } = bells.set(id, remote(await body()));
      return { status: created ? 201 : 200, body: bell };
    },
  },
  {
    method: "PATCH",
    path: "/v1/bells/{id}",
    run: async (bells, { id, body }) => ok(bells.change(id, remote(await body()))),
  },
  {
    method: "DELETE",
    path: "/v1/bells/{id}",
    run: (bells, { id }) => {
      bells.remove(id);
      return { status: 204 };
    },
  },
  { method: "POST", path: "/v1/bells/{id}/pause", run: (bells, { id }) => ok(bells.pause(id)) },
  { method: "POST", path: "/v1/bells/{id}/resume", run: (bells, { id }) => ok(bells.resume(id)) },
  {
    method: "POST",
    path: "/v1/bells/{id}/ring",
    run: (bells, { id }) => ({ status: 202, body: bells.ring(id) }),
  },
  {
    method: "POST",
    path: "/v1/bells/{id}/skip",
    run: async (bells, { id, body }) =>
      ok(bells.skip(id, object(await body(), "bell", ["until"]).until as string | undefined)),
  },
  {
    method: "POST",
    path: "/v1/bells/{id}/move",
    run: async (bells, { id, body }) => ok(bells.move(id, object(await body(), "bell", ["to"]).to as string)),
  },
  {
    method: "GET",
    path: "/v1/agenda",
    query: ["from", "to", "timezone", "limit"],
    run: (bells, { query }) => ok(bells.agenda({ ...query, limit: limitOf(query.limit) } as AgendaInput)),
  },
  {
    method: "GET",
    path: "/v1/rings",
    query: ["bell", "status", "limit"],
    run: (bells, { query: { bell, status, limit } }) =>
      ok({
        rings: bells.rings({ bell, status: oneOf(status, "status", RING_STATUSES), limit: limitOf(limit) }),
      }),
  },
  { method: "GET", path: "/v1/rings/{id}", run: (bells, { id }) => ok(bells.getRing(id)) },
  { method: "POST", path: "/v1/rings/{id}/done", run: (bells, { id }) => ok(bells.done(id)) },
  {
    method: "POST",
    path: "/v1/rings/{id}/snooze",
    run: async (bells, { id, body }) =>
      ok(bells.snooze(id, object(await body(), "bell", ["for"]).for as string)),
  },
];

function limitOf(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const limit = /^\d{1,3}$/.test(value) ? Number(value) : 0;
  return limit >= 1 && limit <= 500 ? limit : invalid("limit", "must be a whole number from 1 to 500");
}

function oneOf<T extends string>(value: string | undefined, field: string, allowed: T[]): T | undefined {
  if (value === undefined) return undefined;
  return allowed.includes(value as T) ? (value as T) : invalid(field, `must be one of ${allowed.join(", ")}`);
}

/** Handlers are functions of the program Wake Bell runs in: nobody outside it can name one. */
function remote(input: Record<string, unknown>): BellInput {
  if (typeof input.call === "object" && input.call !== null && "handler" in input.call) {
    invalid("call.handler", 'only works inside a program; use "url" or "command"');
  }
  return input as unknown as BellInput;
}

/** The local HTTP API. Call `listen` on it; keep it on 127.0.0.1 unless you know why not. */
export function createApi(bells: WakeBell, { token }: ServerOptions): Server {
  const openapi = readFileSync(new URL("../openapi.json", import.meta.url));
  const digest = (text: string) => createHash("sha256").update(text).digest();
  const expected = digest(token);

  async function answer(request: IncomingMessage): Promise<Answer> {
    checkHost(request);
    const url = new URL(request.url ?? "/", "http://localhost");
    if (request.method === "GET" && url.pathname === "/health") return ok({ status: "ok", version: VERSION });
    if (request.method === "GET" && url.pathname === "/openapi.json") return ok(openapi);

    const given = /^Bearer (.+)$/i.exec(request.headers.authorization ?? "")?.[1] ?? "";
    if (!timingSafeEqual(digest(given), expected)) {
      throw new WakeBellError(
        "unauthorized",
        'send the key in "Authorization: Bearer <key>"; "wakebell token" prints it',
      );
    }

    const parts = url.pathname.split("/");
    const matches = (route: Route) => {
      const wanted = route.path.split("/");
      return (
        wanted.length === parts.length && wanted.every((part, i) => part === "{id}" || part === parts[i])
      );
    };
    const route = ROUTES.find((r) => r.method === request.method && matches(r));
    if (!route) {
      const known = ROUTES.some(matches);
      throw new WakeBellError(
        "not_found",
        known ? `${request.method} does not work here` : "there is nothing here",
      );
    }
    // A typo in a filter would pass for a real answer: everything, or the wrong day.
    const query = object(Object.fromEntries(url.searchParams), "bell", route.query ?? []);
    return route.run(bells, {
      id: decode(parts[3]),
      query: query as Record<string, string>,
      body: () => readBody(request),
    });
  }

  const server = createServer((request, response) => {
    answer(request)
      .catch((error: unknown): Answer => {
        if (error instanceof WakeBellError) {
          const { code, message, field } = error;
          return { status: HTTP_STATUS[code], body: { error: { code, message, field } } };
        }
        console.error(error);
        return {
          status: 500,
          body: { error: { code: "internal", message: "something broke; see the log" } },
        };
      })
      .then((result) => send(request, response, result));
  });
  server.requestTimeout = 30_000;
  return server;
}

/**
 * A web page can point its own name at 127.0.0.1 and talk to local programs through the browser
 * (DNS rebinding). Its requests carry that name, so only local names pass.
 */
function checkHost(request: IncomingMessage): void {
  const address = request.socket.localAddress ?? "";
  const local = address === "::1" || address.replace("::ffff:", "").startsWith("127.");
  if (local && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i.test(request.headers.host ?? "")) {
    throw new WakeBellError("forbidden", "use a local address, such as 127.0.0.1");
  }
}

function decode(part = ""): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > LARGEST_BODY) throw new WakeBellError("too_large", "the body must have at most 256 KB");
    chunks.push(chunk);
  }
  if (size === 0) return {};
  if (!request.headers["content-type"]?.includes("application/json")) {
    return invalid("body", 'send "Content-Type: application/json"');
  }
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return invalid("body", "is not JSON");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return invalid("body", "must be an object");
  return body as Record<string, unknown>;
}

function send(request: IncomingMessage, response: ServerResponse, { status, body }: Answer): void {
  // A refused request may still be sending its body: end the connection instead of reading it all.
  if (!request.complete) response.setHeader("connection", "close");
  response.statusCode = status;
  if (body === undefined) {
    response.end();
    return;
  }
  response.setHeader("content-type", "application/json; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  response.setHeader("x-content-type-options", "nosniff");
  response.end(Buffer.isBuffer(body) ? body : `${JSON.stringify(body)}\n`);
}
