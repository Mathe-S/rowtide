# Working on Rowtide

A sync engine: SQLite replicas in the browser, kept current from Cloudflare Durable
Objects. It is published as `@rowtide/sync`. For building an application *with* it, read
[skills/rowtide/SKILL.md](skills/rowtide/SKILL.md) instead.

```sh
pnpm install --frozen-lockfile
```

Node 24 or later, pnpm 10. There is nothing to build: inside the repository every entry
is TypeScript.

## Where things are

| Path | What it is |
| --- | --- |
| `src/core/` | The protocol, rules, scopes and the replica's side of methods. No platform globals. |
| `src/browser/` | Tab (`device-sync.ts`), hub (`hub.ts`), one object's connection (`object-link.ts`), holder and replica (`replica.ts`) |
| `src/cloudflare/` | Change log, visible rows, snapshots, receipts, sockets |
| `src/drizzle/` | The kit: `object.ts` describes, `cloudflare/` serves, `browser/` and `react/` are the page's side |
| `src/react/`, `src/tanstack-db/`, `src/inspector/`, `src/testing/` | Entries of their own |
| `test/` | Vitest in Node; `test/workers/` in workerd; `test/simulation/` made-up devices and faults; `test/browser/` real browsers; `test/types/` what must and must not compile |
| `examples/` | Applications that use the packed tarball. `examples/excerpts/` is the code in the guides. |
| `starter/`, `bin/` | What `rowtide init` makes: `starter/` with the code of `examples/notes/` and `examples/sign-in/` |
| `docs/`, `skills/` | The guides. They are in the npm package. |

How a read and a write travel: [docs/architecture.md](docs/architecture.md).

## Which checks

Always, in this order:

```sh
pnpm vitest run test/drizzle/kit.test.mjs
```

```sh
pnpm check
```

```sh
pnpm test
```

The first is the test file of what you change, in about a second; `check` takes 5 seconds
and `test` 20. Then what the change touches:

| You changed | Run too | About |
| --- | --- | --- |
| `src/cloudflare/`, `src/drizzle/cloudflare/`, `src/core/` | `pnpm test:workers` | 45 s |
| `src/browser/`, `src/core/`, `src/cloudflare/` | `pnpm sim`, `pnpm sim --mutants` | 1 min, 1 min |
| Workers, locks, hand-over, storage, sign-out in `src/browser/` or `src/drizzle/browser/` | `pnpm test:browser --chromium`, `pnpm test:two-builds --chromium` | 1 min each |
| `src/drizzle/`, `src/react/`, `examples/`, `starter/`, `bin/`, `package.json` | `pnpm verify:examples` | 1 min 15 s |
| `docs/`, `README.md`, `skills/` alone | `pnpm check` is enough | 5 s |

CI runs all of them, in three browsers, and packs the tarball. The browser checks need
`pnpm exec playwright install chromium` once.

## Which files

| You changed | Change too |
| --- | --- |
| A public name (an export of an `index.ts`) | [docs/api.md](docs/api.md), under its entry, in alphabetical order whatever the case; `test/names.test.mjs` compares |
| An argument builder (`src/drizzle/args.ts`) | Its export in `src/drizzle/index.ts`, the tests under "arguments" in `test/drizzle/kit.test.mjs`, `test/types/kit.ts`, the list in [docs/kit.md](docs/kit.md#arguments), [docs/api.md](docs/api.md) |
| What the kit's types allow | `test/types/kit.ts`, with what must *not* compile after `// @ts-expect-error` |
| What a caller can notice | [CHANGELOG.md](CHANGELOG.md), under `## Unreleased` at the top. Add the heading if the top one is a version. |
| Behaviour that a guide describes | That guide. For the kit it is [docs/kit.md](docs/kit.md). |
| Something every application meets | [skills/rowtide/SKILL.md](skills/rowtide/SKILL.md), in a line |
| Code in a guide | Not the block: the file its `<!-- excerpt: … -->` names, then `pnpm excerpts` |
| A rule the simulation should guard | A mutant in `test/simulation/mutants.mjs` |
| The protocol, a replica's file, the server's tables | Say how old devices and old servers meet it ([docs/protocol.md](docs/protocol.md#changing-any-of-this)) |

A fix comes with a test that fails without it. Test what a caller sees.

## Rules

- Layers import each other only through an `index.js`, and only as
  [the table](README.md#the-entries) allows; `pnpm check` refuses the rest. `core` imports nothing.
- No new runtime dependency.
- Don't edit an entry in `docs/decisions/`, or the changelog of a version that is tagged.
- Made-up data only. No real person, token, address or company in a test, a guide or a commit.
- Don't publish, tag, move an npm tag or deploy: a maintainer does ([RELEASING.md](RELEASING.md)).
- Pull requests go to `next` while 0.3 is in beta. A commit's subject has at most 72
  characters and says what changed ("Refuse a token without an end"); the body says why, and
  what was checked.

[CONTRIBUTING.md](CONTRIBUTING.md) has the long form: the simulation, the benchmarks and how
the code in the guides is marked.
