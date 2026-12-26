import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { WakeBellError } from "./errors.ts";
import type { BellStatus, RingStatus } from "./types.ts";
import type { Definition } from "./validate.ts";

export interface BellRow {
  id: string;
  status: BellStatus;
  next_at: number | null;
  /** The time the next ring had before it was moved. */
  moved_from: number | null;
  last_at: number | null;
  definition: Definition;
  created_at: number;
  updated_at: number;
}

export interface RingRow {
  id: string;
  bell: string;
  status: RingStatus;
  due_at: number;
  missed_times: number;
  next_at: number | null;
  attempts: number;
  /** Failed calls in a row. */
  failures: number;
  deliveries: number;
  /** Deliveries since the ring began or was last snoozed. */
  round: number;
  last_error: string | null;
  delivered_at: number | null;
  finished_at: number | null;
  created_at: number;
}

const VERSION = 1;
const SCHEMA = `
  CREATE TABLE bells (
    id TEXT PRIMARY KEY,
    status TEXT NOT NULL,
    next_at INTEGER,
    moved_from INTEGER,
    last_at INTEGER,
    definition TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE INDEX bells_next ON bells (next_at) WHERE next_at IS NOT NULL;

  CREATE TABLE rings (
    number INTEGER PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    bell TEXT NOT NULL REFERENCES bells (id) ON DELETE CASCADE,
    status TEXT NOT NULL,
    due_at INTEGER NOT NULL,
    missed_times INTEGER NOT NULL,
    next_at INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    failures INTEGER NOT NULL DEFAULT 0,
    deliveries INTEGER NOT NULL DEFAULT 0,
    round INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    delivered_at INTEGER,
    finished_at INTEGER,
    created_at INTEGER NOT NULL,
    UNIQUE (bell, due_at)
  ) STRICT;
  CREATE INDEX rings_next ON rings (next_at) WHERE next_at IS NOT NULL;

  PRAGMA user_version = ${VERSION};
`;

type Value = string | number | null;

/** The SQLite file. It knows rows, not rules: those are in `wakebell.ts`. */
export class Store {
  readonly #db: DatabaseSync;
  readonly #statements = new Map<string, StatementSync>();

  constructor(file: string) {
    if (file !== ":memory:") {
      const path = resolve(file);
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      // Payloads and header values are private: only this user of the computer reads the file.
      closeSync(openSync(path, "a", 0o600));
      chmodSync(path, 0o600);
    }
    this.#db = new DatabaseSync(file);
    try {
      // One process owns the file: two of them would ring every bell twice.
      this.#db.exec("PRAGMA locking_mode = EXCLUSIVE; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;");
      this.#db.exec("PRAGMA foreign_keys = ON; BEGIN EXCLUSIVE; COMMIT;");
      const version = Number(this.#db.prepare("PRAGMA user_version").get()?.user_version);
      if (version > VERSION) {
        throw new WakeBellError("conflict", `${file} was written by a newer Wake Bell; update this one`);
      }
      if (version === 0) this.transaction(() => this.#db.exec(SCHEMA));
    } catch (error) {
      this.#db.close();
      if ((error as { errcode?: number }).errcode === 5) {
        throw new WakeBellError("in_use", `${file} is in use by another Wake Bell`);
      }
      throw error;
    }
  }

  close(): void {
    this.#db.close();
  }

  transaction<T>(work: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Only plain `?` in the queries: Node 22.13 cannot fill numbered ones, such as `?1`. */
  #sql(sql: string): StatementSync {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #bells(where: string, ...values: Value[]): BellRow[] {
    return this.#sql(`SELECT * FROM bells ${where}`)
      .all(...values)
      .map((row) => ({ ...row, definition: JSON.parse(String(row.definition)) }) as BellRow);
  }

  #rings(where: string, ...values: Value[]): RingRow[] {
    return this.#sql(`SELECT * FROM rings ${where}`).all(...values) as unknown as RingRow[];
  }

  bell(id: string): BellRow | undefined {
    return this.#bells("WHERE id = ?", id)[0];
  }

  bells(status?: BellStatus): BellRow[] {
    const order = "ORDER BY next_at IS NULL, next_at, created_at, id";
    return status ? this.#bells(`WHERE status = ? ${order}`, status) : this.#bells(order);
  }

  dueBells(now: number): BellRow[] {
    return this.#bells("WHERE next_at <= ? ORDER BY next_at LIMIT 100", now);
  }

  saveBell(bell: BellRow): void {
    this.#sql(
      `INSERT INTO bells (id, status, next_at, moved_from, last_at, definition, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO UPDATE SET status = excluded.status, next_at = excluded.next_at,
         moved_from = excluded.moved_from, last_at = excluded.last_at, definition = excluded.definition,
         updated_at = excluded.updated_at`,
    ).run(
      bell.id,
      bell.status,
      bell.next_at,
      bell.moved_from,
      bell.last_at,
      JSON.stringify(bell.definition),
      bell.created_at,
      bell.updated_at,
    );
  }

