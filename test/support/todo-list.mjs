import initialize from "@sqlite.org/sqlite-wasm";
import { createSqliteLoader } from "../../src/browser/index.ts";
import { createReplicaRunner } from "../../src/core/index.ts";

// A to-do list with its own schema, caller and methods: nothing here comes
// from a host application. It runs the client engine end to end.

export const COLUMNS = ["id", "owner", "title", "done", "at"];
export const migrations = {
  journal: { entries: [{ idx: 0, tag: "0000_items" }] },
  migrations: {
    m0000: [
      "CREATE TABLE items (id TEXT PRIMARY KEY NOT NULL, owner TEXT NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0);",
      "CREATE TABLE audit (id INTEGER PRIMARY KEY AUTOINCREMENT NOT NULL, note TEXT NOT NULL);",
    ].join("--> statement-breakpoint\n"),
  },
};

export class Refusal extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const owned = (sql, id, caller) => {
  const [row] = sql.exec("SELECT owner FROM items WHERE id = ?", id).toArray();
  if (!row) throw new Refusal("not_found");
  if (row.owner !== caller?.user) throw new Refusal("forbidden");
};

const mutations = {
  "items.add": {
    read: [],
    written: ["items"],
    run(sql, { args, id, now, caller }) {
      sql.exec("INSERT INTO items (id, owner, title, done, at) VALUES (?, ?, ?, 0, ?)", id, caller.user, args.title, now);
      return { id, at: now };
    },
  },
  "items.rename": {
    read: ["items"],
    written: ["items"],
    run(sql, { args, caller }) {
      owned(sql, args.id, caller);
      sql.exec("UPDATE items SET title = ? WHERE id = ?", args.title, args.id);
      return args.title;
    },
  },
  "items.remove": {
    read: ["items"],
    written: ["items"],
    run(sql, { args, caller }) {
      owned(sql, args.id, caller);
      sql.exec("DELETE FROM items WHERE id = ?", args.id);
      return null;
    },
  },
  "items.log": {
    read: [],
    written: ["audit"],
    run(sql, { args }) {
      sql.exec("INSERT INTO audit (note) VALUES (?)", args.note);
      return null;
    },
  },
  "items.crash": {
    read: [],
    written: ["items"],
    run(sql) {
      sql.exec("DELETE FROM items");
      throw new Error("a bug, not a refusal");
    },
  },
};

const attempt = (run) => {
  try {
    return { value: run() };
  } catch (error) {
    return { error };
  }
};

export const runner = createReplicaRunner({
  kind: "list",
  schemaVersion: "v1",
  migrations,
  verdict: (role, tables) => (role === "member" && tables.every((table) => table === "items") ? null : "unruled"),
  query(method) {
    if (method !== "items.titles") return undefined;
    return (storage) => ({
      outcome: attempt(() =>
        storage.sql
          .exec("SELECT title FROM items ORDER BY id")
          .toArray()
          .map((row) => row.title),
      ),
      tables: ["items"],
    });
  },
  // `items.archive` exists on the server only: a confirmed write.
  instant: Object.keys(mutations).sort(),
  mutation(method) {
    const mutation = Object.hasOwn(mutations, method) ? mutations[method] : undefined;
    return mutation && ((storage, input) => ({ outcome: attempt(() => mutation.run(storage.sql, input)), read: mutation.read, written: mutation.written }));
  },
  refusal: (error) => (error instanceof Refusal ? { code: error.code } : null),
});

export const ANN = { user: "ann" };
export const NOW = 1_700_000_000_000;
export const loadSqlite = createSqliteLoader(initialize);

export const snapshot = (version) => ({
  schema: "v1:member",
  version,
  tables: [
    {
      table: "items",
      columns: COLUMNS,
      ids: ["a", "b"],
      rows: [
        ["a", "ann", "milk", 0, 1],
        ["b", "bob", "eggs", 0, 2],
      ],
    },
  ],
});
export const delta = (from, to, rows, applied = [], remove = []) => ({
  t: "delta",
  from,
  to,
  tables: [{ table: "items", upsert: { columns: COLUMNS, ids: rows.map((row) => row[0]), rows }, remove }],
  applied,
});
