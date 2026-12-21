# Contributing

Rowtide is in alpha and its API still moves. Open an issue before a large
change, so the design is agreed before the work.

## Set up

Node 24 or later and pnpm 10.

```sh
pnpm install --frozen-lockfile
```

## Check your change

```sh
pnpm check
```

```sh
pnpm test
```

```sh
pnpm verify:examples
```

- `check` type-checks the three TypeScript projects and the import
  boundaries between the entries ([the table](README.md)).
- `test` runs the package's tests in Node.
- `verify:examples` packs the tarball, installs it in a copy of
  [examples/](examples/README.md) outside the repository, builds both
  examples and runs them in Chromium against local Durable Objects. It
  needs Playwright's Chromium: `pnpm dlx playwright@1.64.1 install chromium`.

CI runs the same three on every pull request.

## What a change needs

- A test that fails without it, for a fix or a changed rule. Test what a
  caller sees, not how the code is laid out.
- An entry in [CHANGELOG.md](CHANGELOG.md) when a caller can notice it.
- The guide in [docs/](docs/) updated when behaviour changes.
- No new runtime dependency without discussion. `core` has none.
- The wire protocol, the replica's file format and the server's tables
  are compatibility surfaces ([limitations](docs/limitations.md)). A change
  to one says how old devices and old servers meet it.

Keep each layer's private helpers inside it. Import another layer only
through its entry (`../core/index.js`).

## Reporting a bug

Use a reproduction built on one of the examples, with made-up data. Never
paste real user data, tokens or production addresses into an issue.
Security problems go through [the security policy](SECURITY.md), not
issues.

## Licence

Contributions are accepted under the [Apache License 2.0](LICENSE), as
its section 5 says.
