# Rowtide examples

Two small applications that use `@rowtide/sync` and no other application's
code.
Each has its own schema, migrations, sign-in, Durable Object, Worker and
Vite entries.

| Example | What it shows |
| --- | --- |
| [notes](notes/definition.ts) | One shared board. Create, edit and delete; two people at once; reads from the saved replica; several tabs on one replica and one socket; a write the replica refuses; a write the server refuses and the replica undoes; writes made offline and sent on rejoining. |
| [workspace](workspace/definition.ts) | Roles and visibility. An owner and two members; a column only the owner's replica holds; shared and private documents; tasks a member sees only while assigned; a removed member losing their replica. One server transaction reaches three replicas as three different sets of rows. |

## Run one

The examples install the package from a tarball, as another application
would. From the repository's root:

```bash
pnpm pack:candidate
```

Copy this directory and the tarball somewhere outside the repository, then
in that copy:

```bash
pnpm install
```

```bash
pnpm typecheck
```

```bash
pnpm build
```

```bash
pnpm dev:notes
```

Open the address `wrangler dev` prints, and sign in with any short name in
two browser profiles. `pnpm dev:workspace` runs the other example.

## Check both

From the repository's root:

```bash
pnpm verify:examples
```

[The script](../scripts/verify-examples.mjs) packs the tarball, copies the
examples to a new directory outside the repository, installs, type-checks
and builds them there, searches the tarball and the built pages, workers and
source maps for anything `ROWTIDE_FORBIDDEN` names, and runs both examples
in Chromium (`--browser webkit`, `firefox` or `all` for the others)
against local Durable Objects ([the checks](verify/)).

## What an application writes

Rowtide supplies the change log, visibility, snapshots, receipts, socket
delivery, the replica, the hub and the React hooks. The application owns
the rest; these examples keep theirs in [shared/](shared/):

| File | The application's part |
| --- | --- |
| [define.ts](shared/define.ts) | Its tables, roles and methods, here over Drizzle. |
| [sync-object.ts](shared/sync-object.ts) | Its Durable Object: migrations, sockets, running a method in a transaction. |
| [worker.ts](shared/worker.ts), [auth.ts](shared/auth.ts) | Its routes and who the caller is. The sign-in here is a demo: any name, no password. |
| [browser/wire.ts](shared/browser/wire.ts) | Its socket protocol names, keepalive and token expiry. |
| [browser/hub.ts](shared/browser/hub.ts), [holder.ts](shared/browser/holder.ts), [tab.ts](shared/browser/tab.ts) | Starting the shared worker, the SQLite worker and a tab. |
| [browser/react.tsx](shared/browser/react.tsx) | Reading from the replica with the server as fallback, and writing. |

That is about 1,300 lines an application writes before its first table. A
default socket and keepalive, and an adapter for Drizzle, are the parts
most likely to move into the package before it is published.
