import { randomBytes } from "node:crypto";
import { callAgent } from "./call.ts";
import { formatDuration, parseDuration } from "./duration.ts";
import { invalid, WakeBellError } from "./errors.ts";
import {
  checkTimezone,
  countRings,
  latestRing,
  localTimezone,
  nextRing,
  parseDayOrTime,
  parseTime,
} from "./schedule.ts";
import { checkSecret, newSecret } from "./signature.ts";
import { type BellRow, type RingRow, Store } from "./store.ts";
import type {
  Agenda,
  AgendaCall,
  AgendaInput,
  Bell,
  BellChanges,
  BellFilter,
  BellInput,
  Ring,
  RingHandler,
  RingMessage,
  RingStatus,
} from "./types.ts";
import { checkId, define, HIDDEN, merge } from "./validate.ts";

export interface WakeBellOptions {
  /** The SQLite file, created when missing. `":memory:"` forgets everything on close. */
  file: string;
  /** In-process agents, called by name with `call: { handler: "name" }`. */
  handlers?: Record<string, RingHandler>;
  /** Lets bells run commands on this computer. Off by default: whoever sets a bell could run anything. */
  allowCommands?: boolean;
  /** Signs the calls to a `url`. Without it a new one is made on every start. */
  secret?: string;
  /** Calls going on at the same time. 8 by default. */
  concurrency?: number;
  /**
   * The longest time without looking at the clock: `"1m"` by default. A ring is on time whatever this is;
   * it only matters after the computer sleeps or its clock is corrected, when a ring may be this late.
   */
  checkEvery?: string;
  /** Told of every change of a ring, for logs. */
  onRing?: (ring: Ring) => void;
  /** For tests. */
  now?: () => number;
}

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** Waits between tries: the agent is most often restarting, sometimes off for hours. About six in all. */
const WAITS = [
  5 * SECOND,
  15 * SECOND,
  30 * SECOND,
  MINUTE,
  5 * MINUTE,
  15 * MINUTE,
  30 * MINUTE,
  HOUR,
  2 * HOUR,
  2 * HOUR,
];
const LATE = MINUTE;
const KEPT_RINGS = 100;
const KEPT_FINISHED = 30 * DAY;
const MOST_MISSED = 1_000;

const newId = (kind: string) => `${kind}_${randomBytes(8).toString("hex")}`;
const iso = (time: number | null) => (time === null ? null : new Date(time).toISOString());
/** For searching: without capitals and accents. */
const plain = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
/** The time the schedule goes on from after the next ring, which may have been moved. */
const nextOwnTime = (bell: BellRow) => Math.max(bell.next_at!, bell.moved_from ?? 0);

interface Ongoing {
  controller: AbortController;
  ended: Promise<void>;
  /** The bell was paused or got another time during the call. */
  cancelled: boolean;
}

/** The scheduler. It only looks at the clock and calls: what a ring means is up to the agent. */
export class WakeBell {
  readonly secret: string;
  readonly #store: Store;
  readonly #handlers: Map<string, RingHandler>;
  readonly #allowCommands: boolean;
  readonly #concurrency: number;
  readonly #checkEvery: number;
  readonly #onRing: ((ring: Ring) => void) | undefined;
  readonly #now: () => number;
  /** By bell: one never has two calls going on. */
  readonly #calls = new Map<string, Ongoing>();
  #timer: NodeJS.Timeout | undefined;
  #started = false;
  #closing = false;
  #cleanedAt = Number.NEGATIVE_INFINITY;

