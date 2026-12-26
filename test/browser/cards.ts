import { createReplicaRunner, type ReplicaMigrations, type ReplicaStorage, type Json } from "../../src/core/index.ts";
import type { Caller } from "./app.ts";

/**
 * The harness's device code for its one object kind, `board`: a `cards`
 * table every role is sent, and `card_notes`, which no role is (so a method
 * that touches it is never local). The fake object in server.mjs runs the
 * same two instant mutations over the same rows.
 */

declare const __HARNESS_MIGRATIONS__: number;
/** A build with a second migration: only the page and the SQLite worker have it, so the shared worker's file is that of the build with one. */
const second = __HARNESS_MIGRATIONS__ === 2;

export const KIND = "board";
/** The migrations: `<count>.<hash>`, as `syncSchemaVersion` writes it. */
export const SCHEMA = second ? "2.00000000harness" : "1.00000000harness";
export const migrations: ReplicaMigrations = {
  journal: { entries: [{ idx: 0, tag: "0000_cards" }, ...(second ? [{ idx: 1, tag: "0001_by_owner" }] : [])] },
  migrations: {
    m0000: [
      "CREATE TABLE `cards` (`id` text PRIMARY KEY NOT NULL, `owner` text NOT NULL, `body` text NOT NULL, `archived` integer DEFAULT 0 NOT NULL);",
      "CREATE TABLE `card_notes` (`id` integer PRIMARY KEY NOT NULL, `card_id` text NOT NULL, `body` text NOT NULL);",
    ].join("--> statement-breakpoint\n"),
    ...(second ? { m0001: "CREATE INDEX `cards_by_owner` ON `cards` (`owner`);" } : {}),
  },
};
export const INSTANT = ["cards.create", "cards.setBody", "notes.write"];

class Refusal extends Error {
  constructor(readonly code: "forbidden" | "not_found" | "invalid_args" | "conflict") {
    super(code);
  }
}

type Sql = { exec(query: string, ...bindings: unknown[]): { toArray(): Record<string, Json>[] } };
const sqlOf = (storage: ReplicaStorage) => storage.sql as unknown as Sql;
const attempt = (run: () => Json) => {
  try {
    return { value: run() };
  } catch (error) {
    return { error };
  }
};
const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

type Args = { id?: unknown; body?: unknown };

const queries: Record<string, { tables: string[]; run(sql: Sql, args: Args, caller: Caller | null): Json }> = {
  "cards.mine": {
    tables: ["cards"],
    run: (sql, _args, caller) => sql.exec("SELECT id, body FROM cards WHERE owner = ? ORDER BY id", caller?.user ?? "").toArray(),
  },
  "cards.get": {
    tables: ["cards"],
    run: (sql, args) => sql.exec("SELECT id, owner, body FROM cards WHERE id = ?", text(args.id)).toArray()[0] ?? null,
  },
  "cards.count": {
    tables: ["cards"],
    run: (sql) => Number(sql.exec("SELECT count(*) AS n FROM cards").toArray()[0]!.n),
  },
  // Reads a table no role is sent: never local.
  "cards.withNotes": {
    tables: ["cards", "card_notes"],
    run: (sql) => sql.exec("SELECT cards.id, card_notes.body FROM cards LEFT JOIN card_notes ON card_notes.card_id = cards.id").toArray(),
  },
};

const mutations: Record<string, { read: string[]; written: string[]; run(sql: Sql, args: Args, caller: Caller, now: number): Json }> = {
  "cards.create": {
    read: [],
    written: ["cards"],
    run(sql, args, caller, now) {
      const id = text(args.id);
      const body = text(args.body);
      if (!id || !body) throw new Refusal("invalid_args");
      sql.exec("INSERT INTO cards (id, owner, body, archived) VALUES (?, ?, ?, 0)", id, caller.user, body);
      return { id, createdAt: now };
    },
  },
  "cards.setBody": {
    read: ["cards"],
    written: ["cards"],
    run(sql, args, caller) {
      const id = text(args.id);
      const body = text(args.body);
      if (!body) throw new Refusal("invalid_args");
      const [card] = sql.exec("SELECT owner FROM cards WHERE id = ?", id).toArray();
      if (!card) throw new Refusal("not_found");
      if (card.owner !== caller.user) throw new Refusal("forbidden");
      sql.exec("UPDATE cards SET body = ? WHERE id = ?", body, id);
      return { id, body };
    },
  },
  "notes.write": {
    read: [],
    written: ["card_notes"],
    run(sql, args) {
      sql.exec("INSERT INTO card_notes (card_id, body) VALUES (?, ?)", text(args.id), text(args.body));
      return null;
    },
  },
};

export default createReplicaRunner<Caller>({
  kind: KIND,
  schemaVersion: SCHEMA,
  migrations,
  verdict: (role, tables) => ((role === "editor" || role === "reader") && tables.every((table) => table === "cards") ? null : "unruled"),
  query(method) {
    const query = Object.hasOwn(queries, method) ? queries[method] : undefined;
    return query && ((storage, input) => ({ outcome: attempt(() => query.run(sqlOf(storage), input.args as Args, input.caller)), tables: query.tables }));
  },
  instant: INSTANT,
  mutation(method) {
    const mutation = Object.hasOwn(mutations, method) ? mutations[method] : undefined;
    return (
      mutation &&
      ((storage, input) => ({
        outcome: attempt(() => {
          if (!input.caller) throw new Refusal("forbidden");
          return mutation.run(sqlOf(storage), input.args as Args, input.caller, input.now);
        }),
        read: mutation.read,
        written: mutation.written,
      }))
    );
  },
  refusal: (error) => (error instanceof Refusal ? { code: error.code } : null),
});
