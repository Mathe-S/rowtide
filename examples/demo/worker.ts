import { DurableObject } from "cloudflare:workers";
import { Refusal } from "@rowtide/sync/drizzle";
import { signedTokens, syncObject, syncWorker, type Verify } from "@rowtide/sync/drizzle/cloudflare";
import { sql } from "drizzle-orm";
import { board, cards, usage } from "./board";
import { refusedTitle } from "./filter";
import { between } from "./parts";

/**
 * The public demo's Worker. Anyone may use it, so what they can do is
 * bounded, and README.md adds up what that can cost:
 *
 * - A board exists only if this Worker made it: its name carries its end
 *   and a signature. It lives a day; then its rows are deleted.
 * - So many boards a day; so many writes, messages, cards and connections a
 *   board; so many requests a minute from an address.
 * - A title goes through a filter only the server has (filter.ts).
 */

type Env = {
  BOARD: DurableObjectNamespace;
  LEDGER: DurableObjectNamespace<Ledger>;
  REQUESTS: RateLimit;
  NEW_BOARDS: RateLimit;
  TOKEN_SECRET: string;
  BOARDS_PER_DAY: number;
};

const BOARD_HOURS = 24;
const MAX_WRITES = 500;
/** Requests and messages, also those that are refused. */
const MAX_ASKED = 2_000;
const MAX_CONNECTIONS = 20;
const MAX_MESSAGE = 16_384;
/** A connection's messages: this many at once, and so many a second after that. */
const BURST = 40;
const PER_SECOND = 4;

const verify: Verify<Env> = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);

// ---- Boards ---------------------------------------------------------------------

/** `<when it ends, in minutes>-<random>-<signature>`, all in base 16. */
async function signatureOf(env: Env, name: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(`board:${env.TOKEN_SECRET}`), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const bytes = new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(name)));
  return hex(bytes.slice(0, 8));
}
const hex = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
const endOf = (name: string) => parseInt(name.split("-")[0] ?? "", 16) * 60_000;

