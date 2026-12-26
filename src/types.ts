export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

export type Weekday = "sun" | "mon" | "tue" | "wed" | "thu" | "fri" | "sat";

/** Who is called when the bell rings. Exactly one of the three. */
export type Call =
  | { url: string; headers?: Record<string, string> }
  | { command: string[]; cwd?: string }
  | { handler: string };

/** Limits a repeating bell to some days or hours, read in the bell's time zone. */
export interface Only {
  weekdays?: Weekday[];
  /** `["08:00", "22:00"]`: from the first (included) to the second (not included). It may cross midnight. */
  between?: [string, string];
}

export interface UntilDone {
  /** How long to wait for `done` before calling again. */
  every: string;
  /** How many more calls to make before giving up. */
  times: number;
}

/** What an agent sends to set a bell. Exactly one of `at`, `in`, `every` and `cron`. */
export interface BellInput {
  name?: string;
  /** Labels to find it by, such as `["health"]`. */
  tags?: string[];
  /** Once, at this time (ISO 8601). Without an offset it is read in `timezone`. */
  at?: string;
  /** Once, this long from now: `"10m"`, `"1h30m"`. */
  in?: string;
  /** Again and again, this far apart: `"2h"`. */
  every?: string;
  /** Again and again, by a five-field cron expression read in `timezone`. */
  cron?: string;
  /** IANA name, such as `America/Sao_Paulo`. The computer's own by default. */
  timezone?: string;
  /** A repeating bell ends at this time (ISO 8601). */
  until?: string;
  only?: Only;
  call: Call;
  /** Any JSON, handed back to the agent as it came. */
  payload?: Json;
  /** What to do with a ring that came due while Wake Bell was off: `ring` once, late (default), or `skip` it. */
  missed?: "ring" | "skip";
  /** How many times to try again when the agent cannot be reached. 10 by default: about six hours. */
  retries?: number;
  /** How long one call may take. `30s` by default, `10m` for a command. */
  timeout?: string;
  /** Keep calling until the agent says the ring is done. */
  until_done?: UntilDone;
}

/** What to change in a bell: the fields left out stay as they are, and `null` clears one. */
export type BellChanges = { [Field in keyof BellInput]?: BellInput[Field] | null };

export interface BellFilter {
  status?: BellStatus;
  /** A part of the name. Capitals and accents do not matter. */
  name?: string;
  tag?: string;
}

export type BellStatus = "active" | "paused" | "finished";

export interface Bell {
  id: string;
  name: string | null;
  tags: string[];
  status: BellStatus;
  at?: string;
  every?: string;
  cron?: string;
  timezone: string;
  until?: string;
  only?: Only;
  /** Header values are never shown again. */
  call: Call;
  payload: Json;
  missed: "ring" | "skip";
  retries: number;
  timeout: string;
  until_done?: UntilDone;
  next_ring_at: string | null;
  /** Only when the next ring was moved: the time it had. */
  moved_from?: string;
  last_ring_at: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * - `pending`: to be delivered, now or at `next_try_at`
 * - `delivering`: the call is going on
 * - `waiting`: delivered, and the agent has not said `done` yet (`until_done` only)
 * - `done`: delivered or, with `until_done`, answered
 * - `failed`: the agent could not be reached, and the retries are over
 * - `unanswered`: delivered, but `done` never came
 * - `superseded`: the same bell rang again before this one was over
 * - `skipped`: it came due while Wake Bell was off, and the bell has `missed: "skip"`
 * - `cancelled`: the bell was paused or got another time before this ring was over
 */
export type RingStatus =
  | "pending"
  | "delivering"
  | "waiting"
  | "done"
  | "failed"
  | "unanswered"
  | "superseded"
  | "skipped"
  | "cancelled";

/** One occasion of a bell. */
export interface Ring {
  id: string;
  bell: string;
  status: RingStatus;
  due_at: string;
  /** Earlier times of the bell the agent was never told of, because this ring took their place. Up to 1000. */
  missed_times: number;
  next_try_at: string | null;
  attempts: number;
  deliveries: number;
  last_error: string | null;
  delivered_at: string | null;
  finished_at: string | null;
  created_at: string;
}

/** What the agent receives when a bell rings. */
export interface RingMessage {
  ring: string;
  bell: string;
  name: string | null;
  due_at: string;
  /** It rings more than a minute after its time: Wake Bell or the agent was off. */
  late: boolean;
  /** Earlier times of the same bell this ring stands for: they came due while Wake Bell or the agent was off. */
  missed_times: number;
  /** 0 the first time; then how many times this ring was already delivered. */
  reminder: number;
  payload: Json;
}

export interface AgendaInput {
  /** ISO 8601 time or day. Now by default. */
  from?: string;
  /** ISO 8601 time or day, not included. One day after `from` by default. */
  to?: string;
  /** For times without an offset. The computer's own by default. */
  timezone?: string;
  /** 100 by default, at most 500. */
  limit?: number;
}

/** What is to come in a period, the earliest first. */
export interface Agenda {
  from: string;
  to: string;
  calls: AgendaCall[];
  /** There are more than `limit` in this period. */
  more: boolean;
}

export interface AgendaCall {
  at: string;
  bell: string;
  name: string | null;
  /** Set when it is a ring called again: snoozed, not done yet, or not delivered. */
  ring: string | null;
}

/** What an agent may answer to a ring. Anything else counts as "received". */
export type RingReply = { done: true } | { snooze: string };

/** An in-process agent. The ring counts as delivered when it returns, and is tried again when it throws. */
export type RingHandler = (message: RingMessage, context: { signal: AbortSignal }) => unknown;
