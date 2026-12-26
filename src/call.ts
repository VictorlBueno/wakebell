import { spawn } from "node:child_process";
import { sign } from "./signature.ts";
import type { Call, RingHandler, RingMessage } from "./types.ts";

const LONGEST_REPLY = 64 * 1024;
const KILL_AFTER = 5_000;

export interface CallContext {
  secret: string;
  handlers: ReadonlyMap<string, RingHandler>;
  now: () => number;
  signal: AbortSignal;
}

/** Calls the agent once. Returns what it answered; throws when it could not be reached or said no. */
export function callAgent(call: Call, message: RingMessage, context: CallContext): Promise<unknown> {
  if ("url" in call) return callUrl(call, message, context);
  if ("command" in call) return runCommand(call, message, context);
  return callHandler(call.handler, message, context);
}

async function callUrl(
  call: Extract<Call, { url: string }>,
  message: RingMessage,
  { secret, now, signal }: CallContext,
): Promise<unknown> {
  const body = JSON.stringify(message);
  let response: Response;
  try {
    response = await fetch(call.url, {
      method: "POST",
      headers: {
        "user-agent": "wakebell",
        ...call.headers,
        "content-type": "application/json",
        // A second try of the same delivery keeps the id; a reminder is a new delivery.
        ...sign(secret, `${message.ring}_${message.reminder}`, now(), body),
      },
      body,
      redirect: "manual",
      signal,
    });
  } catch (error) {
    signal.throwIfAborted();
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    throw new Error(`cannot reach the agent (${cause?.code ?? cause?.message ?? (error as Error).message})`);
  }
  if (!response.ok) {
    await response.body?.cancel();
    const redirected = response.status >= 300 && response.status < 400;
    throw new Error(
      `the agent answered ${response.status}${redirected ? "; redirects are not followed" : ""}`,
    );
  }
  return readReply(response);
}

/** The reply is a bonus: when it is long, broken or not JSON, the ring was delivered all the same. */
async function readReply(response: Response): Promise<unknown> {
  if (!response.headers.get("content-type")?.includes("json")) {
    await response.body?.cancel();
    return undefined;
  }
  try {
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.byteLength;
      if (size > LONGEST_REPLY) return undefined;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

function runCommand(
  call: Extract<Call, { command: string[] }>,
  message: RingMessage,
  { signal }: CallContext,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const [program, ...args] = call.command as [string, ...string[]];
    const windows = process.platform === "win32";
    const child = spawn(program, args, {
      cwd: call.cwd,
      env: { ...process.env, WAKEBELL_RING_ID: message.ring, WAKEBELL_BELL_ID: message.bell },
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
      // A group of its own, so that what the command started stops with it.
      detached: !windows,
    });
    let errors = "";
    let killer: NodeJS.Timeout | undefined;

    const kill = (how: NodeJS.Signals) => {
      try {
        if (windows || child.pid === undefined) child.kill(how);
        else process.kill(-child.pid, how);
      } catch {
        // It ended in the meantime.
      }
    };
    const stop = () => {
      kill("SIGTERM");
      killer = setTimeout(kill, KILL_AFTER, "SIGKILL");
    };
    const finish = (error?: Error) => {
      signal.removeEventListener("abort", stop);
      clearTimeout(killer);
      child.stderr.destroy();
      if (error) reject(error);
      else resolve();
    };

    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
    child.stderr.setEncoding("utf8").on("data", (text: string) => {
      errors = (errors + text).slice(-500);
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      finish(new Error(`cannot run ${program} (${error.code ?? error.message})`));
    });
    child.once("exit", (code, killedBy) => {
      // What it wrote last may still be on its way.
      setTimeout(() => {
        if (signal.aborted) finish(signal.reason as Error);
        else if (code === 0) finish();
        else {
          const how = killedBy ? `was stopped by ${killedBy}` : `ended with code ${code}`;
          finish(new Error([`the command ${how}`, errors.trim()].filter(Boolean).join(": ")));
        }
      }, 20);
    });
    // A command is free to ignore what it is told.
    child.stdin.on("error", () => {});
    child.stdin.end(`${JSON.stringify(message)}\n`);
  });
}

async function callHandler(name: string, message: RingMessage, context: CallContext): Promise<unknown> {
  const handler = context.handlers.get(name);
  if (!handler) throw new Error(`no handler named "${name}"`);
  const { signal } = context;
  let stop = () => {};
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([(async () => handler(message, { signal }))(), stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
