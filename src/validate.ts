import { isAbsolute } from "node:path";
import { parseDuration } from "./duration.ts";
import { invalid } from "./errors.ts";
import {
  checkCron,
  checkTimezone,
  localTimezone,
  nextRing,
  parseTime,
  type Schedule,
  WEEKDAYS,
} from "./schedule.ts";
import type { Call, Json, Only, Weekday } from "./types.ts";

/** A bell as it is stored: everything checked, durations in milliseconds. */
export interface Definition {
  name: string | null;
  schedule: Schedule;
  call: Call;
  payload: Json;
  missed: "ring" | "skip";
  retries: number;
  timeout: number;
  until_done?: { every: number; times: number };
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
/** An agent may take a moment to write "now": a time this little in the past still rings. */
const JUST_PASSED = MINUTE;
const LONGEST_CALL = 24 * 60 * MINUTE;
const LARGEST_PAYLOAD = 64 * 1024;

const FIELDS = [
  "name",
  "at",
  "in",
  "every",
  "cron",
  "timezone",
  "until",
  "only",
  "call",
  "payload",
  "missed",
  "retries",
  "timeout",
  "until_done",
];

type Fields = Record<string, unknown>;

/** Unknown fields are refused: a typo in "until_done" must not pass in silence. */
function object(value: unknown, field: string, allowed: string[]): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid(field, "must be an object");
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) invalid(field === "bell" ? key : `${field}.${key}`, "is not a known field");
  }
  return value as Fields;
}

function text(value: unknown, field: string, longest: number): string {
  if (typeof value !== "string" || value.trim() === "") return invalid(field, "must be a text");
  if (value.length > longest) return invalid(field, `must have at most ${longest} characters`);
  return value;
}

function integer(value: unknown, field: string, from: number, to: number): number {
  if (!Number.isInteger(value) || (value as number) < from || (value as number) > to) {
    return invalid(field, `must be a whole number from ${from} to ${to}`);
  }
  return value as number;
}

export function checkId(id: unknown): string {
  if (typeof id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(id)) {
    return invalid("id", "must have 1 to 100 letters, digits, dots, dashes or underscores");
  }
  return id;
}

function checkOnly(value: unknown): Only {
  const input = object(value, "only", ["weekdays", "between"]);
  const only: Only = {};
  if (input.weekdays !== undefined) {
    const days = input.weekdays;
    if (!Array.isArray(days) || days.length === 0 || !days.every((d) => WEEKDAYS.includes(d))) {
      return invalid("only.weekdays", `must be a list with some of ${WEEKDAYS.join(", ")}`);
    }
    only.weekdays = WEEKDAYS.filter((d) => (days as Weekday[]).includes(d));
  }
  if (input.between !== undefined) {
    const hours = input.between;
    const clock = /^([01]\d|2[0-3]):[0-5]\d$/;
    if (
      !Array.isArray(hours) ||
      hours.length !== 2 ||
      !hours.every((h) => clock.test(h)) ||
      hours[0] === hours[1]
    ) {
      return invalid("only.between", 'must be two different times, such as ["08:00", "22:00"]');
    }
    only.between = [hours[0], hours[1]];
  }
  if (!only.weekdays && !only.between) return invalid("only", 'must have "weekdays", "between" or both');
  return only;
}

function checkHeaders(value: unknown): Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid("call.headers", "must be an object");
  }
  const entries = Object.entries(value);
  if (entries.length > 20) return invalid("call.headers", "must have at most 20 headers");
  for (const [name, content] of entries) {
    if (!/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/.test(name))
      invalid("call.headers", `"${name}" is not a header name`);
    if (/^(host|connection|transfer-encoding|content-(length|type)|webhook-.*)$/i.test(name)) {
      invalid("call.headers", `"${name}" is written by Wake Bell`);
    }
    if (typeof content !== "string" || content.length > 4_096 || !/^[\t\x20-\x7e]*$/.test(content)) {
      invalid("call.headers", `"${name}" must be a plain text of at most 4096 characters`);
    }
  }
  return Object.fromEntries(entries);
}

