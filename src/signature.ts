import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { invalid } from "./errors.ts";

/**
 * Calls are signed as Standard Webhooks (https://www.standardwebhooks.com) describes, so its
 * libraries, which exist for most languages, can check them too.
 */
const PREFIX = "whsec_";
const TOLERANCE_S = 5 * 60;

export function newSecret(): string {
  return PREFIX + randomBytes(32).toString("base64");
}

export function checkSecret(secret: string): string {
  if (!secret.startsWith(PREFIX) || Buffer.from(secret.slice(PREFIX.length), "base64").length < 24) {
    return invalid("secret", `must be "${PREFIX}" and at least 24 bytes in base64`);
  }
  return secret;
}

function signature(secret: string, id: string, timestamp: string, body: string): string {
  const key = Buffer.from(secret.replace(PREFIX, ""), "base64");
  return createHmac("sha256", key).update(`${id}.${timestamp}.${body}`).digest("base64");
}

export function sign(secret: string, id: string, now: number, body: string): Record<string, string> {
  const timestamp = String(Math.floor(now / 1_000));
  return {
    "webhook-id": id,
    "webhook-timestamp": timestamp,
    "webhook-signature": `v1,${signature(secret, id, timestamp, body)}`,
  };
}

/** The headers of Node's `http` or of a fetch `Request`. */
export type IncomingHeaders =
  { get(name: string): string | null } | Record<string, string | string[] | undefined>;

/**
 * True when the call came from Wake Bell, unchanged, in the last five minutes.
 * `body` is the text as it arrived, before `JSON.parse`.
 */
export function verify(secret: string, headers: IncomingHeaders, body: string, now = Date.now()): boolean {
  const read = (name: string) =>
    String(
      (typeof headers.get === "function" ? headers.get(name) : (headers as Record<string, string>)[name]) ??
        "",
    );
  const id = read("webhook-id");
  const timestamp = read("webhook-timestamp");
  if (!id || !/^\d+$/.test(timestamp)) return false;
  if (Math.abs(now / 1_000 - Number(timestamp)) > TOLERANCE_S) return false;
  const expected = Buffer.from(signature(secret, id, timestamp, body));
  return read("webhook-signature")
    .split(" ")
    .some((entry) => {
      const given = Buffer.from(entry.replace(/^v1,/, ""));
      return entry.startsWith("v1,") && given.length === expected.length && timingSafeEqual(given, expected);
    });
}
