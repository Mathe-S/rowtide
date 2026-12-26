// Test helpers for replicas: the cards fixture's tables (a text key, a
// composite key, an integer key, a composite key with an integer part) and
// a "disk" that saves each database's bytes when it closes, standing in
// for the private file system in Node. Two roles read it: a reader is sent
// fewer columns than an editor.

export const SCHEMA = "2.00000000000000aa";
export const OTHER_SCHEMA = "3.00000000000000bb";
export const label = (role, schema = SCHEMA) => `${schema}:${role}`;

export const migrations = {
  journal: {
    entries: [
      { idx: 0, tag: "0000_cards" },
      { idx: 1, tag: "0001_scores" },
    ],
  },
  migrations: {
    m0000: [
      "CREATE TABLE `cards` (`id` text PRIMARY KEY NOT NULL, `owner` text, `body` text NOT NULL, `hint` text, `archived` integer DEFAULT 0 NOT NULL, `secret` text DEFAULT '' NOT NULL);",
      "CREATE TABLE `card_tags` (`card_id` text NOT NULL REFERENCES `cards`(`id`) ON DELETE cascade, `tag` text NOT NULL, PRIMARY KEY(`card_id`, `tag`));",
      "CREATE TABLE `card_comments` (`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `card_id` text REFERENCES `cards`(`id`) ON DELETE set null, `body` text NOT NULL);",
      "CREATE UNIQUE INDEX `cards_by_body` ON `cards` (`body`);",
    ].join("--> statement-breakpoint\n"),
    m0001: [
      "PRAGMA foreign_keys=OFF;",
      "CREATE TABLE `scores` (`member` text NOT NULL, `week` integer NOT NULL, `points` integer NOT NULL, PRIMARY KEY(`member`, `week`));",
      "INSERT INTO `scores` VALUES ('seed', 1, 0);",
      // Unique by a column readers aren't sent.
      "CREATE TABLE `notes` (`id` text PRIMARY KEY NOT NULL, `owner` text NOT NULL, `entry_key` text NOT NULL, `body` text);",
      "CREATE UNIQUE INDEX `notes_by_owner_and_key` ON `notes` (`owner`, `entry_key`);",
      "PRAGMA foreign_keys=ON;",
    ].join("--> statement-breakpoint\n"),
  },
};

export const READER_CARD_COLUMNS = ["id", "owner", "body", "archived"];
export const EDITOR_CARD_COLUMNS = ["id", "owner", "body", "hint", "archived", "secret"];

/** Rows of a table as `[id, ...values]` sorted, for comparing. */
export function rowsOf(db, table) {
  return db.selectArrays(`SELECT * FROM "${table}" ORDER BY 1, 2`);
}

/**
 * Saved files in memory: a database's bytes are written to `disk` when it
 * closes and read back when it opens. Opening an open file throws, as the
 * SAH pool's exclusive handles do.
 */
export function diskFiles(sqlite3) {
  const disk = new Map();
  const open = new Map();
  const opened = [];
  const files = {
    kind: "opfs",
    async open(path) {
      if (open.has(path)) throw new Error(`${path} is open`);
      const db = new sqlite3.oo1.DB(":memory:", "c");
      const bytes = disk.get(path);
      if (bytes?.byteLength) {
        const pointer = sqlite3.wasm.allocFromTypedArray(bytes);
        const flags = sqlite3.capi.SQLITE_DESERIALIZE_FREEONCLOSE | sqlite3.capi.SQLITE_DESERIALIZE_RESIZEABLE;
        db.checkRc(sqlite3.capi.sqlite3_deserialize(db.pointer, "main", pointer, bytes.byteLength, bytes.byteLength, flags));
      }
      if (!bytes) disk.set(path, new Uint8Array());
      open.set(path, db);
      opened.push(path);
      return db;
    },
    close(path, db) {
      disk.set(path, sqlite3.capi.sqlite3_js_db_export(db));
      db.close();
      open.delete(path);
    },
    list: () => [...disk.keys()],
    remove(path) {
      if (open.has(path)) throw new Error(`${path} is open`);
      disk.delete(path);
    },
    release() {
      for (const [path, db] of [...open]) files.close(path, db);
    },
  };
  return { files, disk, opened, openNow: () => [...open.keys()] };
}
