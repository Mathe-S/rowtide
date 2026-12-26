import { and, asc, eq, inArray } from "drizzle-orm";
import { integer, primaryKey, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineObject, flag, optional, Refusal, text, visibility, type MethodContext } from "@rowtide/sync/drizzle";

/**
 * A workspace: one object, `workspace/<name>`, with an owner and members.
 * Each person's replica holds only what their role may see:
 *
 * | Table       | Owner      | Member                                        |
 * |-------------|------------|-----------------------------------------------|
 * | members     | every row  | every row                                     |
 * | documents   | every row  | shared documents, without `owner_note`        |
 * | tasks       | every row  | tasks assigned to them                        |
 * | assignments | every row  | their own                                     |
 *
 * So one transaction on the server reaches three replicas as three
 * different sets of rows. A person removed from `members` has no role, and
 * their replica is deleted.
 */

export const members = sqliteTable("members", {
  userId: textColumn("user_id").primaryKey(),
  role: textColumn("role", { enum: ["owner", "member"] }).notNull(),
});

export const documents = sqliteTable("documents", {
  id: textColumn("id").primaryKey(),
  title: textColumn("title").notNull(),
  /** For the owner only: never sent to a member's replica. */
  ownerNote: textColumn("owner_note"),
  shared: integer("shared", { mode: "boolean" }).notNull(),
});

export const tasks = sqliteTable("tasks", {
  id: textColumn("id").primaryKey(),
  documentId: textColumn("document_id").notNull(),
  title: textColumn("title").notNull(),
  done: integer("done", { mode: "boolean" }).notNull(),
});

export const assignments = sqliteTable(
  "assignments",
  {
    taskId: textColumn("task_id").notNull(),
    userId: textColumn("user_id").notNull(),
  },
  (table) => [primaryKey({ columns: [table.taskId, table.userId] })],
);

const schema = { members, documents, tasks, assignments };
type Ctx = MethodContext<typeof schema>;

export type Member = { userId: string; role: "owner" | "member" };
export type Document = { id: string; title: string; ownerNote: string | null; shared: boolean };
export type Task = { id: string; documentId: string; title: string; done: boolean; assignees: string[] };

const id = text(40, /^[a-z0-9-]{8,40}$/);
const title = text(200);
const person = text(31, /^[a-z][a-z0-9-]{1,30}$/);

function ownerOnly({ role }: Pick<Ctx, "role">) {
  if (role !== "owner") throw new Refusal("forbidden", "Only the owner does that.");
}
const isMember = ({ db }: Pick<Ctx, "db">, userId: string) => db.select().from(members).where(eq(members.userId, userId)).get() !== undefined;
const hasTask = ({ db }: Pick<Ctx, "db">, taskId: string) => db.select().from(tasks).where(eq(tasks.id, taskId)).get() !== undefined;

