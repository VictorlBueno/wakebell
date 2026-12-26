# How it works

Wake Bell has two words. A **bell** is what an agent sets: a time, who to call, and a payload. A **ring** is one occasion of it.

## The loop

1. Sleep until the next bell or ring is due, but never longer than `--check-every` (one minute). Timers stand still while a computer sleeps, so a single long one would ring late.
2. For each bell that is due, write a ring and the bell's next time **in the same transaction**. A crash in between can neither lose an occasion nor repeat one.
3. Call the agent for each ring that is due: at most eight calls at a time, and one per bell.
4. Write down how it ended, and go back to 1.

There is no AI and no polling of the agent anywhere in it.

## The life of a ring

```mermaid
stateDiagram-v2
    [*] --> pending: the time came
    pending --> delivering: calls the agent
    delivering --> done: received
    delivering --> pending: not reached, tries later
    delivering --> failed: no retries left
    delivering --> waiting: received, with until_done
    waiting --> done: the agent said done
    waiting --> delivering: reminds it
    waiting --> unanswered: no reminders left
```

It may also end as:

- `superseded`: the bell rang again before this ring was over. The new one takes its place and, if the agent never heard of the old one, counts it in `missed_times`.
- `cancelled`: the bell was paused or got another time.
- `skipped`: it was missed, and the bell has `missed: "skip"`.

`done` and `snooze` work in the middle of a call too. A snoozed ring starts its reminders and tries over.

## When the agent cannot be reached

An answer outside `2xx`, no answer within `timeout`, or a command that ends with an error all count as "not reached". Wake Bell tries again after 5 s, 15 s, 30 s, 1 min, 5 min, 15 min, 30 min, 1 h, 2 h and 2 h. Redirects are not followed.

## Times

- `every` counts from the moment the bell was set, so it does not drift when a call is slow.
- `cron` has five fields and follows the wall clock of its time zone. On the night the clock goes forward, a daily time that does not exist rings right after the gap. On the night it goes back, a time that happens twice rings once.
- `only.between` includes the first time and not the second, and may cross midnight. The weekday is that of the ring itself: with `mon` and `22:00-02:00`, Monday at 01:00 counts and Tuesday at 01:00 does not.
- `only` limits the times of the bell. A ring that comes late, a second try and a reminder may fall outside of it: the agent sees `late` and decides. With `missed: "skip"`, nothing comes late after the computer was off.
- A skipped ring leaves no record. A moved one keeps its place in the count: the ones after it stay as they were.
- A bell without a `timezone` keeps the one the computer had when it was set.

## The file

Everything is in `~/.wakebell/wakebell.db`, a SQLite file with two tables. One Wake Bell owns it at a time: a second one stops with an error, because two would ring everything twice. It keeps the last 100 rings of each bell, and forgets a finished bell after 30 days.

To back it up, stop Wake Bell and copy the folder.

## The code

| File                          | Role                                               |
| ----------------------------- | -------------------------------------------------- |
| `src/wakebell.ts`             | The rules: what rings, when, and what happens next |
| `src/schedule.ts`             | Time only: from a schedule to its next ring        |
| `src/validate.ts`             | What an agent sends, checked                       |
| `src/store.ts`                | The SQLite file                                    |
| `src/call.ts`                 | Calls an address, a command or a function          |
| `src/server.ts`               | The HTTP API                                       |
| `src/client.ts`, `src/cli.ts` | Talk to that API                                   |