  constructor(options: WakeBellOptions) {
    this.#handlers = new Map(Object.entries(options.handlers ?? {}));
    this.#allowCommands = options.allowCommands ?? false;
    this.#concurrency = options.concurrency ?? 8;
    this.#checkEvery = parseDuration(options.checkEvery ?? "1m", "checkEvery");
    if (this.#checkEvery > DAY) invalid("checkEvery", "must be at most 1d");
    this.#onRing = options.onRing;
    this.#now = options.now ?? Date.now;
    this.secret = checkSecret(options.secret ?? newSecret());
    this.#store = new Store(options.file);
    this.#store.recover(this.#now());
  }

  /** Begins to ring. Bells can be set before it. */
  start(): this {
    this.#started = true;
    this.#wake();
    return this;
  }

  /**
   * Stops ringing and closes the file. Calls going on have `grace` ms to end; the rest are made again on
   * the next start. An in-process agent may call it, but not wait for it: it waits for that agent.
   */
  async close(grace = 5 * SECOND): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    clearTimeout(this.#timer);
    const calls = [...this.#calls.values()];
    if (calls.length > 0) {
      const cut = setTimeout(() => {
        for (const { controller } of calls) controller.abort(new Error("Wake Bell is stopping"));
      }, grace);
      await Promise.all(calls.map((call) => call.ended));
      clearTimeout(cut);
    }
    this.#store.close();
  }

  /** Sets a new bell. */
  add(input: BellInput): Bell {
    return this.set(newId("bell"), input).bell;
  }

  /**
   * Sets the bell with this id, new or not. Setting it again with the same time keeps its next ring,
   * so an agent can do it on every start.
   */
  set(id: string, input: BellInput): { bell: Bell; created: boolean } {
    checkId(id);
    const current = this.#store.bell(id);
    return { bell: this.#set(id, input, current), created: !current };
  }

  /** Changes only these fields of a bell. A paused one stays paused. */
  change(id: string, changes: BellChanges): Bell {
    const current = this.#bell(id);
    const input = merge(current.definition, changes) as unknown as BellInput;
    return this.#set(id, input, current, current.status === "paused");
  }

  #set(id: string, input: BellInput, current?: BellRow, paused = false): Bell {
    const now = this.#now();
    const { definition, sameTime } = define(input, now, current?.definition);
    if ("command" in definition.call && !this.#allowCommands) {
      throw new WakeBellError(
        "forbidden",
        "commands are off; start Wake Bell with --allow-commands",
        "call.command",
      );
    }
    const bell: BellRow =
      current && sameTime
        ? { ...current, definition, updated_at: now }
        : {
            id,
            status: paused ? "paused" : "active",
            next_at: paused ? null : (definition.schedule.at ?? nextRing(definition.schedule, now)),
            moved_from: null,
            last_at: current?.last_at ?? null,
            definition,
            created_at: current?.created_at ?? now,
            updated_at: now,
          };
    this.#store.transaction(() => {
      this.#store.saveBell(bell);
      if (current && !sameTime) this.#cancelRings(id, now);
    });
    this.#wake();
    return showBell(bell);
  }

