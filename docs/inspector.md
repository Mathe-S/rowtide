# The inspector

`@rowtide/sync/inspector` is a panel at the foot of your page that shows what sync is
doing in this tab. Press `I` on a board of [the demo](https://demo.rowtide.dev) to
see it. New in 0.3.0-alpha.1.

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
| Replica | The connection, the last catch-up with how long it took, versions, role, size, whether it is saved, the tabs and which one holds the replicas, and the [parts](./scopes.md) in use |
| Queries | Each query this tab keeps current: who answered it, the tables it read, how often it ran for how many changes, and how long the last run took |
| Writes | The writes that wait for the server, and whether each was sent |
| Tables | Each table with its number of rows |

What to look for:

- **A query with as many runs as changes** runs for rows it doesn't show. See
  [which changes run a query again](./architecture.md#which-changes-run-a-query-again).
- **"Answered by the server"** says why the replica couldn't.
- **Differences** when the replica was compared with the server should be 0. If they
  aren't, [report it](./limitations.md#reporting-bugs-with-synthetic-data).
- **Failures, or a replica emptied more than once**: see [recovery](./recovery.md).

## Contents are off

It names tables, columns, methods and parts, and counts rows. It doesn't show what
rows hold or what a method was called with until you switch on **Show contents**, or
pass `contents: true`. A part's name shows its arguments, such as
`["month","2026-12"]`, and an object's key its name.

With contents on, **Tables** shows the first 50 rows of a table, and **Queries** and
**Writes** show arguments. Nothing leaves the page either way.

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
replica this tab has open with its status, queries and parts. Its `inspect()`,
`waiting()` and `rows(table)` ask the tab that holds the replica. These are for
looking, and their shape may change in any version.

## The server's side

To learn why a person has a row, or doesn't, ask the server:
[why does this person see this row?](./auth-and-visibility.md#why-does-this-person-see-this-row)