  removeBell(id: string): boolean {
    return Number(this.#sql("DELETE FROM bells WHERE id = ?").run(id).changes) > 0;
  }

  /** Bells with nothing left to ring since `before`, and their rings. */
  forgetFinished(before: number): void {
    this.#sql(
      `DELETE FROM bells WHERE status = 'finished' AND updated_at < ?
       AND NOT EXISTS (SELECT 1 FROM rings WHERE bell = bells.id AND finished_at IS NULL)`,
    ).run(before);
  }

  ring(id: string): RingRow | undefined {
    return this.#rings("WHERE id = ?", id)[0];
  }

  ringAt(bell: string, due: number): RingRow | undefined {
    return this.#rings("WHERE bell = ? AND due_at = ?", bell, due)[0];
  }

  /** The latest first. */
  rings(filter: { bell?: string; status?: RingStatus; limit: number }): RingRow[] {
    const bell = filter.bell ?? null;
    const status = filter.status ?? null;
    return this.#rings(
      "WHERE (? IS NULL OR bell = ?) AND (? IS NULL OR status = ?) ORDER BY number DESC LIMIT ?",
      bell,
      bell,
      status,
      status,
      filter.limit,
    );
  }

  dueRings(now: number, limit: number): RingRow[] {
    return this.#rings("WHERE next_at <= ? ORDER BY next_at, number LIMIT ?", now, limit);
  }

  /** Rings to be called again in a period, unless the bell rings before and takes their place. */
  comingRings(from: number, to: number, limit: number): RingRow[] {
    return this.#rings(
      `WHERE next_at >= ? AND next_at < ?
       AND next_at < coalesce((SELECT next_at FROM bells WHERE id = rings.bell), next_at + 1)
       ORDER BY next_at, number LIMIT ?`,
      from,
      to,
      limit,
    );
  }

  addRing(
    ring: Pick<
      RingRow,
      "id" | "bell" | "status" | "due_at" | "missed_times" | "next_at" | "created_at" | "finished_at"
    >,
  ): void {
    this.#sql(
      `INSERT INTO rings (id, bell, status, due_at, missed_times, next_at, created_at, finished_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      ring.id,
      ring.bell,
      ring.status,
      ring.due_at,
      ring.missed_times,
      ring.next_at,
      ring.created_at,
      ring.finished_at,
    );
  }

  /** The times of a bell that wait to be told to the agent for the first time. */
  untoldTimes(bell: string): number {
    const row = this.#sql(
      `SELECT coalesce(sum(missed_times + 1), 0) AS times FROM rings
       WHERE bell = ? AND status = 'pending' AND deliveries = 0`,
    ).get(bell);
    return Number(row!.times);
  }

  updateRing(id: string, change: Partial<Omit<RingRow, "id" | "bell">>): void {
    const fields = Object.keys(change);
    this.#sql(`UPDATE rings SET ${fields.map((f) => `${f} = ?`).join(", ")} WHERE id = ?`).run(
      ...(Object.values(change) as Value[]),
      id,
    );
  }

  /** Ends the rings of a bell that are not being delivered at this moment. */
  endRings(bell: string, status: RingStatus, now: number): void {
    this.#sql(
      `UPDATE rings SET status = ?, next_at = NULL, finished_at = ?
       WHERE bell = ? AND status IN ('pending', 'waiting')`,
    ).run(status, now, bell);
  }

  hasNewerRing(ring: string): boolean {
    return (
      this.#sql(
        `SELECT 1 FROM rings AS newer JOIN rings AS this ON this.id = ?
         WHERE newer.bell = this.bell AND newer.number > this.number AND newer.status <> 'skipped' LIMIT 1`,
      ).get(ring) !== undefined
    );
  }

  forgetRings(bell: string, keep: number): void {
    this.#sql(
      `DELETE FROM rings WHERE bell = ? AND finished_at IS NOT NULL AND number <= (
         SELECT number FROM rings WHERE bell = ? ORDER BY number DESC LIMIT 1 OFFSET ?)`,
    ).run(bell, bell, keep);
  }

  /** Rings whose call was cut by a crash or a power failure go back to the queue. */
  recover(now: number): void {
    this.#sql(
      `UPDATE rings SET status = 'cancelled', finished_at = ? WHERE status = 'delivering'
       AND bell IN (SELECT id FROM bells WHERE status = 'paused')`,
    ).run(now);
    this.#sql("UPDATE rings SET status = 'pending', next_at = ? WHERE status = 'delivering'").run(now);
  }

  /** The first moment with something to do. */
  nextMoment(): number | null {
    const row = this.#sql(
      "SELECT min((SELECT min(next_at) FROM bells), (SELECT min(next_at) FROM rings)) AS both_next, " +
        "(SELECT min(next_at) FROM bells) AS bell_next, (SELECT min(next_at) FROM rings) AS ring_next",
    ).get() as { both_next: number | null; bell_next: number | null; ring_next: number | null };
    return row.both_next ?? row.bell_next ?? row.ring_next;
  }
}
