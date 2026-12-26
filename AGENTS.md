# For AI agents working on this code

Read [CONTRIBUTING.md](CONTRIBUTING.md) and [docs/how-it-works.md](docs/how-it-works.md) first. In short:

- `npm run check` must pass before you say a change is done.
- Rules live in `src/wakebell.ts`, time in `src/schedule.ts`, SQL in `src/store.ts`. Keep them apart.
- A ring and its bell's next time are written in one transaction. Never split it.
- Change a route in `src/server.ts` and `openapi.json` together.
- Tests of time use `setUp` from `test/helpers.ts`. Never wait on the real clock to test a rule.
- Imports end in `.ts`, and the code must run without a build: no `enum`, no parameter properties.
- Never log a payload, a key or a header value.
- Do not publish, tag or push unless you were asked to.
