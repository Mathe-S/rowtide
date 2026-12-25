import { and, asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineObject, flag, notSent, optional, Refusal, text } from "@rowtide/sync/drizzle";
import { routeSync, signedTokens, syncObject, type Verify } from "@rowtide/sync/drizzle/cloudflare";

/** Compiled for docs/existing-app.md, and run by test/workers/existing-app.workers.mjs. */

// What stands for the application's own code: its tables in D1, and its sign-in.
export const oldTasks = sqliteTable("tasks", {
  id: textColumn("id").primaryKey(),
  teamId: textColumn("team_id").notNull(),
  title: textColumn("title").notNull(),
  done: integer("done", { mode: "boolean" }).notNull(),
  leadNote: textColumn("lead_note"),
  createdAt: integer("created_at").notNull(),
});
export const memberships = sqliteTable("memberships", { userId: textColumn("user_id").notNull(), teamId: textColumn("team_id").notNull(), role: textColumn("role", { enum: ["lead", "member"] }).notNull() });
declare function sessionOf(request: Request, env: Env): Promise<{ userId: string } | null>;
declare const app: { fetch(request: Request, env: Env): Promise<Response> };

// #region model
const members = sqliteTable("members", {
  userId: textColumn("user_id").primaryKey(),
  role: textColumn("role", { enum: ["lead", "member"] }).notNull(),
});
const tasks = sqliteTable("tasks", {
  id: textColumn("id").primaryKey(),
  title: textColumn("title").notNull(),
  done: integer("done", { mode: "boolean" }).notNull(),
  leadNote: textColumn("lead_note"),
  createdAt: integer("created_at").notNull(),
});
export type Role = typeof members.$inferSelect.role;
export type Task = Omit<typeof tasks.$inferSelect, "leadNote"> & { leadNote?: string | null };
const id = text(36, /^[a-z0-9-]{8,36}$/);

export const team = defineObject({
  kind: "team",
  schema: { members, tasks },
  migrations: [
    {
      tag: "0000_team",
      sql: `CREATE TABLE members (user_id TEXT PRIMARY KEY NOT NULL, role TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, title TEXT NOT NULL, done INTEGER NOT NULL, lead_note TEXT, created_at INTEGER NOT NULL)`,
    },
  ],
  roles: ["lead", "member"],
  roleOf: ({ db, caller }) => db.select().from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,
  visibility: {
    members: notSent("roles are kept for roleOf; the page has its own list of people"),
    tasks: { lead: all, member: { rows: all, columns: ["id", "title", "done", "createdAt"] } },
  },
  methods: ({ query, mutation }) => ({
    list: query(({ db, role }): Task[] => {
      const { leadNote, ...shown } = { id: tasks.id, title: tasks.title, done: tasks.done, createdAt: tasks.createdAt, leadNote: tasks.leadNote };
      // `visibility` filters replicas. The server answers this query too, so it leaves the note out itself.
      const rows = role === "lead" ? db.select({ ...shown, leadNote }).from(tasks) : db.select(shown).from(tasks);
      return rows.orderBy(asc(tasks.createdAt), asc(tasks.id)).all();
    }),
    add: mutation({
      instant: true,
      args: { id, title: text(200) },
      run: ({ db, now }, task) => void db.insert(tasks).values({ ...task, done: false, createdAt: now }).run(),
    }),
    check: mutation({
      instant: true,
      args: { id, done: flag },
      run: ({ db }, { id, done }) => void db.update(tasks).set({ done }).where(eq(tasks.id, id)).run(),
    }),
    note: mutation({
      instant: true,
      args: { id, text: optional(text(2_000)) }, // Left out, it clears the note: `text` refuses "".
      run({ db, role }, { id, text }) {
        if (role !== "lead") throw new Refusal("forbidden", "Only a lead writes this.");
        db.update(tasks).set({ leadNote: text ?? null }).where(eq(tasks.id, id)).run();
      },
    }),
  }),
});
// #endregion model

type Env = { DB: D1Database; TOKEN_SECRET: string; TEAM: DurableObjectNamespace<TeamObject> };

// #region object
const verify: Verify<Env> = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);
const MOVED = "moved from D1";

/** What it adds is for your Worker, over RPC. No browser can call it, and it checks no one: your Worker does. */
export class TeamObject extends syncObject(team, { verify }) {
  /** What your own database says of a person: their role here, or null for none. An open page hears of it at once. */
  setRole(userId: string, role: Role | null): void {
    if ((this.db.select().from(members).where(eq(members.userId, userId)).get()?.role ?? null) === role) return;
    this.write((db) => {
      if (role === null) db.delete(members).where(eq(members.userId, userId)).run();
      else db.insert(members).values({ userId, role }).onConflictDoUpdate({ target: members.userId, set: { role } }).run();
    });
  }

  hasMoved(): boolean {
    return this.ctx.storage.kv.get(MOVED) === true;
  }

  /** The rows you have, once: the mark is written in their transaction. */
  move(rows: (typeof tasks.$inferSelect)[]): void {
    this.write((db) => {
      if (this.hasMoved()) return;
      for (const row of rows) db.insert(tasks).values(row).run();
      this.ctx.storage.kv.put(MOVED, true);
    });
  }
}
// #endregion object

// #region enter
/** Your own rule, whatever it is: what this person is in this team, or null. */
async function roleIn(env: Env, userId: string, teamId: string): Promise<Role | null> {
  const found = await drizzle(env.DB).select().from(memberships).where(and(eq(memberships.userId, userId), eq(memberships.teamId, teamId))).get();
  return found?.role ?? null;
}

/** Whether they may open the team's object. Then it has the old rows and their role before they reach it. */
async function enter(env: Env, userId: string, teamId: string): Promise<boolean> {
  const role = await roleIn(env, userId, teamId);
  if (!role) return false;
  const object = env.TEAM.get(env.TEAM.idFromName(teamId));
  if (!(await object.hasMoved())) {
    const rows = await drizzle(env.DB).select().from(oldTasks).where(eq(oldTasks.teamId, teamId)).all();
    await object.move(rows.map(({ teamId: _teamId, ...task }) => task));
  }
  await object.setRole(userId, role);
  return true;
}
// #endregion enter

// #region session
/** For a sign-in that has the team and the role: one ID for all that tells people apart. As JSON, because a name may have any character. */
export const idOf = (session: { userId: string; team: string; role: Role }): string => JSON.stringify([session.team, session.role, session.userId]);

/** `roleIn` for such an ID. Your server signed it, so it says what the session said. */
export function roleOfId(id: string, team: string): Role | null {
  const [theirs, role] = JSON.parse(id) as [string, Role, string];
  return theirs === team ? role : null;
}
// #endregion session

// #region worker
/** `POST /api/sync-token`, behind your own sign-in: a cookie, say. */
export async function token(request: Request, env: Env): Promise<Response> {
  const session = await sessionOf(request, env);
  if (!session) return new Response(null, { status: 401 });
  return new Response(await signedTokens(env.TOKEN_SECRET).issue(session.userId), { headers: { "cache-control": "no-store" } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const answer = await routeSync(request, env, { team: "TEAM" }, { verify, allow: ({ name }, caller, env) => enter(env, caller.userId, name) });
    return answer ?? app.fetch(request, env); // All you had: Hono, say, with the token's route.
  },
};
// #endregion worker

// #region name
/** An object's name for any text. The server makes it, and tells the page. */
export async function nameFor(text: string): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return [...hash].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
// #endregion name
