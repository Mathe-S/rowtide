import { raiseVersion } from "@rowtide/sync/cloudflare";
import { routeSync, signedTokens, SyncObject } from "../../src/drizzle/cloudflare/index.ts";
import { definition } from "./definition.mjs";

/**
 * The test Worker that is deployed (README.md): the examples' routes and
 * object over made-up rows, closed to anyone without its key, and with a
 * daily cap on what it can cost.
 *
 * - No secrets set, no answer: it can't be deployed open by mistake.
 * - Signing in takes the key. Everything else takes a token, checked here
 *   before an object is reached, so a stranger wakes none.
 * - There are `OBJECTS` objects and no more. Each counts the rows it reads
 *   and writes, and refuses everything for the rest of the UTC day once it
 *   passed `MAX_WRITTEN` or `MAX_READ`. All of them at their cap every day
 *   of a month stay within what Cloudflare's paid plan includes
 *   (50 million rows written and 25 billion read, in December 2026).
 */

const OBJECTS = ["one", "two"];
const MAX_WRITTEN = 750_000;
const MAX_READ = 300_000_000;
/** Above the 32 MiB of a Workers WebSocket message, so that what `sizes` meets is Cloudflare's limit and not the kit's 1 MB. */
const MAX_CALL_BYTES = 40 * 1024 * 1024;

const today = () => new Date().toISOString().slice(0, 10);

/** Counts what a storage's statements read and wrote, per UTC day, in the storage itself. */
class Meter {
  #exec;
  #sql;
  #open = [];
  #total;

  constructor(storage, limits) {
    this.limits = limits;
    this.#sql = storage.sql;
    this.#exec = storage.sql.exec.bind(storage.sql);
    storage.sql.exec = (...args) => {
      const cursor = this.#exec(...args);
      this.#open.push(cursor);
      return cursor;
    };
    this.#table();
    this.#total = this.#exec("SELECT day, read, written FROM _live").toArray()[0] ?? { day: today(), read: 0, written: 0 };
  }

  #table() {
    this.#exec("CREATE TABLE IF NOT EXISTS _live (id INTEGER PRIMARY KEY CHECK (id = 1), day TEXT NOT NULL, read INTEGER NOT NULL, written INTEGER NOT NULL)");
  }

  /** Takes in the statements that are done: a cursor knows its rows only once it has been read. */
  count() {
    if (this.#total.day !== today()) this.#total = { day: today(), read: 0, written: 0 };
    for (const cursor of this.#open.splice(0)) {
      this.#total.read += cursor.rowsRead;
      this.#total.written += cursor.rowsWritten;
    }
    return { ...this.#total };
  }

  get spent() {
    const { read, written } = this.count();
    return read >= this.limits.read || written >= this.limits.written;
  }

  /** Kept, as the object forgets it when it sleeps. Written only after something was, which its own row counts with. */
  save() {
    const before = this.#total.written;
    const { read, written } = this.count();
    if (written !== before || read >= this.#saved + 10_000) this.#store();
  }
  #saved = 0;

  #store() {
    const { day, read, written } = this.#total;
    this.#saved = read;
    this.#total.written++;
    this.#exec("INSERT INTO _live (id, day, read, written) VALUES (1, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET day = excluded.day, read = excluded.read, written = excluded.written", day, read, written + 1);
  }

  /** After the storage was emptied: what was spent today stays spent. */
  keep() {
    this.#open = [];
    this.#table();
    this.#store();
  }

  get size() {
    return this.#sql.databaseSize;
  }
}

const SPENT = { code: "forbidden", data: "Today's cap is used up." };
const verify = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);

export class LiveObject extends SyncObject {
  #meter;
  /** Another one after every start of the object. */
  #instance = crypto.randomUUID();
  #startedAt = Date.now();

  constructor(ctx, env) {
    // Before anything else runs a statement.
    const meter = new Meter(ctx.storage, { read: Number(env.MAX_READ ?? MAX_READ), written: Number(env.MAX_WRITTEN ?? MAX_WRITTEN) });
    super(ctx, env, definition, { verify, maxCallBytes: MAX_CALL_BYTES });
    this.#meter = meter;
  }

  async #within(run, spent) {
    if (this.#meter.spent) return spent();
    try {
      return await run();
    } finally {
      this.#meter.save();
    }
  }

  fetch(request) {
    return this.#within(
      () => super.fetch(request),
      () => Response.json({ error: SPENT }, { status: 403 }),
    );
  }
  webSocketMessage(ws, data) {
    return this.#within(
      () => super.webSocketMessage(ws, data),
      () => ws.close(1008, "cap"),
    );
  }

  // ---- For the key's holder ---------------------------------------------------

  async stats() {
    const { read, written } = this.#meter.count();
    return {
      instance: this.#instance,
      startedAt: this.#startedAt,
      build: this.env.BUILD?.id ?? null,
      sockets: this.ctx.getWebSockets().length,
      read,
      written,
      limits: this.#meter.limits,
      bytes: this.#meter.size,
      logged: this.ctx.storage.sql.exec("SELECT count(*) AS n FROM _changes").one().n,
    };
  }

  /** Writes one row over and over, each a commit of its own: what the change log keeps of a busy row. No socket is told. */
  async busy({ times }) {
    return this.#within(
      () => {
        const { sql } = this.ctx.storage;
        for (let at = 0; at < Math.min(times, 10_000); at++) {
          this.ctx.storage.transactionSync(() => {
            raiseVersion(sql, Date.now());
            sql.exec("INSERT INTO rows (id, owner, body) VALUES ('busy', 'editor', ?) ON CONFLICT (id) DO UPDATE SET body = excluded.body", String(at));
          });
        }
        return this.stats();
      },
      () => ({ error: SPENT }),
    );
  }

  /** Empties the object, but for what it has spent today, and starts it anew. */
  async reset() {
    for (const ws of this.ctx.getWebSockets()) ws.close(1012, "reset");
    this.#meter.count();
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    this.#meter.keep();
    await this.ctx.storage.sync();
    // Once this answer is out.
    setTimeout(() => this.ctx.abort("reset"), 50);
    return { ok: true };
  }
}

const CONTROLS = ["stats", "busy", "reset"];
const encoder = new TextEncoder();
const digest = (text) => crypto.subtle.digest("SHA-256", encoder.encode(text));

async function hasKey(request, env) {
  const [given, wanted] = await Promise.all([digest(request.headers.get("x-live-key") ?? ""), digest(env.LIVE_KEY)]);
  return crypto.subtle.timingSafeEqual(given, wanted);
}

async function serve(request, env) {
  if (!env.LIVE_KEY || !env.TOKEN_SECRET) return new Response("Not set up", { status: 503 });
  const { pathname } = new URL(request.url);
  const [area, name, operation] = pathname.split("/").filter(Boolean);
  if (pathname === "/login" || area === "control") {
    if (!(await hasKey(request, env)) || request.method !== "POST") return new Response("Forbidden", { status: 403 });
    const body = await request.json().catch(() => ({}));
    if (area !== "control") return Response.json({ token: await signedTokens(env.TOKEN_SECRET).issue(String(body.user)) });
    if (!OBJECTS.includes(name) || !CONTROLS.includes(operation)) return new Response("Not found", { status: 404 });
    return Response.json(await env.LIVE.get(env.LIVE.idFromName(name))[operation](body));
  }
  const allow = (object) => OBJECTS.includes(object.name);
  return (await routeSync(request, env, { live: "LIVE" }, { verify, allow })) ?? new Response("Not found", { status: 404 });
}

export default { fetch: serve };
