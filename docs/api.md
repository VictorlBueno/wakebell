# API guide

The base address is `http://127.0.0.1:2355`. The full description, for people and tools, is [openapi.json](../openapi.json).

Every `/v1` request needs the key that `wakebell token` prints:

```
Authorization: Bearer wb_...
```

| Request                      | What it does                                                                              |
| ---------------------------- | ----------------------------------------------------------------------------------------- |
| `POST /v1/bells`             | Set a new bell                                                                            |
| `PUT /v1/bells/{id}`         | Set a bell with your own id, new or not                                                   |
| `PATCH /v1/bells/{id}`       | Change only some fields                                                                   |
| `GET /v1/bells`              | List them, the next to ring first. `?status=`, `?name=` (a part of it), `?tag=`           |
| `GET /v1/bells/{id}`         | Read one                                                                                  |
| `DELETE /v1/bells/{id}`      | Remove it, with the history of its rings                                                  |
| `POST /v1/bells/{id}/pause`  | Silence it                                                                                |
| `POST /v1/bells/{id}/resume` | Ring again from now on                                                                    |
| `POST /v1/bells/{id}/skip`   | Leave out the next ring, or all before a time: `{ "until": "2027-02-15" }`                |
| `POST /v1/bells/{id}/move`   | Give only the next ring another time: `{ "to": "2027-02-01T10:30" }`                      |
| `GET /v1/agenda`             | What is to come in a period. `?from=`, `?to=`, `?timezone=`, `?limit=` (100, at most 500) |
| `POST /v1/bells/{id}/ring`   | Ring now, to try it                                                                       |
| `GET /v1/rings`              | List rings, the latest first. `?bell=`, `?status=`, `?limit=` (50, at most 500)           |
| `GET /v1/rings/{id}`         | Read one                                                                                  |
| `POST /v1/rings/{id}/done`   | It was dealt with: no more reminders or tries                                             |
| `POST /v1/rings/{id}/snooze` | Call again later: `{ "for": "10m" }`                                                      |
| `GET /health`                | `{ "status": "ok" }`, without a key                                                       |

The fields of a bell are in the [README](../README.md#set-a-bell). Durations look like `30s`, `10m`, `1h30m` or `2d`. Times are ISO 8601. Unknown fields are refused, in the body and after the `?`, so a typo never passes in silence.

## Change a bell

`PATCH` leaves alone what you do not send, and `null` clears a field:

```json
{ "every": "2h", "only": { "between": ["09:00", "18:00"] }, "payload": null }
```

- A new time takes the place of the old one, whatever its kind: `{ "in": "10m" }` turns a daily bell into one that rings once.
- `only`, `call` and `payload` are replaced whole.
- While the time stays the same, so does the next ring. A paused bell stays paused.
- Header values are shown as `(hidden)`. To change `call`, send the real ones again.

`PUT` replaces the whole bell: what you leave out goes back to the default.

`skip` and `move` are for repeating bells, and only touch the next ring. A moved ring must come before the one after it, and the bell shows its old time in `moved_from`. A bell that rings once can also be moved, but not skipped.

## Read the agenda

`GET /v1/agenda?from=2027-02-01&to=2027-02-08&timezone=Europe/Lisbon`

```json
{
  "from": "2027-02-01T00:00:00.000Z",
  "to": "2027-02-08T00:00:00.000Z",
  "calls": [
    { "at": "2027-02-01T09:00:00.000Z", "bell": "morning-report", "name": "Morning report", "ring": null }
  ],
  "more": false
}
```

It starts now and covers one day by default. `from` and `to` are times or days, and `to` is not included. In an address, write the `+` of an offset as `%2B`. `ring` is set when the call is about a ring that already happened: snoozed, not done yet, or not delivered. What already rang is in `/v1/rings`.

## Errors

```json
{ "error": { "code": "invalid", "message": "cron: write five fields ...", "field": "cron" } }
```

| Status | `code`         |                                                              |
| ------ | -------------- | ------------------------------------------------------------ |
| 400    | `invalid`      | `field` says what is wrong                                   |
| 401    | `unauthorized` | The key is missing or wrong                                  |
| 403    | `forbidden`    | Commands are off, or the request did not use a local address |
| 404    | `not_found`    |                                                              |
| 409    | `conflict`     | It cannot be done now, such as pausing a finished bell       |
| 413    | `too_large`    | The body has more than 256 KB                                |

## What the agent receives

A `POST` with the ring as JSON and these headers, besides the ones in `call.headers`:

| Header              |                                                                |
| ------------------- | -------------------------------------------------------------- |
| `webhook-id`        | The same for every try of one delivery. A reminder has another |
| `webhook-timestamp` | Seconds since 1970. Refuse one older than five minutes         |
| `webhook-signature` | `v1,` and the base64 HMAC-SHA256 of `{id}.{timestamp}.{body}`  |

The HMAC key is what comes after `whsec_` in `wakebell secret`, decoded from base64.

Three fields tell the agent what it missed:

- `late`: it rings more than a minute after its time.
- `missed_times`: how many earlier times of the same bell this ring stands for, because Wake Bell or the agent was off.
- `reminder`: how many times this same ring was already delivered.
