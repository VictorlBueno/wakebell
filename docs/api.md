# API guide

The base address is `http://127.0.0.1:2355`. The full description, for people and tools, is [openapi.json](../openapi.json).

Every `/v1` request needs the key that `wakebell token` prints:

```
Authorization: Bearer wb_...
```

| Request                      | What it does                                                                    |
| ---------------------------- | ------------------------------------------------------------------------------- |
| `POST /v1/bells`             | Set a new bell                                                                  |
| `PUT /v1/bells/{id}`         | Set a bell with your own id, new or not                                         |
| `GET /v1/bells`              | List them, the next to ring first. `?status=active`, `paused` or `finished`     |
| `GET /v1/bells/{id}`         | Read one                                                                        |
| `DELETE /v1/bells/{id}`      | Remove it, with the history of its rings                                        |
| `POST /v1/bells/{id}/pause`  | Silence it                                                                      |
| `POST /v1/bells/{id}/resume` | Ring again from now on                                                          |
| `POST /v1/bells/{id}/ring`   | Ring now, to try it                                                             |
| `GET /v1/rings`              | List rings, the latest first. `?bell=`, `?status=`, `?limit=` (50, at most 500) |
| `GET /v1/rings/{id}`         | Read one                                                                        |
| `POST /v1/rings/{id}/done`   | It was dealt with: no more reminders or tries                                   |
| `POST /v1/rings/{id}/snooze` | Call again later: `{ "for": "10m" }`                                            |
| `GET /health`                | `{ "status": "ok" }`, without a key                                             |

The fields of a bell are in the [README](../README.md#set-a-bell). Durations look like `30s`, `10m`, `1h30m` or `2d`. Times are ISO 8601. Unknown fields are refused, so a typo never passes in silence.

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
