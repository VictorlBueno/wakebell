import { Cron } from "croner";
import { invalid } from "./errors.ts";
import type { Only, Weekday } from "./types.ts";

export const WEEKDAYS: readonly Weekday[] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** When a bell rings, as it is stored. Times are milliseconds since 1970. */
export interface Schedule {
  at?: number;
  every?: number;
  /** The first ring of an `every`: the others are counted from it, so they never drift. */
  from?: number;
  cron?: string;
  timezone: string;
  until?: number;
  only?: Only;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;
/** A repeating bell whose hours and days never meet is refused after looking at this many occasions. */
const MOST_OCCASIONS = 400;

const formats = new Map<string, Intl.DateTimeFormat>();

function localParts(time: number, timezone: string) {
  let format = formats.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      weekday: "short",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formats.set(timezone, format);
  }
  const parts = Object.fromEntries(format.formatToParts(time).map((p) => [p.type, p.value]));
  return {
    weekday: String(parts.weekday).toLowerCase() as Weekday,
    minutes: Number(parts.hour) * 60 + Number(parts.minute),
    asUtc: Date.UTC(
      Number(parts.year),
      Number(parts.month) - 1,
      Number(parts.day),
      Number(parts.hour),
      Number(parts.minute),
      Number(parts.second),
    ),
  };
}

export function localTimezone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

export function checkTimezone(value: unknown): string {
  if (typeof value !== "string") return invalid("timezone", 'write an IANA name such as "Europe/Lisbon"');
  try {
    return new Intl.DateTimeFormat("en-US", { timeZone: value }).resolvedOptions().timeZone;
  } catch {
    return invalid(
      "timezone",
      `"${value}" is not a known time zone; write an IANA name such as "Europe/Lisbon"`,
    );
  }
}

const ISO = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(:\d{2}(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})?$/;

/** An ISO 8601 time. Without an offset it is the wall clock of `timezone`. */
export function parseTime(value: unknown, field: string, timezone: string): number {
  const found = typeof value === "string" ? ISO.exec(value.trim()) : null;
  if (!found) {
    return invalid(field, 'write an ISO 8601 time such as "2027-01-31T09:00:00-03:00" or "2027-01-31T09:00"');
  }
  const [, day, clock, seconds = ":00", offset] = found;
  const wall = Date.parse(`${day}T${clock}${seconds}Z`);
  // Date.parse rolls 30 February over to March: such a day is a mistake, not a date.
  if (Number.isNaN(wall) || new Date(wall).toISOString().slice(0, 10) !== day) {
    return invalid(field, `"${value}" is not a real date and time`);
  }
  if (offset) return Date.parse(`${day}T${clock}${seconds}${offset}`);
  const shift = (time: number) => localParts(time, timezone).asUtc - Math.floor(time / 1_000) * 1_000;
  const before = wall - shift(wall - DAY);
  const after = wall - shift(wall + DAY);
  // On the night the clock goes back the hour comes twice: the first one counts. When it goes
  // forward the hour does not exist: 02:30 becomes 03:30.
  return before + shift(before) !== wall && after + shift(after) === wall ? after : before;
}

/** A time, or a day: its first moment. */
export function parseDayOrTime(value: unknown, field: string, timezone: string): number {
  const day = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.trim());
  return parseTime(day ? `${value.trim()}T00:00` : value, field, timezone);
}

export function checkCron(expression: unknown, timezone: string): string {
  if (typeof expression !== "string") return invalid("cron", 'write five fields, such as "0 9 * * 1-5"');
  const text = expression.trim().replace(/\s+/g, " ");
  if (text.split(" ").length !== 5) {
    return invalid("cron", 'write five fields (minute hour day month weekday), such as "0 9 * * 1-5"');
  }
  try {
    new Cron(text, { timezone, paused: true, mode: "5-part" });
  } catch (error) {
    return invalid("cron", (error as Error).message);
  }
  return text;
}

const minutesOf = (clock: string) => Number(clock.slice(0, 2)) * 60 + Number(clock.slice(3));

/** The first moment, from `time` on, when the days and hours of `only` are met. */
function firstAllowed(time: number, only: Only, timezone: string): number {
  let t = time;
  // Hour by hour, never further: a day of 23 or 25 hours is then walked as it is.
  for (let i = 0; i < 24 * 9; i++) {
    const { weekday, minutes } = localParts(t, timezone);
    const goTo = (minute: number) => {
      const ahead = (minute - minutes + 1_440) % 1_440 || 1_440;
      return Math.min(Math.floor(t / MINUTE) * MINUTE + ahead * MINUTE, (Math.floor(t / HOUR) + 1) * HOUR);
    };
    if (only.weekdays && !only.weekdays.includes(weekday)) {
      t = goTo(0);
      continue;
    }
    if (only.between) {
      const [from, to] = only.between.map(minutesOf) as [number, number];
      const inside = from < to ? minutes >= from && minutes < to : minutes >= from || minutes < to;
      if (!inside) {
        t = goTo(from);
        continue;
      }
    }
    return t;
  }
  return t;
}

function occasionAfter(s: Schedule, after: number): number | null {
  if (s.at !== undefined) return s.at > after ? s.at : null;
  if (s.every !== undefined) {
    const from = s.from ?? after + s.every;
    return after < from ? from : from + (Math.floor((after - from) / s.every) + 1) * s.every;
  }
  const next = new Cron(s.cron!, { timezone: s.timezone, paused: true, mode: "5-part" }).nextRun(
    new Date(after),
  );
  return next ? next.getTime() : null;
}

/** The next time this schedule rings, strictly after `after`; null when it never does again. */
export function nextRing(s: Schedule, after: number): number | null {
  let from = after;
  for (let i = 0; i < MOST_OCCASIONS; i++) {
    const next = occasionAfter(s, from);
    if (next === null || (s.until !== undefined && next > s.until)) return null;
    if (!s.only || s.at !== undefined) return next;
    const allowed = firstAllowed(next, s.only, s.timezone);
    if (allowed === next) return next;
    from = allowed - 1;
  }
  return null;
}

/** The times this schedule rings from `since` on, before `end`; it stops counting at `most`. */
export function countRings(s: Schedule, since: number, end: number, most: number): number {
  let count = 0;
  for (let next = nextRing(s, since - 1); next !== null && next < end && count < most; count++) {
    next = nextRing(s, next);
  }
  return count;
}

/** The latest time this schedule rang from `since` (a time it does ring) to `now`. */
export function latestRing(s: Schedule, since: number, now: number): number {
  // Looks a little back first: a bell of every minute may have missed a whole month of them.
  for (const back of [MINUTE, HOUR, DAY, 8 * DAY, 366 * DAY, Number.POSITIVE_INFINITY]) {
    let latest = nextRing(s, Math.max(since - 1, now - back));
    if (latest === null || latest > now) continue;
    for (let next = nextRing(s, latest); next !== null && next <= now; next = nextRing(s, next))
      latest = next;
    return latest;
  }
  return since;
}
