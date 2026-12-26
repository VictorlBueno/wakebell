<h1 align="center">
  <img src="https://raw.githubusercontent.com/VictorlBueno/wakebell/main/docs/images/banner.png" alt="Wake Bell: a local alarm clock for AI agents" width="800">
</h1>

**Scheduler for Agents.** A local alarm clock for AI agents: they set the time, Wake Bell calls them back when it's due. No AI inside, no tokens spent waiting.

[![CI](https://github.com/VictorlBueno/wakebell/actions/workflows/ci.yml/badge.svg)](https://github.com/VictorlBueno/wakebell/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/wakebell)](https://www.npmjs.com/package/wakebell)
[![Downloads](https://img.shields.io/npm/dm/wakebell)](https://www.npmjs.com/package/wakebell)
[![1 dependency](https://img.shields.io/badge/dependencies-1-brightgreen.svg)](package.json)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node 22.13+](https://img.shields.io/badge/node-%E2%89%A5%2022.13-brightgreen.svg)](package.json)

An agent only thinks when something wakes it up. "Remind me in ten minutes", "check the deploy every hour" and "send the report on weekdays at nine" all need someone to watch the clock. Wake Bell is that someone, and nothing else: it runs on your computer, keeps the agenda in one SQLite file, and calls your agent at the right time.

```mermaid
sequenceDiagram
    participant A as Your agent
    participant W as Wake Bell
    A->>W: Call me in 10 minutes, with this payload
    Note over A: Asleep. No tokens spent.
    Note over W: Watches the clock
    W->>A: It's time. Here is your payload
    Note over A: Wakes up and works
```

- **Works with any agent.** A local HTTP API and a command line. Call an address, a command, or a function in your own program.
- **Does not lose a ring.** Bells survive crashes, restarts and a sleeping laptop. If the agent is off, Wake Bell tries again for about six hours.
- **A whole agenda.** Agents see what is to come, change one field, skip or move only the next ring, and find bells by name or tag.
- **Rings until it is done.** For what matters, it calls again until the agent says it was dealt with.
- **Private.** It only answers your own computer, asks for a key, signs every call it makes, and sends no telemetry.
- **Small.** TypeScript, one dependency.

## Quick start

You need [Node.js](https://nodejs.org) 22.13 or newer.

```sh
npm install -g wakebell
```

Open three terminals:

```sh
wakebell start          # 1. the clock
wakebell listen         # 2. a pretend agent that prints its calls
```

```sh
# 3. set a bell
wakebell add "Stretch" --in 10s --url http://127.0.0.1:3000/ring --payload '{"task":"stretch"}'
```

Ten seconds later the second terminal shows the ring, on one line. Here it is with line breaks:

```json
{
  "ring": "ring_5f0c2a9be1d34870",
  "bell": "bell_91c7d2e04ab35f68",
  "name": "Stretch",
  "due_at": "2027-01-31T12:00:10.000Z",
  "late": false,
  "missed_times": 0,
  "reminder": 0,
  "payload": { "task": "stretch" }
}
```

To keep it on all the time, see [Run at startup](docs/run-at-startup.md).

## Set a bell

From the command line:

```sh
wakebell add "Morning report" --cron "0 9 * * 1-5" --timezone Europe/Lisbon --url http://127.0.0.1:3000/ring
wakebell add "Check the deploy" --every 1h --between 08:00-22:00 --url http://127.0.0.1:3000/ring
wakebell add "Take the medicine" --at 2027-01-31T20:00 --until-done 10m:5 --url http://127.0.0.1:3000/ring
```

Or over HTTP, from any language:

```sh
curl -X PUT http://127.0.0.1:2355/v1/bells/morning-report \
  -H "Authorization: Bearer $(wakebell token)" \
  -H "Content-Type: application/json" \
  -d '{
    "name": "Morning report",
    "cron": "0 9 * * 1-5",
    "timezone": "Europe/Lisbon",
    "call": { "url": "http://127.0.0.1:3000/ring" },
    "payload": { "task": "morning-report" }
  }'
```

`PUT` with your own id is safe to repeat every time the agent starts: while the time stays the same, so does the next ring.

| Field                         | What it does                                                                                  |
| ----------------------------- | --------------------------------------------------------------------------------------------- |
| `at`, `in`, `every` or `cron` | When it rings. Exactly one of them.                                                           |
| `call`                        | Who is called: `{ "url", "headers" }` or `{ "command", "cwd" }`.                              |
| `payload`                     | Any JSON up to 64 KB, handed back as it came.                                                 |
| `name`                        | For people to read.                                                                           |
| `tags`                        | Labels to find it by, such as `["health"]`.                                                   |
| `timezone`                    | IANA name, for `cron`, `only` and times without an offset. Default: the computer's.           |
| `until`                       | A repeating bell ends here.                                                                   |
| `only`                        | Days and hours of a repeating bell: `{ "weekdays": ["mon"], "between": ["08:00", "22:00"] }`. |
| `until_done`                  | `{ "every": "10m", "times": 5 }`: calls again until the agent says it is done.                |
| `missed`                      | `ring` (default) rings once, late, when Wake Bell was off at the time. `skip` does not.       |
| `retries`                     | Tries after the first when the agent cannot be reached. Default: 10, about six hours.         |
| `timeout`                     | How long one call may take. Default: `30s`, or `10m` for a command.                           |

## Keep the agenda

```sh
wakebell agenda                                      # what is to come in the next day
wakebell agenda --from 2027-02-01 --to 2027-02-08    # or in any period
wakebell list --tag health                           # find bells by --name, --tag or --status

wakebell change deploy --every 2h --between 09:00-18:00    # only what you write changes
wakebell skip morning-report                         # not tomorrow; the day after, as always
wakebell skip morning-report --until 2027-02-15      # vacation
wakebell move morning-report 2027-02-01T10:30        # later, this time only
```

Agents do the same over HTTP, with `GET /v1/agenda`, `PATCH /v1/bells/{id}`, and `POST` to `/v1/bells/{id}/skip` or `/move`. Every route is in the [API guide](docs/api.md) and in [openapi.json](openapi.json), which a running Wake Bell also serves at `/openapi.json`.

## Answer a ring

Any `2xx` answer means "received". **Answer first and work after**: an agent that takes longer than `timeout` looks like one that is off, and is called again.

```ts
import { verify } from "wakebell";

// `body` is the text as it arrived, `secret` is the output of `wakebell secret`
if (!verify(secret, request.headers, body)) return response.writeHead(401).end();
response.writeHead(202).end();
wakeUp(JSON.parse(body));
```

Calls are signed as [Standard Webhooks](https://www.standardwebhooks.com) describes, so its libraries for other languages work too.

With `until_done`, the agent ends the reminders in either way:

- in the answer itself: `{ "done": true }`, or `{ "snooze": "30m" }` to be called later;
- at any time: `POST /v1/rings/{id}/done` or `/snooze`, or `wakebell done <ring>`.

Complete agents to copy: [Node.js](examples/agent.ts) and [Python](examples/agent.py), with nothing to install.

## Wake up a command

Some agents have no address: they are a command that runs and ends. Start Wake Bell with `--allow-commands` and put the command after `--`:

```sh
wakebell start --allow-commands
wakebell add "Check the deploy" --in 30m --payload '{"service":"api"}' -- \
  claude -p "Wake Bell rang. The ring is in the input: do what its payload asks."
```

The command gets the ring as JSON on its standard input, and its id in `WAKEBELL_RING_ID`. On Windows, a program installed as a `.cmd` file needs `cmd /c` before it. Commands are off by default because whoever holds the key could then run any program as you.

## Inside your own program

In Node.js you can skip the server:

```ts
import { WakeBell } from "wakebell";

const bells = new WakeBell({
  file: "./bells.db",
  handlers: { agent: async (ring) => wakeUp(ring.payload) },
}).start();

bells.add({ in: "10m", call: { handler: "agent" }, payload: { task: "stretch" } });
```

`WakeBellClient`, from `wakebell/client`, has the same methods for a Wake Bell that runs elsewhere.

## Teach your agent

Put this in your agent's instructions, such as `AGENTS.md` or `CLAUDE.md`, and change the address:

```md
You can wake yourself up later with Wake Bell, a local scheduler.

- Once: `wakebell add "<name>" --in 10m --url http://127.0.0.1:3000/ring --payload '<json>'`
- Again and again: use `--every 2h` or `--cron "0 9 * * 1-5"` in place of `--in`.
- Put in the payload all you need to know when you wake up: you will not remember this conversation.
- Only at some hours or days: add `--between 08:00-22:00` or `--weekdays mon,tue`.
- `wakebell list` shows your bells, and `wakebell agenda` what is to come. Look before you set a new one.
- `wakebell change <id>` changes only the options you write. `wakebell skip <id>` and `wakebell move <id> <time>`
  touch only the next ring. `wakebell remove <id>` removes the bell.
- A ring with `late: true` came after its time. `missed_times` says how many earlier ones it stands for.
- Never wait or poll in a loop. Set a bell and stop.
```

## What it promises, and what it does not

- **At least once.** A ring may come twice: if the agent works but its answer gets lost, Wake Bell cannot know. The `ring` id stays the same, so ignore one you already dealt with.
- **One at a time.** A bell never has two calls going on. What comes due in the meantime becomes one ring, the latest.
- **Late, not lost.** After the computer was off or asleep, every bell that came due rings, marked `late`. Many missed rings of the same bell become a single one, the latest, and `missed_times` counts the others.
- **On time while the computer is awake.** Wake Bell sleeps until the next ring and looks at the clock at least once a minute. After the computer itself wakes up, a missed ring may take that minute to come (`--check-every` changes it).
- **It does not wake up a computer** that is off or asleep.
- **One computer.** It is not a job queue for a cluster.

More in [How it works](docs/how-it-works.md).

## Security

By default Wake Bell only listens on `127.0.0.1`, and every request needs the key that `wakebell token` prints. Keys and bells are in `~/.wakebell`, readable only by your user and **not encrypted**: do not put passwords in a payload. Read [SECURITY.md](SECURITY.md) before you open it to other computers or allow commands.

## Contributing

Bug reports, ideas and pull requests are welcome: start with [CONTRIBUTING.md](CONTRIBUTING.md). What may come next:

- Tell someone when a ring fails for good.
- Let agents without an address wait for rings over one open connection.
- A thin MCP server, for agents that prefer tools to HTTP.
- A check in code before calling, so that the agent only wakes up when something changed.

## License

[MIT](LICENSE)
