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
- `test` runs the package's tests in Node: the replica, the hub, links,
  holder and tabs over fakes, and the React bindings.
- `verify:examples` packs the tarball, installs it in a copy of
  [examples/](examples/README.md) outside the repository, builds both
  examples and runs them against local Durable Objects, in Chromium unless
  `--browser webkit`, `firefox` or `all` says otherwise.

Three more, for a change that touches what they cover:

```sh
pnpm test:workers
```

```sh
pnpm test:browser
```

```sh
pnpm test:two-builds
```

- `test:workers` runs the server's tests in workerd, against real Durable
  Object storage.
- `test:browser` runs the workers in real browsers against a fake object:
  the shared worker, Web Locks, the private file system, hand-over, later
  visits and the fallbacks. `--chromium`, `--webkit` or `--firefox` picks
  one.
- `test:two-builds` serves two builds of the harness in turn, with tabs of
  both open: a deploy and a rollback.

The browser checks need Playwright's browsers:
`pnpm exec playwright install chromium webkit firefox`.

CI runs all of them on every pull request, the browser ones in Chromium,
WebKit and Firefox.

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
