# Working on this application

It uses `@rowtide/sync`: a Durable Object holds the rows, and each browser has a
SQLite replica that answers reads and takes writes at once, also offline.

Read the guides of the installed version, not of the web:
`node_modules/@rowtide/sync/skills/rowtide/SKILL.md` first. It is short, and says which
guide in `node_modules/@rowtide/sync/docs/` has the rest.

| File | What it is |
| --- | --- |
| `src/notes/notes.ts` | The model: tables, migrations, roles, who sees what, methods. The Worker and the browser both load it, so nothing in it is secret. |
| `src/notes/worker.ts` | The Durable Object and the Worker, with the rules that only the server has. |
| `src/notes/sync.ts` | The browser's worker file. |
| `src/notes/page.tsx` | The page. |
| `service-worker.js`, `offline-page.ts` | Keep the page's own files on the device, so that it opens without a network. |
| `src/sign-in/` | A demo sign-in that believes any name. Replace it before you deploy. |
| `test/two-people.mjs` | The proof: two people, live and offline. Extend it with what you add. |

- `npm run dev` runs it, `npm run typecheck` and `npm test` check it.
- After a change to the page or the model run `npm run build`, then reload.
- To make something else of the notes, change their name in all of these: the folder and `index.html`; `kind`, `sync.ts` and
  the kinds in `worker.ts`; the class and the binding in `worker.ts` and `wrangler.jsonc`; the address in `test/two-people.mjs`; this table.
- Anyone signed in can open a board of any name. When yours aren't for everyone, give `syncWorker` an `allow`.
- A change to a table needs a new entry at the end of `migrations`. Never edit one that ran.
- A change to a condition in `visibility` needs another `rulesRevision`.