  get(id: string): Bell {
    return showBell(this.#bell(id));
  }

  /** The next to ring first. */
  list({ status, name, tag }: BellFilter = {}): Bell[] {
    return this.#store
      .bells(status)
      .filter(({ definition: d }) => name === undefined || plain(d.name ?? "").includes(plain(name)))
      .filter(({ definition: d }) => tag === undefined || d.tags.includes(tag))
      .map(showBell);
  }

  /** What is to come in a period: the next day by default. What already rang is in `rings`. */
  agenda(input: AgendaInput = {}): Agenda {
    const timezone = input.timezone === undefined ? localTimezone() : checkTimezone(input.timezone);
    const now = this.#now();
    const from = input.from === undefined ? now : parseDayOrTime(input.from, "from", timezone);
    const to = input.to === undefined ? from + DAY : parseDayOrTime(input.to, "to", timezone);
    if (to <= from) invalid("to", 'must be after "from"');
    const limit = input.limit ?? 100;
    if (!Number.isInteger(limit) || limit < 1 || limit > 500)
      invalid("limit", "must be a whole number from 1 to 500");

    // Each bell gives its times one by one, and the earliest of all goes next.
    const bells = this.#store.bells("active").map((bell) => {
      const next =
        bell.next_at! >= from
          ? bell.next_at!
          : nextRing(bell.definition.schedule, Math.max(from - 1, nextOwnTime(bell)));
      return { bell, next };
    });
    const again = this.#store.comingRings(from, to, limit + 1);
    const calls: AgendaCall[] = [];
    while (calls.length <= limit) {
      let first: { bell: BellRow; next: number | null } | undefined;
      for (const one of bells) if (one.next !== null && (!first || one.next < first.next!)) first = one;
      const ring = again[0];
      if (ring && (!first || ring.next_at! < first.next!)) {
        again.shift();
        const { name } = this.#bell(ring.bell).definition;
        calls.push({ at: iso(ring.next_at)!, bell: ring.bell, name, ring: ring.id });
        continue;
      }
      if (!first || first.next! >= to) break;
      const { bell, next } = first;
      calls.push({ at: iso(next)!, bell: bell.id, name: bell.definition.name, ring: null });
      first.next = nextRing(bell.definition.schedule, Math.max(next!, nextOwnTime(bell)));
    }
    return { from: iso(from)!, to: iso(to)!, calls: calls.slice(0, limit), more: calls.length > limit };
  }

  /** Removes a bell and the history of its rings. */
  remove(id: string): void {
    if (!this.#store.removeBell(id)) throw new WakeBellError("not_found", `there is no bell "${id}"`);
    this.#calls.get(id)?.controller.abort(new Error("the bell was removed"));
  }

  /** Silences a bell until `resume`. */
  pause(id: string): Bell {
    const bell = this.#bell(id);
    if (bell.status === "finished") throw new WakeBellError("conflict", "this bell has no more rings");
    const now = this.#now();
    const paused: BellRow = { ...bell, status: "paused", next_at: null, moved_from: null, updated_at: now };
    this.#store.transaction(() => {
      this.#store.saveBell(paused);
      this.#cancelRings(id, now);
    });
    return showBell(paused);
  }

  /** Rings again from now on. What came due while paused is left behind, except the only time of a one-time bell. */
  resume(id: string): Bell {
    const bell = this.#bell(id);
    if (bell.status === "finished") throw new WakeBellError("conflict", "this bell has no more rings");
    if (bell.status === "active") return showBell(bell);
    const now = this.#now();
    const { schedule } = bell.definition;
    const next = schedule.at ?? nextRing(schedule, now);
    const resumed: BellRow = {
      ...bell,
      status: next === null ? "finished" : "active",
      next_at: next,
      updated_at: now,
    };
    this.#store.saveBell(resumed);
    this.#wake();
    return showBell(resumed);
  }

  /** Leaves out the next ring of a repeating bell, or all of them before `until`. */
  skip(id: string, until?: string): Bell {
    const bell = this.#repeating(id);
    const { schedule } = bell.definition;
    const own = bell.moved_from ?? bell.next_at!;
    let next = nextRing(schedule, own);
    if (until !== undefined) {
      const end = parseDayOrTime(until, "until", schedule.timezone);
      if (end <= bell.next_at!) invalid("until", `must be after the next ring, at ${iso(bell.next_at)}`);
      next = nextRing(schedule, Math.max(end - 1, own));
    }
    return this.#plan(bell, {
      next_at: next,
      moved_from: null,
      status: next === null ? "finished" : "active",
    });
  }

  /** Gives only the next ring another time, before the one after it. The others stay as they are. */
  move(id: string, to: string): Bell {
    const { schedule } = this.#bell(id).definition;
    const next_at = parseTime(to, "to", schedule.timezone);
    if (next_at <= this.#now()) invalid("to", "is in the past");
    if (schedule.at !== undefined) return this.change(id, { at: iso(next_at)! });
    const bell = this.#repeating(id);
    const own = bell.moved_from ?? bell.next_at!;
    const following = nextRing(schedule, own);
    if (following !== null && next_at >= following) {
      invalid("to", `must be before the ring after it, at ${iso(following)}; to leave some out, skip them`);
    }
    return this.#plan(bell, { next_at, moved_from: next_at === own ? null : own });
  }

  #repeating(id: string): BellRow {
    const bell = this.#bell(id);
    if (bell.definition.schedule.at !== undefined) {
      throw new WakeBellError("conflict", "this bell rings only once; change, pause or remove it");
    }
    if (bell.status !== "active") throw new WakeBellError("conflict", `this bell is ${bell.status}`);
    return bell;
  }

  #plan(bell: BellRow, change: Partial<BellRow>): Bell {
    const planned = { ...bell, ...change, updated_at: this.#now() };
    this.#store.saveBell(planned);
    this.#wake();
    return showBell(planned);
  }

  /** Rings a bell now, to try it. Its own times stay as they are. */
  ring(id: string): Ring {
    const bell = this.#bell(id);
    const now = this.#now();
    const ring = this.#store.transaction(() => this.#addRing(bell, now, now));
    this.#wake();
    return showRing(ring);
  }

  /** The latest first. */
  rings(filter: { bell?: string; status?: RingStatus; limit?: number } = {}): Ring[] {
    const limit = Math.min(Math.max(Math.trunc(filter.limit ?? 50), 1), 500);
    return this.#store.rings({ ...filter, limit }).map(showRing);
  }

  getRing(id: string): Ring {
    return showRing(this.#ring(id));
  }

  /** The agent dealt with it: no more reminders or tries. */
  done(id: string): Ring {
    const ring = this.#ring(id);
    if (ring.finished_at !== null && ring.status !== "unanswered" && ring.status !== "failed")
      return showRing(ring);
    return this.#change(id, { status: "done", next_at: null, finished_at: this.#now() });
  }

  /** Calls the agent again about this ring, this long from now. The next ring of the same bell takes its place. */
  snooze(id: string, wait: string): Ring {
    const ring = this.#ring(id);
    if (ring.status === "cancelled" || ring.status === "superseded") {
      throw new WakeBellError("conflict", `this ring was ${ring.status}`);
    }
    const next_at = this.#now() + parseDuration(wait, "for");
    const changed = this.#change(id, {
      status: "pending",
      next_at,
      finished_at: null,
      failures: 0,
      round: 0,
    });
    this.#wake();
    return changed;
  }

  /** Adds or replaces an in-process agent. */
  handle(name: string, handler: RingHandler): void {
    this.#handlers.set(name, handler);
  }

  /** Rings what is due and starts the calls. `start` does it by itself; tests call it. */
  tick(): void {
    const now = this.#now();
    for (let due = this.#store.dueBells(now); due.length > 0; due = this.#store.dueBells(now)) {
      for (const bell of due) this.#comeDue(bell, now);
    }

    for (const ring of this.#store.dueRings(now, this.#concurrency * 2)) {
      if (this.#calls.size >= this.#concurrency) break;
      if (this.#calls.has(ring.bell)) continue;
      const bell = this.#store.bell(ring.bell)!;
      const reminders = bell.definition.until_done?.times ?? 0;
      if (ring.status === "waiting" && ring.round > reminders) {
        this.#change(ring.id, { status: "unanswered", next_at: null, finished_at: now });
        continue;
      }
      this.#deliver(bell, ring);
    }

    if (now - this.#cleanedAt > HOUR) {
      this.#cleanedAt = now;
      this.#store.forgetFinished(now - KEPT_FINISHED);
    }
  }

  /** Resolves when no call is going on. For tests. */
  async settled(): Promise<void> {
    while (this.#calls.size > 0) await Promise.all([...this.#calls.values()].map((call) => call.ended));
  }

  #bell(id: string): BellRow {
    const bell = this.#store.bell(id);
    if (!bell) throw new WakeBellError("not_found", `there is no bell "${id}"`);
    return bell;
  }

  #ring(id: string): RingRow {
    const ring = this.#store.ring(id);
    if (!ring) throw new WakeBellError("not_found", `there is no ring "${id}"`);
    return ring;
  }

  #change(id: string, change: Partial<RingRow>): Ring {
    this.#store.updateRing(id, change);
    const ring = showRing(this.#ring(id));
    this.#onRing?.(ring);
    return ring;
  }

  /** Writes the ring and the bell's next time together: a crash between them cannot lose or repeat one. */
  #comeDue(bell: BellRow, now: number): void {
    const { schedule, missed } = bell.definition;
    // Many may have passed while the computer was off: they become one, the latest.
    const own = bell.moved_from ?? bell.next_at!;
    const second = nextRing(schedule, own);
    const several = second !== null && second <= now;
    const due = several ? latestRing(schedule, second, now) : bell.next_at!;
    const passed = several ? 1 + countRings(schedule, second, due, MOST_MISSED) : 0;
    const next = nextRing(schedule, Math.max(now, due, own));
    this.#store.transaction(() => {
      const ring = this.#addRing(bell, due, now, passed, missed === "skip" && now - due > LATE);
      this.#store.saveBell({
        ...bell,
        status: next === null ? "finished" : "active",
        next_at: next,
        moved_from: null,
        last_at: ring.status === "skipped" ? bell.last_at : due,
        updated_at: now,
      });
    });
  }

  #addRing(bell: BellRow, due: number, now: number, passed = 0, skip = false): RingRow {
    const existing = this.#store.ringAt(bell.id, due);
    if (existing) return existing;
    const untold = skip ? 0 : this.#store.untoldTimes(bell.id);
    if (!skip) this.#store.endRings(bell.id, "superseded", now);
    const id = newId("ring");
    this.#store.addRing({
      id,
      bell: bell.id,
      status: skip ? "skipped" : "pending",
      due_at: due,
      missed_times: Math.min(passed + untold, MOST_MISSED),
      next_at: skip ? null : now,
      created_at: now,
      finished_at: skip ? now : null,
    });
    this.#store.forgetRings(bell.id, KEPT_RINGS);
    return this.#store.ring(id)!;
  }

  #deliver(bell: BellRow, ring: RingRow): void {
    const now = this.#now();
    this.#change(ring.id, { status: "delivering", next_at: null, attempts: ring.attempts + 1 });
    const message: RingMessage = {
      ring: ring.id,
      bell: bell.id,
      name: bell.definition.name,
      due_at: iso(ring.due_at)!,
      late: ring.deliveries === 0 && now - ring.due_at > LATE,
      missed_times: ring.missed_times,
      reminder: ring.deliveries,
      payload: bell.definition.payload,
    };
    const controller = new AbortController();
    const wait = bell.definition.timeout;
    const timeout = setTimeout(
      () => controller.abort(new Error(`no answer in ${formatDuration(wait)}`)),
      wait,
    );
    const context = {
      secret: this.secret,
      handlers: this.#handlers,
      now: this.#now,
      signal: controller.signal,
    };
    // One step later: an in-process agent may pause the bell or close everything right away, and by then
    // this call must be on the list.
    const ended = Promise.resolve()
      .then(() => callAgent(bell.definition.call, message, context))
      .then(
        (reply) => this.#delivered(ring.id, reply),
        (error: unknown) => this.#failed(ring.id, error instanceof Error ? error.message : String(error)),
      )
      .finally(() => {
        clearTimeout(timeout);
        this.#calls.delete(bell.id);
        this.#wake();
      });
    this.#calls.set(bell.id, { controller, ended, cancelled: false });
  }

  #delivered(id: string, reply: unknown): void {
    // The bell may have been removed during the call.
    const ring = this.#store.ring(id);
    const bell = ring && this.#store.bell(ring.bell);
    if (!ring || !bell) return;
    const now = this.#now();
    const facts = {
      deliveries: ring.deliveries + 1,
      round: ring.round + 1,
      failures: 0,
      last_error: null,
      delivered_at: ring.delivered_at ?? now,
    };
    // The agent said "done" or "later" while it was being called: that is the last word.
    if (ring.status !== "delivering") {
      const snoozed = ring.status === "pending";
      this.#change(id, { ...facts, round: snoozed ? 0 : facts.round });
      return;
    }

    const again = bell.definition.until_done;
    const over = this.#over(ring);
    if (!again) this.#change(id, { ...facts, status: "done", finished_at: now });
    else if (over) this.#change(id, { ...facts, status: over, finished_at: now });
    else this.#change(id, { ...facts, status: "waiting", next_at: now + again.every });

    const { done, snooze } = (typeof reply === "object" && reply !== null ? reply : {}) as Record<
      string,
      unknown
    >;
    if (done === true) this.done(id);
    else if (typeof snooze === "string" && !over) {
      try {
        this.snooze(id, snooze);
      } catch (error) {
        this.#change(id, { last_error: `the agent asked to snooze, but ${(error as Error).message}` });
      }
    }
  }

  #failed(id: string, reason: string): void {
    const ring = this.#store.ring(id);
    const bell = ring && this.#store.bell(ring.bell);
    if (!ring || !bell) return;
    const now = this.#now();
    if (ring.status !== "delivering") {
      this.#change(id, { last_error: reason });
      return;
    }
    if (this.#closing) {
      this.#change(id, { status: "pending", next_at: now });
      return;
    }
    const failures = ring.failures + 1;
    const facts = { failures, last_error: reason };
    const over = this.#over(ring);
    if (over) this.#change(id, { ...facts, status: over, finished_at: now });
    else if (failures > bell.definition.retries)
      this.#change(id, { ...facts, status: "failed", finished_at: now });
    else {
      const wait = WAITS[Math.min(failures, WAITS.length) - 1]!;
      this.#change(id, { ...facts, status: "pending", next_at: now + wait });
    }
  }

  /** Why a ring should not be called again, if its bell went on without it during the call. */
  #over(ring: RingRow): "superseded" | "cancelled" | null {
    if (this.#calls.get(ring.bell)?.cancelled) return "cancelled";
    return this.#store.hasNewerRing(ring.id) ? "superseded" : null;
  }

  #cancelRings(bell: string, now: number): void {
    this.#store.endRings(bell, "cancelled", now);
    const call = this.#calls.get(bell);
    if (call) call.cancelled = true;
  }

  #wake(ranAt = Number.NEGATIVE_INFINITY): void {
    if (!this.#started || this.#closing) return;
    clearTimeout(this.#timer);
    const next = this.#store.nextMoment();
    if (next === null) {
      // Nothing to wait for, but a program that only listens for rings must stay alive.
      this.#timer = setTimeout(() => this.#wake(), HOUR);
      return;
    }
    const left = next - this.#now();
    // What was due at the last tick and still is waits for a call to end, which wakes it up.
    // What came due since then rings now: timers may fire a moment early.
    // Timers stand still while a computer sleeps, so none is longer than `checkEvery`.
    const wait = next <= ranAt ? this.#checkEvery : Math.min(Math.max(left, 0), this.#checkEvery);
    this.#timer = setTimeout(() => {
      const now = this.#now();
      try {
        this.tick();
      } finally {
        this.#wake(now);
      }
    }, wait);
  }
}