export async function makeName(env: Env, now = Date.now()): Promise<string> {
  const start = `${Math.ceil(now / 60_000 + BOARD_HOURS * 60).toString(16)}-${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
  return `${start}-${await signatureOf(env, start)}`;
}

/** Whether this Worker made the name, and its board hasn't ended. */
export async function isBoard(env: Env, name: string, now = Date.now()): Promise<boolean> {
  const [, start, signature] = /^([0-9a-f]+-[0-9a-f]{16})-([0-9a-f]{16})$/.exec(name) ?? [];
  return start !== undefined && signature === (await signatureOf(env, start)) && endOf(name) > now;
}

const FIRST_CARDS = [
  ["Drag this card to Doing", "todo", 2],
  ["Go offline, then move a card", "todo", 3],
  ["Add a card with a web address in it", "todo", 4],
  ["Open this board in a second tab", "doing", 0],
  ["Start a board", "done", 0],
] as const;

export class Board extends syncObject<typeof board.schema, typeof board.methods, Env>(board, {
  verify,
  maxCallBytes: MAX_MESSAGE,
  guard({ db }, { args }) {
    const { title } = args as { title?: string };
    const refused = title === undefined ? null : refusedTitle(title);
    if (refused) throw new Refusal("invalid_args", refused);
    if ((db.select().from(usage).get()?.writes ?? 0) >= MAX_WRITES) throw new Refusal("forbidden", `This board has had its ${MAX_WRITES} changes. Start another one.`);
    db.insert(usage).values({ id: 1, writes: 1 }).onConflictDoUpdate({ target: usage.id, set: { writes: sql`${usage.writes} + 1` } }).run();
  },
}) {
  #allowance = new WeakMap<WebSocket, { left: number; at: number }>();

  #asked = this.ctx.storage.kv.get<number>("asked") ?? 0;

  /** Counts one more request or message; false once the board has had them all. Kept each time: the object forgets it when it sleeps, which it does after ten quiet seconds. */
  #counted(): boolean {
    if (this.#asked >= MAX_ASKED) return false;
    this.#asked++;
    this.ctx.storage.kv.put("asked", this.#asked);
    return true;
  }

  override async fetch(request: Request): Promise<Response> {
    if (!this.#counted()) return said(429, { error: { code: "forbidden", data: "This board has been used up. Start another one." } });
    const name = decodeURIComponent(new URL(request.url).pathname.split("/")[3] ?? "");
    // Its first visit: some cards, and the time it ends.
    if ((await this.ctx.storage.getAlarm()) === null) {
      await this.ctx.storage.setAlarm(endOf(name));
      this.write((db) => {
        let place = "";
        FIRST_CARDS.forEach(([title, column, priority], at) => {
          place = between(place, null);
          db.insert(cards).values({ id: `first-card-${at}`, title, column, priority, place, author: "demo", createdAt: at }).run();
        });
      });
    }
    if (this.ctx.getWebSockets().length >= MAX_CONNECTIONS && request.headers.get("upgrade")) return new Response("This board is full", { status: 429 });
    return super.fetch(request);
  }

  override async webSocketMessage(ws: WebSocket, data: string | ArrayBuffer): Promise<void> {
    const now = Date.now();
    const before = this.#allowance.get(ws) ?? { left: BURST, at: now };
    const left = Math.min(BURST, before.left + ((now - before.at) / 1000) * PER_SECOND) - 1;
    this.#allowance.set(ws, { left, at: now });
    const size = typeof data === "string" ? data.length : data.byteLength;
    if (left < 0 || size > MAX_MESSAGE || !this.#counted()) return ws.close(1008, "too much");
    return super.webSocketMessage(ws, data);
  }

  /** The board's end. Nothing sets another alarm: no one reaches it again. */
  override async alarm(): Promise<void> {
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, "the board has ended");
    await this.ctx.storage.deleteAll();
  }
}

/** Counts the boards made each day, for the demo as a whole. */
export class Ledger extends DurableObject<Env> {
  take(): boolean {
    const day = new Date().toISOString().slice(0, 10);
    const kept = this.ctx.storage.kv.get<{ day: string; made: number }>("boards");
    const made = kept?.day === day ? kept.made : 0;
    if (made >= Number(this.env.BOARDS_PER_DAY)) return false;
    this.ctx.storage.kv.put("boards", { day, made: made + 1 });
    return true;
  }
}

// ---- The Worker -------------------------------------------------------------------

const said = (status: number, body: unknown, headers: HeadersInit = {}) => Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/** The address limits count by: an IPv6 network is one customer, not one address. */
function addressOf(request: Request): string {
  const address = request.headers.get("cf-connecting-ip") ?? "local";
  if (!address.includes(":")) return address;
  // `::` stands for as many zeros as are missing.
  const [head, tail] = address.split("::").map((part) => part.split(":").filter(Boolean));
  const zeros = tail ? Array.from({ length: 8 - head!.length - tail.length }, () => "0") : [];
  return [...head!, ...zeros, ...(tail ?? [])].slice(0, 4).join(":");
}

const COOKIE = "visitor";
const VISIT_SECONDS = 30 * 24 * 3600;
const visits = (env: Env) => signedTokens(`visit:${env.TOKEN_SECRET}`, { seconds: VISIT_SECONDS });

/** Who is asking, by a cookie only the server reads, or a new visitor; and a token for sync. */
async function session(request: Request, env: Env): Promise<Response> {
  const cookie = new RegExp(`(?:^|; )${COOKIE}=([^;]+)`).exec(request.headers.get("cookie") ?? "")?.[1];
  const known = cookie ? await visits(env).verify(cookie).catch(() => null) : null;
  const person = known?.userId ?? `visitor-${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  const token = await signedTokens(env.TOKEN_SECRET).issue(person);
  const headers: Record<string, string> = known ? {} : { "set-cookie": `${COOKIE}=${await visits(env).issue(person)}; Path=/; Max-Age=${VISIT_SECONDS}; HttpOnly; SameSite=Lax${secure}` };
  return said(200, { person, token }, headers);
}

async function newBoard(request: Request, env: Env): Promise<Response> {
  if (!(await env.NEW_BOARDS.limit({ key: addressOf(request) })).success) return said(429, { problem: "That was many boards. Try again in a minute." });
  const made = await env.LEDGER.get(env.LEDGER.idFromName("boards")).take();
  if (!made) return said(429, { problem: "Today's boards are all taken. Come back after midnight, UTC." });
  return said(200, { name: await makeName(env) });
}

const worker = syncWorker<Env>({ board: "BOARD" }, {
  verify,
  maxCallBytes: MAX_MESSAGE,
  allow: ({ name }, _caller, env) => isBoard(env, name),
  fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method === "POST" && pathname === "/api/session") return session(request, env);
    if (request.method === "POST" && pathname === "/api/boards") return newBoard(request, env);
    return said(404, { problem: "Not found" });
  },
});

export default {
  async fetch(request, env, ctx) {
    if (!env.TOKEN_SECRET) return said(503, { problem: "The demo isn't set up." });
    if (!(await env.REQUESTS.limit({ key: addressOf(request) })).success) return said(429, { problem: "Too many requests. Try again in a minute." });
    return worker.fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
