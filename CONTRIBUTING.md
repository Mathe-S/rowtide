# Contributing

Rowtide is in beta and its API still moves. Open an issue before a large
change, so the design is agreed before the work.

[AGENTS.md](AGENTS.md) is the short form of this page, for people too: where things are,
which checks a change needs and which files go with it.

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

- `check` type-checks the TypeScript projects, one for each place the code runs
  in, and the import boundaries between the entries
  ([the table](README.md#the-entries)). Here the entries point to TypeScript, so there is
  nothing to build first; the package points them to `dist/`. It also compiles
  [test/types/](test/types/kit.ts): what the kit's types let through and what they don't.
  And it fails when a code block in a guide differs from its file, or a link between the
  guides leads nowhere.
- `test` runs the package's tests in Node: the replica, the hub, links,
  holder and tabs over fakes, the React bindings, and the kit. One file:
  `pnpm vitest run test/drizzle/kit.test.mjs`.
- `verify:examples` packs the tarball, installs it in a copy of
  [examples/](examples/README.md) outside the repository, builds them
  and runs them against local Durable Objects, in Chromium unless
  `--browser webkit`, `firefox` or `all` says otherwise. It also makes an application with
  `rowtide init` from that tarball and runs its test.

Four more, for a change that touches what they cover:

```sh
pnpm sim
```

```sh
pnpm test:workers
```

```sh
pnpm test:browser
```

```sh
pnpm test:two-builds
```

- `sim` runs the engine under a simulated clock and network
  ([below](#the-simulation)).
- `test:workers` runs the server's tests in workerd, against real Durable
  Object storage, and replays simulated runs there.
- `test:browser` runs the workers in real browsers against a fake object:
  the shared worker, Web Locks, the private file system, hand-over, later
  visits, more replicas than WebKit on macOS has files for, and the fallbacks.
  `--chromium`, `--webkit` or `--firefox` picks one.
- `test:two-builds` serves two builds of the harness in turn, with tabs of
  both open: a deploy and a rollback, and which build has the replicas. It
  runs twice: with two builds of this source, and with the release before
  as the older one. A third run's deploy only adds a migration, so tabs of
  both builds share one shared worker.

The browser checks need Playwright's browsers:
`pnpm exec playwright install chromium webkit firefox`.

CI runs all of them on every pull request, the browser ones in Chromium,
WebKit and Firefox, and packs the tarball (`pnpm pack:candidate`). A nightly run simulates for an hour on new seeds.

## The simulation

[test/simulation/](test/simulation/) runs the real hub, links, replicas and
server code in one process, under a clock, timers, random IDs and a network
of its own: they stand in for the globals, so the engine's source knows
nothing of it. A seed decides who writes what, and which faults happen:
dropped and silent connections, closed tabs and browsers, failing disks, a browser that
gives few files, messages too large to send, a server that sleeps, is pruned, wiped or
restored, or whose storage refuses everything for a while, expired tokens, changed
roles. In some runs the server or a page is of the release before
(`rowtide-0.2` in `package.json`), and a deploy or a rollback comes in the
middle. In some the application itself has a next release with another schema,
and writes wait across it; in half of those, tabs of both releases share one
hub, with several objects that the deploy reaches one after the other. It checks
that:

- a replica that says it is current holds exactly the rows its person may
  see at that version;
- no message carries a row to a person who may not see it;
- a write runs once, or ended refused or expired, and someone was told which; none
  ends because the storage refused;
- no write goes to a server of another schema than it was made for;
- a write never runs in another life of the object than it was made in;
- no tab of the newest release is told to reload;
- the replicas go from tab to tab no more often than tabs and objects change;
- when the faults stop, everything becomes current.

A failure prints its seed and the shortest steps that still show it, and
saves them. Run it again while you look for the cause:

```sh
pnpm sim --seed 223
```

Fix it with a named test of its own beside the code, not with the seed
alone: a change to the simulation gives every seed another run.

`pnpm sim --mutants` puts known faults into the engine, one at a time
([mutants.mjs](test/simulation/mutants.mjs)), and expects each to be caught.
Add one with a rule the simulation should guard. When a change moves a
mutant's seed, the command finds the new one and says which.

`pnpm test:workers` puts simulated runs to a real Durable Object, asleep and
awake, and compares every message (`TRACES=1000` for more than 100). That is
what shows the simulated server to be a true one.
It also asks the kit's object 300 random queries for each role, and compares
each answer with that person's own replica (`QUERIES=5000`, and `SEED=1000` for others).

## Benchmarks

```sh
pnpm bench --out new.json
```

[test/bench/](test/bench/) times the engine itself in one Node process: a
replica of 1,000 to 100,000 rows, a rebase, catch-ups, and one change to as
many as 1,000 sockets. It also gives the size of each entry. There is no
network, disk or browser in it, so the numbers tell whether a change made
the engine slower, not how long a person waits. `--compare old.json` names
what is 20% slower. A pull request is compared with its base branch in CI;
the result is a note in the job's summary, not a failure.

`pnpm bench:browser` measures what a person waits, in Chromium with a saved
replica and a local Durable Object. [The benchmarks](docs/benchmarks.md) are
its numbers: measure again when a release changes them.

`pnpm live` asks a real server what these can't: billed rows, message and
memory limits, and a long run with real hubs, sockets and replicas. It
works without an account too ([test/live/](test/live/README.md)).

## Code in the guides

Every `ts` and `tsx` block in the README and `docs/` is a region of a file
that is type-checked: one under [examples/excerpts/](examples/excerpts/), or
an example itself, whole or in part. Change the file, not the block:

```sh
pnpm excerpts
```

```sh
pnpm excerpts:types
```

- `excerpts` writes each block from its region. `pnpm check` fails when a
  block differs from its region, or when a `ts` block names no region.
- `excerpts:types` type-checks the excerpt files against `src/`.
  `verify:examples` checks them again against the packed tarball.

The line before a block names its region
(`<!-- excerpt: examples/excerpts/worker/writes.ts#receipt -->`), or a whole file
(`<!-- excerpt: examples/notes/worker.ts -->`). Code of the kit under `src/` isn't
shown in guides: write a file in `examples/excerpts/` that uses it.
[scripts/excerpts.mjs](scripts/excerpts.mjs) says how regions are marked and
how to hide lines that must compile but aren't shown.

## What a change needs

- A test that fails without it, for a fix or a changed rule. Test what a
  caller sees, not how the code is laid out.
- An entry in [CHANGELOG.md](CHANGELOG.md) when a caller can notice it, under
  `## Unreleased` at the top. Add that heading when the top one is a version: that one is out.
- A new or changed public name in [docs/api.md](docs/api.md), which a test compares with
  the code.
- The guide in [docs/](docs/) updated when behaviour changes.
- No new runtime dependency without discussion. `core` has none. Only files
  under `src/drizzle/` may import `drizzle-orm`.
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
