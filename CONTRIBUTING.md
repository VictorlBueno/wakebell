# Contributing

Thank you for helping. For a bug or a small fix, go ahead with a pull request. For a new feature, open an issue first, so that nobody works in vain.

## Set up

You need Node.js 22.18 or newer, which runs the TypeScript files as they are.

```sh
git clone https://github.com/VictorlBueno/wakebell.git
cd wakebell
npm install
npm test          # a few seconds
npm run dev       # starts Wake Bell from the source
npm run check     # all that CI runs: lint, types, tests and build
npm run format    # fixes the format
```

Use another folder while you develop, so that your own bells stay out of it: `WAKEBELL_HOME=/tmp/wakebell npm run dev`.

[How it works](docs/how-it-works.md) explains the design and which file does what.

## What we look for

- **Small on purpose.** Wake Bell watches the clock and calls. What a ring means is up to the agent. No AI, and a new dependency needs a very good reason.
- **A test for each change in behavior.** Tests of time use the false clock in `test/helpers.ts`, never a real wait.
- **One place for each fact.** A route changes together with `openapi.json`; the tests compare them.
- **Plain words** in the code, the errors and the docs. An error says what to do about it.
- **No personal data** in tests, examples or logs.

Write commit messages in English and in the imperative: "Add", not "Added". Add a line to `CHANGELOG.md` when users will notice the change. By contributing you agree that your work is under the [MIT license](LICENSE).

## Releasing

For maintainers:

1. Move the "Unreleased" lines of `CHANGELOG.md` under the new version, and set it with `npm version <version> --no-git-tag-version`.
2. Merge, then push a tag such as `v0.2.0`. The release workflow checks everything, publishes to npm and creates the GitHub release.

The first time, the package must be published by hand, and this repository set as its [trusted publisher](https://docs.npmjs.com/trusted-publishers) on npm. From then on no npm password is stored here. Once it is on npm, change the install line of the README to `npm install -g wakebell`.
