import initialize from "@sqlite.org/sqlite-wasm";
import { createSqliteLoader } from "../../../src/browser/index.ts";
import { createReplicaRunner } from "../../../src/core/index.ts";
import { migrations, SCHEMA } from "../replicas.mjs";

// Device code for the cards fixture (../replicas.mjs) in plain SQL: what a
// host's runner gives Rowtide. Its rules send `cards` to both roles, the tags
// with history (so reading them isn't local) and comments to editors only;
// nothing else has a rule. A card is the caller's when its owner is their
// user ID.

export const loadSqlite = createSqliteLoader(initialize);
export const LOCATION = { poolName: "cards-replicas", root: "/replicas/", suffix: ".sqlite3" };
export const UNUSED_MS = 30 * 24 * 60 * 60_000;
/** The store's host settings, as an application passes them. */
export const storeConfig = { location: LOCATION, unusedMs: UNUSED_MS, loadSqlite };

export const MIA = { user: "mia" };

export class Refusal extends Error {
  constructor(code, data) {
    super(code);
    this.code = code;
    this.data = data;
  }
}

const RULES = {
  cards: { roles: ["editor", "reader"], history: false },
  card_tags: { roles: ["editor", "reader"], history: true },
  card_comments: { roles: ["editor"], history: false },
};

export function verdict(role, tables) {
  if (tables.some((table) => !RULES[table]?.roles.includes(role))) return "unruled";
  return tables.some((table) => RULES[table].history) ? "history" : null;
}

/** Runs `run` with a `read(table)` that records the tables it reads, as a host's read tracking does. */
function tracked(run) {
  const tables = new Set();
  const read = (table) => void tables.add(table);
  let outcome;
  try {
    outcome = { value: run(read) };
  } catch (error) {
    outcome = { error };
  }
  return { outcome, tables: [...tables].sort() };
}

const signedIn = (caller) => {
  if (!caller) throw new Refusal("unauthenticated");
};

const myCards = (sql, caller, read) => {
  read("cards");
  return sql.exec("SELECT id, body FROM cards WHERE owner = ? ORDER BY id", caller.user).toArray();
};

const queries = {
  /** Ruled tables only: local. */
  "cards.mine": (sql, { caller }, read) => (signedIn(caller), myCards(sql, caller, read)),
  "cards.count": (sql, { caller }, read) => {
    signedIn(caller);
    read("cards");
    return sql.exec("SELECT count(*) AS n FROM cards").one().n;
  },
  "cards.get": (sql, { caller, args }, read) => {
    signedIn(caller);
    if (typeof args?.id !== "string") throw new Refusal("invalid_args");
    read("cards");
    return sql.exec("SELECT id, body FROM cards WHERE id = ?", args.id).toArray()[0] ?? null;
  },
  /** Also reads `notes`, which has no rule. */
  "cards.withNotes": (sql, { caller }, read) => {
    signedIn(caller);
    const cards = myCards(sql, caller, read);
    read("notes");
    return { cards, notes: sql.exec("SELECT count(*) AS n FROM notes").one().n };
  },
  /** Its access check reads `members`, which no replica has: SQLite throws. */
  "cards.forMembers": (sql, { caller }, read) => {
    read("members");
    if (!sql.exec("SELECT 1 FROM members WHERE user = ?", caller.user).toArray().length) throw new Refusal("forbidden");
    return myCards(sql, caller, read);
  },
  /** Refuses after reading only `cards`. */
  "cards.refused": (sql, _input, read) => {
    read("cards");
    sql.exec("SELECT id FROM cards").toArray();
    throw new Refusal("forbidden", "Not here.");
  },
  /** A bug after a ruled read. */
  "cards.crash": (sql, { caller }, read) => {
    myCards(sql, caller, read);
    throw new Error("a bug with private details");
  },
  "cards.tags": (sql, _input, read) => {
    read("card_tags");
    return sql.exec("SELECT card_id, tag FROM card_tags ORDER BY 1, 2").toArray();
  },
  "comments.list": (sql, _input, read) => {
    read("card_comments");
    return sql.exec("SELECT id, body FROM card_comments ORDER BY id").toArray();
  },
  /** Who is connected lives in the server's sockets, not in any table. */
  "presence.watch": (_sql, _input, read) => {
    read("presence");
    throw new Error("no presence on a device");
  },
};

const ownCard = (sql, id, caller) => {
  const [card] = sql.exec("SELECT owner FROM cards WHERE id = ?", id).toArray();
  if (!card) throw new Refusal("not_found");
  if (card.owner !== caller.user) throw new Refusal("forbidden");
};

const body = (value) => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  if (!trimmed || trimmed.length > 200) throw new Refusal("invalid_args");
  return trimmed;
};

// Each takes its new row's ID and nothing random or timed but `now`, and refuses before it writes.
const mutations = {
  "cards.create": {
    read: [],
    written: ["cards"],
    run(sql, { args, now, caller }) {
      signedIn(caller);
      sql.exec("INSERT INTO cards (id, owner, body) VALUES (?, ?, ?)", args.id, caller.user, body(args.body));
      return { id: args.id, createdAt: now };
    },
  },
  "cards.setBody": {
    read: ["cards"],
    written: ["cards"],
    run(sql, { args, now, caller }) {
      signedIn(caller);
      const text = body(args.body);
      ownCard(sql, args.id, caller);
      sql.exec("UPDATE cards SET body = ? WHERE id = ?", text, args.id);
      return { id: args.id, body: text, changedAt: now };
    },
  },
  /** Writes `card_comments`, which a reader's replica has no rule for. */
  "comments.write": {
    read: [],
    written: ["card_comments"],
    run(sql, { args }) {
      sql.exec("INSERT INTO card_comments (id, card_id, body) VALUES (?, ?, ?)", args.id, args.cardId, body(args.body));
      return args.id;
    },
  },
};

export const cardsRunner = createReplicaRunner({
  kind: "deck",
  schemaVersion: SCHEMA,
  migrations,
  verdict,
  query(method) {
    const query = Object.hasOwn(queries, method) ? queries[method] : undefined;
    return query && ((storage, input) => tracked((read) => query(storage.sql, input, read)));
  },
  // `cards.add` runs on the server only: a confirmed write.
  instant: Object.keys(mutations).sort(),
  mutation(method) {
    const mutation = Object.hasOwn(mutations, method) ? mutations[method] : undefined;
    return mutation && ((storage, input) => ({ outcome: tracked(() => mutation.run(storage.sql, input)).outcome, read: mutation.read, written: mutation.written }));
  },
  refusal: (error) => (error instanceof Refusal ? (error.data === undefined ? { code: error.code } : { code: error.code, data: error.data }) : null),
});