function checkCall(value: unknown): Call {
  const input = object(value, "call", ["url", "headers", "command", "cwd", "handler"]);
  const kinds = ["url", "command", "handler"].filter((k) => input[k] !== undefined);
  if (kinds.length !== 1) return invalid("call", 'must have exactly one of "url", "command" and "handler"');
  if (input.headers !== undefined && kinds[0] !== "url") invalid("call.headers", 'only goes with "url"');
  if (input.cwd !== undefined && kinds[0] !== "command") invalid("call.cwd", 'only goes with "command"');

  if (kinds[0] === "url") {
    const address = text(input.url, "call.url", 2_048);
    const url = URL.canParse(address) ? new URL(address) : null;
    if (!url || !["http:", "https:"].includes(url.protocol)) {
      return invalid("call.url", "must be an http or https address");
    }
    if (url.username || url.password)
      return invalid("call.url", 'must not carry a password; use "call.headers"');
    return input.headers === undefined
      ? { url: url.href }
      : { url: url.href, headers: checkHeaders(input.headers) };
  }
  if (kinds[0] === "command") {
    const command = input.command;
    if (!Array.isArray(command) || command.length === 0 || command.length > 100) {
      return invalid(
        "call.command",
        'must be a list with the program and its arguments, such as ["node", "agent.js"]',
      );
    }
    if (!command.every((part) => typeof part === "string" && !part.includes("\0")) || command[0] === "") {
      return invalid("call.command", "must have only texts");
    }
    if (input.cwd === undefined) return { command: [...command] };
    const cwd = text(input.cwd, "call.cwd", 4_096);
    if (!isAbsolute(cwd)) return invalid("call.cwd", "must be a full path");
    return { command: [...command], cwd };
  }
  return { handler: text(input.handler, "call.handler", 100) };
}

function checkPayload(value: unknown): Json {
  if (value === undefined) return null;
  const json = JSON.stringify(value);
  if (json === undefined) return invalid("payload", "must be JSON");
  if (Buffer.byteLength(json) > LARGEST_PAYLOAD) {
    return invalid("payload", "must have at most 64 KB; send a path or an address instead");
  }
  return JSON.parse(json);
}

/** The same time and limits, whenever the count of an `every` began. */
function sameSchedule(a: Schedule, b: Schedule): boolean {
  const key = (s: Schedule) => JSON.stringify([s.at, s.every, s.cron, s.timezone, s.until, s.only]);
  return key(a) === key(b);
}

/**
 * Checks what an agent sent. `current` is the bell being replaced: when its time did not change it is
 * kept as it is, so an agent may set the same bell on every start.
 */
export function define(
  value: unknown,
  now: number,
  current?: Definition,
): { definition: Definition; sameTime: boolean } {
  const input = object(value, "bell", FIELDS);
  const timezone = input.timezone === undefined ? localTimezone() : checkTimezone(input.timezone);

  const when = ["at", "in", "every", "cron"].filter((k) => input[k] !== undefined);
  if (when.length !== 1) return invalid("bell", 'must have exactly one of "at", "in", "every" and "cron"');
  const kind = when[0] as "at" | "in" | "every" | "cron";
  const once = kind === "at" || kind === "in";

  let schedule: Schedule = { timezone };
  if (kind === "at") schedule.at = parseTime(input.at, "at", timezone);
  if (kind === "in") schedule.at = now + parseDuration(input.in, "in");
  if (kind === "every") {
    schedule.every = parseDuration(input.every, "every");
    schedule.from = now + schedule.every;
  }
  if (kind === "cron") schedule.cron = checkCron(input.cron, timezone);
  for (const field of ["until", "only"]) {
    if (once && input[field] !== undefined) invalid(field, 'only goes with "every" and "cron"');
  }
  if (input.until !== undefined) schedule.until = parseTime(input.until, "until", timezone);
  if (input.only !== undefined) schedule.only = checkOnly(input.only);

  const sameTime = current !== undefined && sameSchedule(current.schedule, schedule);
  if (sameTime) schedule = current.schedule;
  else if (once && schedule.at! < now - JUST_PASSED) invalid(kind, "is in the past");
  else if (!once && nextRing(schedule, now) === null) invalid(kind, "never rings with these limits");

  const call = checkCall(input.call);
  if (input.missed !== undefined && input.missed !== "ring" && input.missed !== "skip") {
    return invalid("missed", 'must be "ring" or "skip"');
  }
  const timeout =
    input.timeout === undefined
      ? "command" in call
        ? 10 * MINUTE
        : 30 * SECOND
      : parseDuration(input.timeout, "timeout");
  if (timeout > LONGEST_CALL) return invalid("timeout", "must be at most 24h");

  const definition: Definition = {
    name: input.name === undefined || input.name === null ? null : text(input.name, "name", 200),
    schedule,
    call,
    payload: checkPayload(input.payload),
    missed: input.missed ?? "ring",
    retries: input.retries === undefined ? 10 : integer(input.retries, "retries", 0, 100),
    timeout,
  };
  if (input.until_done !== undefined) {
    const again = object(input.until_done, "until_done", ["every", "times"]);
    definition.until_done = {
      every: parseDuration(again.every, "until_done.every"),
      times: integer(again.times, "until_done.times", 1, 1_000),
    };
  }
  return { definition, sameTime };
}
