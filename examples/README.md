# Rowtide examples

Four small applications that use `@rowtide/sync` and no other application's
code. All are made with [the kit](../docs/kit.md). The first two are four files each:
what the object is, its Worker, its worker file for the browser, and its page.
The third has a page in Vue.

| Example | What it shows |
| --- | --- |
| [notes](notes/notes.ts) | One shared board. Create, edit and delete; two people at once; reads from the saved replica; several tabs on one replica and one socket; a write the replica refuses; a write the server refuses and the replica undoes; writes made offline and sent on rejoining; writes left waiting when every tab closes, sent on the next visit, with a notice of any the server refused. |
| [workspace](workspace/workspace.ts) | Roles and visibility. An owner and two members; a column only the owner's replica holds; shared and private documents; tasks a member sees only while assigned; a removed member losing their replica. One server transaction reaches three replicas as three different sets of rows. |
| [shelf](shelf/Shelf.vue) | A page in Vue, with [TanStack DB](../docs/tanstack-db.md) over the replica: a list joined from two tables, sorted and filtered as you type, and totals. A place goes with everything in it, as one change. |
| [demo](demo/README.md), at [demo.rowtide.dev](https://demo.rowtide.dev) | A project board for anyone on the internet: visitors without accounts, boards that end after a day, limits on what each may cost, a filter only the server has, a "Go offline" button, and [the inspector](../docs/inspector.md). |

## Run one

To start an application of your own, use `npx @rowtide/sync@next init <folder>`
([quickstart](../docs/quickstart.md)): it copies the notes example, ready to run. To run
these as they are:

They install the package from a tarball, as another application
would. From the repository's root:

```bash
pnpm pack:candidate
```

Copy this directory somewhere outside the repository, put the tarball in
the copy beside its `package.json`, then in that copy:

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

Open the address `wrangler dev` prints, and sign in with a short name
(letters, digits and dashes) in
two browser profiles. `pnpm dev:workspace`,
`pnpm dev:shelf` and `pnpm dev:demo` run the others.

## Check them

From the repository's root:

```bash
pnpm verify:examples
```

[The script](../scripts/verify-examples.mjs) packs the tarball, copies the
examples to a new directory outside the repository, installs, type-checks
and builds them there, searches the tarball and the built pages, workers and
source maps for anything `ROWTIDE_FORBIDDEN` names, and runs all four
in Chromium (`--browser webkit`, `firefox` or `all` for the others)
against local Durable Objects ([the checks](verify/)).

## What an application writes

| File | What it is |
| --- | --- |
| [notes/notes.ts](notes/notes.ts) | The object: its tables, their SQL, who sees what, and its methods. The Worker and the browser load the same file. |
| [notes/worker.ts](notes/worker.ts) | The Durable Object class and the Worker, with a rule that only the server has. |
| [notes/sync.ts](notes/sync.ts) | The worker file for the browser. It runs as the shared worker and as the one with SQLite. |
| [notes/page.tsx](notes/page.tsx) | The page: its replica, its queries and its writes. In Vue, [shelf/replica.ts](shelf/replica.ts) and [shelf/Shelf.vue](shelf/Shelf.vue). |

Beside them are an `index.html`, a Vite config and a Wrangler config. The workspace
has the same files.

They share [sign-in/](sign-in/server.ts), which an application replaces with its own.
**It is a demo: anyone is who they say they are**, with any name and no password.
[server.ts](sign-in/server.ts) signs a token for the name, and
[page.tsx](sign-in/page.tsx) is the form and the `getToken` of the page.

[excerpts/](excerpts/) isn't an example. It holds the code shown in the guides,
so that it is type-checked.
