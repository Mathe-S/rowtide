# The inspector

`@rowtide/sync/inspector` is a panel at the foot of your page that shows what sync is
doing in this tab. Press `I` on a board of [the demo](https://demo.rowtide.dev) to
see it.

## Open it

<!-- excerpt: examples/excerpts/browser/inspector.tsx#open -->
```ts
const { openInspector } = await import("@rowtide/sync/inspector");
openInspector(sync);
```

`sync` is this tab's `DeviceSync`: `useSync()` in the kit's React client, or what
`startSync` or `startDeviceSync` returned. Import it with `import()` as here, and your
page carries none of it until someone asks. With React, on a key:

<!-- excerpt: examples/excerpts/browser/inspector.tsx#react -->
```tsx
/** Ctrl, Shift and I open it. `useSync` is the client's (`createClient`), and null until sync has started. */
export function InspectorKey() {
  const sync = useSync();
  useEffect(() => {
    if (!sync) return;
    const onKey = (event: KeyboardEvent) => {
      if (!event.ctrlKey || !event.shiftKey || event.key.toLowerCase() !== "i") return;
      event.preventDefault();
      void import("@rowtide/sync/inspector").then(({ openInspector }) => openInspector(sync));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [sync]);
  return null;
}
```

`openInspector(sync, { contents, parent, onClose })` returns `{ element, close() }`.
Opened again, it is the same panel and takes the focus.

## What it shows

| Tab | What is in it |
| --- | --- |
| Replica | The connection, the last catch-up with how long it took, how many of this tab's writes went through and how many were refused, versions, role, size, whether it is saved, the tabs and which one holds the replicas, and the [parts](./scopes.md) in use |
| Queries | Each query this tab keeps current: who answered it, the tables it read, how often it ran for how many changes, and how long the last run took |
| Writes | The writes that wait for the server, and whether each was sent. Under them [those that didn't go through](#a-write-that-vanished) |
| Tables | Each table with its number of rows |

What to look for:

- **"1 failed"** on the Writes tab: a write that didn't go through. The number in
  parentheses counts those that wait.
- **A query with as many runs as changes** runs for rows it doesn't show. See
  [which changes run a query again](./architecture.md#which-changes-run-a-query-again).
- **"Answered by the server"** says why the replica couldn't.
- **Differences** when the replica was compared with the server should be 0. If they
  aren't, [report it](./limitations.md#reporting-bugs-with-synthetic-data).
- **Failures, or a replica emptied more than once**: see [recovery](./recovery.md).

## A write that vanished

**Writes** lists, newest first, the writes that ended without going through: the
method, when it was made and ended, how it ended with the refusal's code, and
whether the replica undid it.

| It says | What happened |
| --- | --- |
| Refused by the server | It showed here first if its method is `instant`, and the replica then undid it |
| Refused on this device | The method refused it in the replica, so it never showed and was never sent |
| Not run | No one was signed in, the server wasn't available, or it was too large |
| Too old to send, or made with older code | It waited too long, or [this page's code couldn't take it over](./schema-and-migrations.md#writes-that-wait-across-a-deploy) |
| Unknown whether it ran | It was sent and no answer can come any more. Look at the rows |
| Taken back by the person | `cancelWrite`. It isn't counted as failed |

They are in two lists:

- **Since this page loaded**: the last 50 that this tab made to the object, in the
  tab's memory, for the 20 objects it wrote to last. A write refused in another open tab shows in that tab.
- **From earlier visits and closed tabs**: the
  [late outcomes](./writes.md#late-outcomes) that the replica keeps, without their
  arguments. They go once your page clears them.

The kit's `useWrite` also counts the writes that it sends to the server itself, from
the moment the replica is open. If you send such writes with code of your own, tell the
tab how each ended with `ReplicaHandle.noteWrite(made, end)`, and they show too.

## Contents are off

It names tables, columns, methods and parts, and counts rows. It doesn't show what
rows hold, what a method was called with or what a refusal says beyond its code
until you switch on **Show contents**, or pass `contents: true`. A part's name
shows its arguments, such as `["month","2026-12"]`, and an object's key its name.

With contents on, **Tables** shows the first 50 rows of a table, and **Queries** and
**Writes** show arguments, and **Writes** what was said of a refused one. Nothing
leaves the page either way.

The panel is no security boundary. All it shows is on the person's own device, and
they can read it with the browser's tools as well.

## Keys

| Key | What it does |
| --- | --- |
| `←` `→` `Home` `End` | Go between its tabs |
| `Tab` | Goes through its controls, and out to the page |
| `Escape` | Closes it, and gives the focus back |

It isn't a dialog: the page behind it stays in use. Single keys typed in it don't reach
the page's own shortcuts.

It has no inline styles, so it works under a strict content policy (`style-src
'self'`). It is light or dark as the page's `color-scheme` says.

## Numbers for a panel of your own

`DeviceSync.inspect()` gives the same facts without the panel: the tabs, and each
replica this tab has open with its status, queries, parts and what became of its
writes. Its `inspect()`, `waiting()` and `rows(table)` ask the tab that holds the
replica. These are for looking, and their shape may change in any version.

## The server's side

To learn why a person has a row, or doesn't, ask the server:
[why does this person see this row?](./auth-and-visibility.md#why-does-this-person-see-this-row)
