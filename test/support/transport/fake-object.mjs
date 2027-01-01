/**
 * An object that speaks Rowtide's sync protocol over the `cards` table of
 * the cards fixture (test/support/replicas.mjs), for the transport tests.
 *
 * As the real object does, a catch-up carries only what changed after the
 * device's version, and what it sends carries the number of the socket's
 * last `sync` (`numbersSyncs` off for an object of an older build).
 * Simplified on purpose: readers' columns for every role. A row a test put
 * in `cards` itself, without a commit, is in every catch-up.
 *
 * Mutations: `cards.create` and `cards.setBody`, as the test device code
 * runs them (the person is the owner), each committed with its ID in the
 * sending socket's `applied`, then answered with `mutResult`; a repeated ID
 * is answered from what was recorded, as receipts do. Tests can hold
 * mutations back, lose a reply, or have the object refuse a method.
 *
 * Calls on an application channel: `cards.count`, by `sub` (answered now
 * and after every commit) or `once`; any other method is refused with
 * `unknown_method`.
 *
 * With `parts` on, its cards come by owner (`{ scope: "owner", args: person }`)
 * and a device gets those of the owners it follows alone, as from a real
 * object whose table is sent in parts. It takes `maxParts` a socket.
 *
 * Change notices: a commit's delta names what it wrote (`changed:
 * ["cards"]`, unless `namesChanges` is off, as for an object of an older
 * build), and a `sync`'s catch-up names nothing.
 */

import { checksumOf, scopeKey } from "../../../src/core/index.ts";
import { CLOSE_TRY_LATER } from "./app.mjs";

export const FAKE_COLUMNS = ["id", "owner", "body", "archived"];
const FAKE_SCHEMA = "2.00000000000000aa";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MESSAGE_ID = /^[\w-]{1,64}$/;

const ownerKey = (owner) => scopeKey({ scope: "owner", args: owner ?? null });

export class FakeObject {
  version = 1;
  schema = FAKE_SCHEMA;
  role = "reader";
  cards = new Map();
  /** The version each card was last written at. */
  writtenAt = new Map();
  /** Removed IDs with the version they went at. */
  removed = [];
  /** People the object refuses (`forbidden`). */
  forbidden = new Set();
  connections = new Set();
  /** Every message devices sent, with the sender. */
  received = [];
  /** Sockets opened, snapshots served and catch-up requests answered. */
  sockets = 0;
  snapshots = 0;
  catchUps = 0;
  /** The next `sync` gets this instead of an answer (then it is cleared). */
  answerNextSync = null;
  /** Mutations wait unrun while true; `release()` runs them in order. */
  holdMutations = false;
  held = [];
  /** The next mutation commits, but its socket drops before the delta and answer reach it. */
  loseNextReply = false;
  /** Methods the object refuses with `forbidden`, as if its rows had changed. */
  refuse = new Set();
  /** Its storage refuses everything: what needs it gets no answer, and the socket closes. */
  storageRefuses = false;
  /** Committed mutation IDs with their answers: a repeat is answered from here. */
  mutations = new Map();
  /** Mutations run (repeats answered from the record don't count), in order. */
  ran = [];
  /** How far the object's clock is ahead of the test's (`authOk`'s `now`). */
  clockAhead = 0;
  /** Deltas name what their commits wrote (`changed`); off for an object of an older build. */
  namesChanges = true;
  /** The newest protocol it speaks; 1 for an object of 0.2. */
  speaks = 2;
  /** Which life of the object its snapshots are of, once it has one: a write made in another is refused. */
  life = undefined;
  /** What it sends carries the number of the `sync` it answers; off for an object of an older build. */
  numbersSyncs = true;
  /** Offers each `sync` a check of its rows and answers it from `cards`; `misread` answers as if the table held another row: always, or that many times. */
  checks = false;
  misread = false;
  /** Its cards come in parts, by owner; `holdParts` leaves a `follow` unanswered while true. */
  parts = false;
  maxParts = 100;
  holdParts = false;