export const workspace = defineObject({
  kind: "workspace",
  schema,
  migrations: [
    {
      tag: "0000_workspace",
      sql: `CREATE TABLE members (
  user_id TEXT PRIMARY KEY NOT NULL,
  role TEXT NOT NULL
);
--> statement-breakpoint
CREATE TABLE documents (
  id TEXT PRIMARY KEY NOT NULL,
  title TEXT NOT NULL,
  owner_note TEXT,
  shared INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  document_id TEXT NOT NULL,
  title TEXT NOT NULL,
  done INTEGER NOT NULL
);
--> statement-breakpoint
CREATE TABLE assignments (
  task_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (task_id, user_id)
)`,
    },
  ],
  roles: ["owner", "member"],
  roleOf: ({ db, caller }) => db.select({ role: members.role }).from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,
  visibility: {
    members: { owner: all, member: all },
    documents: {
      owner: all,
      // A private column: a member is never sent it, so `owner_note` is empty in their replica.
      member: { rows: () => eq(documents.shared, true), columns: ["id", "title", "shared"] },
    },
    tasks: visibility(tasks, {
      roles: {
        owner: { rows: all },
        member: {
          rows: (caller, db) => inArray(tasks.id, db.select({ id: assignments.taskId }).from(assignments).where(eq(assignments.userId, caller.userId))),
        },
      },
      // Which tasks a member sees changes when assignments are written, though no task row is.
      dependsOn: [assignments],
    }),
    assignments: visibility(assignments, {
      roles: { owner: { rows: all }, member: { rows: all, scoped: true } },
      // Scoped: a member holds only the rows whose `user_id` is theirs.
      scope: { column: assignments.userId, is: "userId" },
    }),
  },
  methods: ({ query, mutation }) => ({
    members: query(({ db }): Member[] => db.select().from(members).orderBy(asc(members.userId)).all()),
    documents: query(({ db, role }): Document[] => {
      // The server answers this too, for a tab whose replica isn't ready: the note is selected only for the owner.
      if (role === "owner") return db.select().from(documents).orderBy(asc(documents.title)).all();
      const shown = { id: documents.id, title: documents.title, shared: documents.shared };
      const rows = db.select(shown).from(documents).where(eq(documents.shared, true)).orderBy(asc(documents.title)).all();
      return rows.map((row) => ({ ...row, ownerNote: null }));
    }),
    tasks: query(({ db, role, caller }): Task[] => {
      const mine = role === "owner" ? undefined : eq(assignments.userId, caller.userId);
      const assigned = db.select().from(assignments).where(mine).orderBy(asc(assignments.userId)).all();
      const seen = mine && inArray(tasks.id, db.select({ id: assignments.taskId }).from(assignments).where(mine));
      const rows = db.select().from(tasks).where(seen).orderBy(asc(tasks.title)).all();
      return rows.map((task) => ({ ...task, assignees: assigned.filter((row) => row.taskId === task.id).map((row) => row.userId) }));
    }),
    /** Every row and column this replica holds, for the example's checks. The server never answers it. */
    replicaDocuments: query(({ db, onServer }): Document[] => {
      if (onServer) throw new Refusal("forbidden", "Only a replica answers this.");
      return db.select().from(documents).orderBy(asc(documents.title)).all();
    }),
    /** The first person to open a workspace becomes its owner: they have no role in it yet. */
    create: mutation({
      anyone: true,
      run({ db, caller }) {
        if (db.select().from(members).limit(1).get()) throw new Refusal("conflict", "This workspace has an owner.");
        db.insert(members).values({ userId: caller.userId, role: "owner" }).run();
      },
    }),
    addMember: mutation({
      args: { user: person },
      run(ctx, { user }) {
        ownerOnly(ctx);
        ctx.db.insert(members).values({ userId: user, role: "member" }).onConflictDoNothing().run();
      },
    }),
    /** Revokes access: the person's assignments go with their membership. */
    removeMember: mutation({
      args: { user: person },
      run(ctx, { user }) {
        ownerOnly(ctx);
        if (user === ctx.caller.userId) throw new Refusal("conflict", "The owner stays.");
        ctx.db.delete(assignments).where(eq(assignments.userId, user)).run();
        ctx.db.delete(members).where(eq(members.userId, user)).run();
      },
    }),
    /** A document, its first task and who does it, in one transaction. */
    plan: mutation({
      args: { documentId: id, taskId: id, title, ownerNote: optional(text(500)), shared: flag, taskTitle: title, assignee: person },
      run(ctx, { documentId, taskId, title, ownerNote, shared, taskTitle, assignee }) {
        ownerOnly(ctx);
        if (!isMember(ctx, assignee)) throw new Refusal("invalid_args", "That person isn't a member.");
        ctx.db.insert(documents).values({ id: documentId, title, ownerNote, shared }).run();
        ctx.db.insert(tasks).values({ id: taskId, documentId, title: taskTitle, done: false }).run();
        ctx.db.insert(assignments).values({ taskId, userId: assignee }).run();
      },
    }),
    /** Gives a task to one person, taking it from whoever had it. */
    assign: mutation({
      args: { taskId: id, user: person },
      run(ctx, { taskId, user }) {
        ownerOnly(ctx);
        if (!hasTask(ctx, taskId)) throw new Refusal("not_found", "That task is gone.");
        if (!isMember(ctx, user)) throw new Refusal("invalid_args", "That person isn't a member.");
        ctx.db.delete(assignments).where(eq(assignments.taskId, taskId)).run();
        ctx.db.insert(assignments).values({ taskId, userId: user }).run();
      },
    }),
    setShared: mutation({
      instant: true,
      args: { documentId: id, shared: flag },
      run(ctx, { documentId, shared }) {
        ownerOnly(ctx);
        ctx.db.update(documents).set({ shared }).where(eq(documents.id, documentId)).run();
      },
    }),
    renameDocument: mutation({
      instant: true,
      args: { documentId: id, title },
      run(ctx, { documentId, title }) {
        ownerOnly(ctx);
        ctx.db.update(documents).set({ title }).where(eq(documents.id, documentId)).run();
      },
    }),
    /** The owner, or a person the task is assigned to. */
    setDone: mutation({
      instant: true,
      args: { taskId: id, done: flag },
      run(ctx, { taskId, done }) {
        const mine = and(eq(assignments.taskId, taskId), eq(assignments.userId, ctx.caller.userId));
        if (ctx.role !== "owner" && !ctx.db.select().from(assignments).where(mine).get()) throw new Refusal("forbidden", "That task isn't yours.");
        if (!hasTask(ctx, taskId)) throw new Refusal("not_found", "That task is gone.");
        ctx.db.update(tasks).set({ done }).where(eq(tasks.id, taskId)).run();
      },
    }),
  }),
});
