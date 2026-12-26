import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { newSecret } from "./signature.ts";

/** B-E-L-L on a phone keypad. */
export const DEFAULT_PORT = 2355;
export const DEFAULT_URL = `http://127.0.0.1:${DEFAULT_PORT}`;

/** Where Wake Bell keeps its file and keys: `~/.wakebell`, or `WAKEBELL_HOME`. */
export function home(): string {
  return process.env.WAKEBELL_HOME || join(homedir(), ".wakebell");
}

function readKey(name: string): string | undefined {
  const path = join(home(), name);
  return existsSync(path) ? readFileSync(path, "utf8").trim() || undefined : undefined;
}

function readOrMake(name: string, make: () => string): string {
  const existing = readKey(name);
  if (existing) return existing;
  const made = make();
  mkdirSync(home(), { recursive: true, mode: 0o700 });
  writeFileSync(join(home(), name), `${made}\n`, { mode: 0o600 });
  return made;
}

/** The key agents send with each request. */
export function readToken(): string | undefined {
  return process.env.WAKEBELL_TOKEN || readKey("token");
}

export function readOrMakeToken(): string {
  return readToken() ?? readOrMake("token", () => `wb_${randomBytes(32).toString("base64url")}`);
}

/** The key that signs the calls Wake Bell makes. */
export function readSecret(): string | undefined {
  return process.env.WAKEBELL_SECRET || readKey("secret");
}

export function readOrMakeSecret(): string {
  return readSecret() ?? readOrMake("secret", newSecret);
}