  constructor(kind, name, cards = []) {
    this.kind = kind;
    this.name = name;
    for (const row of cards) {
      this.cards.set(String(row[0]), row);
      this.writtenAt.set(String(row[0]), this.version);
    }
  }

  /** A sync message to a socket, with the number of its last `sync`. */
  #sync(connection, message) {
    connection.send(this.numbersSyncs && connection.n !== undefined ? { ...message, n: connection.n } : message);
  }

  get label() {
    return `${this.schema}:${this.role}`;
  }

  get path() {
    return `/live/${this.kind}/${encodeURIComponent(this.name)}`;
  }

  get snapshotPath() {
    return `${this.path}/snapshot`;
  }

  connect(connection) {
    this.sockets++;
    this.connections.add(connection);
  }

  disconnect(connection) {
    this.connections.delete(connection);
  }

  receive(connection, message) {
    this.received.push({ person: connection.person, message });
    if ("id" in message && ["sub", "once", "mut", "unsub"].includes(message.t) && !MESSAGE_ID.test(message.id)) {
      return connection.send({ t: "error", error: { code: "bad_message" } });
    }
    if (message.t === "auth") return connection.send({ t: "authOk", now: Date.now() + this.clockAhead });
    if (this.storageRefuses) return connection.close(CLOSE_TRY_LATER, "try again later");
    if (message.t === "mut") return this.mutate(connection, message);
    if (message.t === "sub" || message.t === "once") {
      if (message.method !== "cards.count") return connection.send({ t: "error", id: message.id, error: { code: "unknown_method" } });
      if (message.t === "sub") (connection.subscriptions ??= new Set()).add(message.id);
      return connection.send({ t: "result", id: message.id, value: this.cards.size, version: this.version });
    }
    if (message.t === "unsub") return void connection.subscriptions?.delete(message.id);
    if (message.t === "rows") {
      // As a real object: `rows` only on a socket that has sent `sync`.
      if (connection.synced === null) return connection.send({ t: "error", error: { code: "bad_message" } });
      const found = message.ids.filter((id) => this.cards.has(id));
      return this.#sync(connection, {
        t: "delta",
        from: this.version,
        to: this.version,
        tables: [{ table: "cards", upsert: { columns: FAKE_COLUMNS, ids: found, rows: found.map((id) => this.cards.get(id)) }, remove: message.ids.filter((id) => !this.cards.has(id)) }],
        applied: [],
      });
    }
    // `silent`: it says nothing to that many of these.
    if (message.t === "outcome" && this.silent > 0) return void this.silent--;
    if (message.t === "outcome") return this.#sync(connection, { t: "outcome", id: message.id, ran: this.mutations.has(message.id) });
    if (message.t === "check") {
      const rows = [...this.cards.values(), ...(this.misread ? [["other", null, "", 0]] : [])];
      if (typeof this.misread === "number" && this.misread > 0) this.misread--;
      return this.#sync(connection, {
        t: "check",
        version: this.version,
        tables: [{ table: "cards", columns: FAKE_COLUMNS, ...checksumOf(rows.map((row) => String(row[0])), rows) }],
      });
    }
    if (message.t === "follow") return this.holdParts ? undefined : this.#follow(connection, message);
    if (message.t === "unfollow") return this.#unfollow(connection, message);
    if (message.t !== "sync") return;
    connection.synced = null;
    connection.n = message.n;
    if (this.answerNextSync) {
      const answer = this.answerNextSync;
      this.answerNextSync = null;
      return answer.t === "error" ? connection.send(answer) : this.#sync(connection, answer);
    }
    this.#answerSync(connection, message);
    if (this.checks && connection.synced !== null) this.#sync(connection, { t: "checks" });
  }

  /** The rows of these IDs in the connection's parts, and the IDs of the others. */
  #given(connection, ids) {
    const inPart = (id) => !this.parts || connection.scopes?.has(ownerKey(this.cards.get(id)?.[1]));
    const found = ids.filter((id) => this.cards.has(id) && inPart(id));
    return { table: "cards", upsert: { columns: FAKE_COLUMNS, ids: found, rows: found.map((id) => this.cards.get(id)) }, remove: ids.filter((id) => !found.includes(id)) };
  }

  #owned(owner) {
    return [...this.cards.keys()].filter((id) => this.cards.get(id)[1] === owner);
  }

  #follow(connection, { scope, args }) {
    const answer = (more) => this.#sync(connection, { t: "followed", scope, args, ...more });
    if (!this.parts || scope !== "owner" || typeof args !== "string") return answer({ refused: "invalid_args" });
    if (connection.scopes.size >= this.maxParts && !connection.scopes.has(ownerKey(args))) return answer({ refused: "too_large" });
    connection.scopes.add(ownerKey(args));
    answer({ version: this.version, tables: [this.#given(connection, this.#owned(args))] });
  }

  #unfollow(connection, { scopes }) {
    for (const ref of scopes) connection.scopes.delete(scopeKey(ref));
    this.#sync(connection, { t: "unfollowed", scopes, version: this.version, tables: [this.#given(connection, scopes.flatMap(({ args }) => this.#owned(args)))] });
  }

  /** What a catch-up request gets: the messages a socket's `sync` would, keeping nothing. */
  catchUp(person, message) {
    this.catchUps++;
    if (this.storageRefuses) return [{ t: "error", error: { code: "internal" } }];
    const sent = [];
    this.#answerSync({ person, synced: null, send: (answer) => sent.push(answer), close: () => undefined }, message);
    return sent;
  }

  #answerSync(connection, message) {
    if (message.protocol > this.speaks) return connection.send({ t: "error", error: { code: "unavailable" } });
    if (this.forbidden.has(connection.person)) return connection.send({ t: "error", error: { code: "forbidden" } });
    if (message.version === null || message.schema !== this.label || message.version > this.version || (this.life && message.life && message.life !== this.life)) {
      return this.#sync(connection, { t: "snapshot", path: this.snapshotPath, schema: this.label });
    }
    const from = message.version;
    connection.scopes = new Set((message.scopes ?? []).map(scopeKey));
    const ids = [...this.cards.keys()].filter((id) => !(this.writtenAt.get(id) <= from));
    const given = this.#given(connection, ids);
    this.#sync(connection, {
      t: "delta",
      from,
      to: this.version,
      tables: [
        {
          ...given,
          remove: [...given.remove, ...this.removed.filter((entry) => entry.at > from).map((entry) => entry.id)],
        },
      ],
      applied: [],
    });
    connection.synced = this.version;
  }

  /** Runs a mutation, answers a repeat from the record, or holds it back. */
  mutate(connection, message) {
    if (this.mutations.has(message.id)) return connection.send({ t: "mutResult", id: message.id, value: this.mutations.get(message.id), version: this.version });
    if (this.life && message.life && message.life !== this.life) return connection.send({ t: "error", id: message.id, error: { code: "conflict" } });
    if (this.holdMutations) return void this.held.push({ connection, message });
    const outcome = this.run(connection.person, message);
    if ("error" in outcome) return connection.send({ t: "error", id: message.id, error: outcome.error });
    this.ran.push(message.id);
    this.mutations.set(message.id, outcome.value);
    const lose = this.loseNextReply;
    this.loseNextReply = false;
    if (lose) {
      this.commit({ upsert: outcome.upsert }, { skip: connection });
      return connection.close(1006, "lost");
    }
    this.commit({ upsert: outcome.upsert }, { applied: { connection, id: message.id } });
    connection.send({ t: "mutResult", id: message.id, value: outcome.value, version: this.version });
  }

  /** Runs the held mutations, in order, for sockets still open. */
  release() {
    this.holdMutations = false;
    for (const { connection, message } of this.held.splice(0)) if (this.connections.has(connection)) this.mutate(connection, message);
  }

  /** The test device code's instant mutations over `cards`, with the person as owner. */
  run(person, message) {
    const args = message.args ?? {};
    const now = message.now ?? Date.now();
    if (this.refuse.has(message.method)) return { error: { code: "forbidden" } };
    const body = typeof args.body === "string" ? args.body.trim() : "";
    const id = typeof args.id === "string" ? args.id : "";
    if (!body || body.length > 200) return { error: { code: "invalid_args" } };
    if (message.method === "cards.create") {
      if (!UUID.test(id)) return { error: { code: "invalid_args" } };
      if (this.cards.has(id)) return { error: { code: "conflict" } };
      return { value: { id, createdAt: now }, upsert: [[id, person, body, 0]] };
    }
    if (message.method === "cards.setBody") {
      const card = this.cards.get(id);
      if (!card) return { error: { code: "not_found", data: { message: "Card not found." } } };
      if (card[1] !== person) return { error: { code: "forbidden", data: { message: "That card isn't yours." } } };
      return { value: { id, body, changedAt: now }, upsert: [[id, card[1], body, card[3]]] };
    }
    return { error: { code: "unknown_method" } };
  }

  /** The person's snapshot, or null when refused. */
  snapshot(person) {
    if (this.forbidden.has(person)) return null;
    this.snapshots++;
    const ids = this.parts ? [] : [...this.cards.keys()];
    return { schema: this.label, version: this.version, ...(this.life ? { life: this.life } : {}), tables: [{ table: "cards", columns: FAKE_COLUMNS, ids, rows: ids.map((id) => this.cards.get(id)) }] };
  }

  /**
   * Commits a change and sends its delta to every synced socket; `applied`
   * names a mutation in its socket's delta, `skip` a socket that doesn't
   * hear of it (its reply is lost).
   */
  commit({ upsert = [], remove = [] }, { applied, skip } = {}) {
    const from = this.version;
    this.version++;
    for (const row of upsert) {
      this.cards.set(String(row[0]), row);
      this.writtenAt.set(String(row[0]), this.version);
    }
    for (const id of remove) {
      this.cards.delete(id);
      this.removed.push({ id, at: this.version });
    }
    const ids = upsert.map((row) => String(row[0]));
    for (const connection of this.connections) {
      if (connection === skip) continue;
      if (connection.synced !== null) {
        const given = this.#given(connection, ids);
        this.#sync(connection, {
          t: "delta",
          from: connection.synced ?? from,
          to: this.version,
          tables: [{ ...given, remove: [...given.remove, ...remove] }],
          applied: applied?.connection === connection ? [applied.id] : [],
          ...(this.namesChanges ? { changed: ["cards"] } : {}),
        });
        connection.synced = this.version;
      }
      for (const id of connection.subscriptions ?? []) connection.send({ t: "result", id, value: this.cards.size, version: this.version });
    }
  }

  /** A commit that wrote only tables without a visibility rule: the version stays, synced sockets hear the names in an empty delta. */
  commitUnruled(tables) {
    for (const connection of this.connections) {
      if (connection.synced !== null && this.namesChanges) this.#sync(connection, { t: "delta", from: connection.synced, to: connection.synced, tables: [], applied: [], changed: tables });
    }
  }

  /** Sends every synced socket the table's visible IDs at the current version. */
  sendVisible(table = "cards") {
    const rows = table === "cards" ? [...this.cards.keys()].map((id) => [id, this.version]) : [];
    for (const connection of this.connections) if (connection.synced !== null) this.#sync(connection, { t: "visible", version: this.version, table, rows });
  }

  /** Sends every socket a message as is. */
  broadcast(message) {
    for (const connection of this.connections) connection.send(message);
  }
}