function showBell({ definition: d, ...bell }: BellRow): Bell {
  const { at, every, cron, timezone, until, only } = d.schedule;
  let call = d.call;
  if ("url" in call && call.headers) {
    call = {
      ...call,
      headers: Object.fromEntries(Object.keys(call.headers).map((name) => [name, HIDDEN])),
    };
  }
  return {
    id: bell.id,
    name: d.name,
    tags: d.tags,
    status: bell.status,
    ...(at !== undefined && { at: iso(at)! }),
    ...(every !== undefined && { every: formatDuration(every) }),
    ...(cron !== undefined && { cron }),
    timezone,
    ...(until !== undefined && { until: iso(until)! }),
    ...(only && { only }),
    call,
    payload: d.payload,
    missed: d.missed,
    retries: d.retries,
    timeout: formatDuration(d.timeout),
    ...(d.until_done && {
      until_done: { every: formatDuration(d.until_done.every), times: d.until_done.times },
    }),
    next_ring_at: iso(bell.next_at),
    ...(bell.moved_from !== null && { moved_from: iso(bell.moved_from)! }),
    last_ring_at: iso(bell.last_at),
    created_at: iso(bell.created_at)!,
    updated_at: iso(bell.updated_at)!,
  };
}

function showRing(ring: RingRow): Ring {
  return {
    id: ring.id,
    bell: ring.bell,
    status: ring.status,
    due_at: iso(ring.due_at)!,
    missed_times: ring.missed_times,
    next_try_at: iso(ring.next_at),
    attempts: ring.attempts,
    deliveries: ring.deliveries,
    last_error: ring.last_error,
    delivered_at: iso(ring.delivered_at),
    finished_at: iso(ring.finished_at),
    created_at: iso(ring.created_at)!,
  };
}
