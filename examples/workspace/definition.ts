import { and, asc, eq, inArray } from "drizzle-orm";
import { integer, primaryKey, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineSync, flag, migrations, Refusal, text, visibility, type MethodContext, type ObjectDefinition } from "../shared/define";
import { USER_ID } from "../shared/tokens";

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

export const schema = { members, documents, tasks, assignments };
type WorkspaceSchema = typeof schema;
type Ctx = MethodContext<WorkspaceSchema>;

export type Member = { userId: string; role: "owner" | "member" };
export type Document = { id: string; title: string; ownerNote: string | null; shared: boolean };
export type Task = { id: string; documentId: string; title: string; done: boolean; assignees: string[] };

const ID = /^[a-z0-9-]{8,40}$/;
const id = (args: Parameters<typeof text>[0], key: string) => {
  const value = text(args, key, 40);
  if (!ID.test(value)) throw new Refusal("invalid_args", `${key} must be an ID`);
  return value;
};
const user = (args: Parameters<typeof text>[0], key: string) => {
  const value = text(args, key, 31);
  if (!USER_ID.test(value)) throw new Refusal("invalid_args", `${key} must be a person's name`);
  return value;
};

/** The caller's role, from the members table: the server's rows on the server, the replica's in a tab. */
const roleOf = (ctx: Ctx) => ctx.db.select({ role: members.role }).from(members).where(eq(members.userId, ctx.caller.userId)).get()?.role ?? null;

function member(ctx: Ctx) {
  const role = roleOf(ctx);
  if (!role) throw new Refusal("forbidden", "You aren't a member of this workspace.");
  return role;
}

function owner(ctx: Ctx) {
  if (member(ctx) !== "owner") throw new Refusal("forbidden", "Only the owner does that.");
}

export const workspaceDefinition: ObjectDefinition<WorkspaceSchema> = {
  kind: "workspace",
  schema,
  migrations: migrations([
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
  ]),
  sync: defineSync(schema, {
    roles: ["owner", "member"],
    roleOf: ({ db, caller }) => db.select({ role: members.role }).from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,
    tables: {
      members: visibility(members, { roles: { owner: { rows: all }, member: { rows: all } } }),
      documents: visibility(documents, {
        roles: {
          owner: { rows: all },
          // A private column: a member is never sent it, so `owner_note` is empty in their replica.
          member: { rows: () => eq(documents.shared, true), columns: ["id", "title", "shared"] },
        },
      }),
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
  }),
  methods: {
    members: {
      type: "query",
      run: (ctx) => {
        member(ctx);
        return ctx.db.select().from(members).orderBy(asc(members.userId)).all();
      },
    },
    documents: {
      type: "query",
      run: (ctx) => {
        // The server answers this too, for a tab whose replica isn't ready: the note is selected only for the owner.
        const isOwner = member(ctx) === "owner";
        const rows = isOwner
          ? ctx.db.select().from(documents).orderBy(asc(documents.title)).all()
          : ctx.db
              .select({ id: documents.id, title: documents.title, shared: documents.shared })
              .from(documents)
              .where(eq(documents.shared, true))
              .orderBy(asc(documents.title))
              .all();
        return rows.map((row) => ({ ownerNote: null, ...row }));
      },
    },
    tasks: {
      type: "query",
      run: (ctx) => {
        const isOwner = member(ctx) === "owner";
        const mine = ctx.db.select({ id: assignments.taskId }).from(assignments).where(eq(assignments.userId, ctx.caller.userId));
        const rows = ctx.db
          .select()
          .from(tasks)
          .where(isOwner ? undefined : inArray(tasks.id, mine))
          .orderBy(asc(tasks.title))
          .all();
        const assigned = ctx.db.select().from(assignments).orderBy(asc(assignments.userId)).all();
        return rows.map((task) => ({
          ...task,
          assignees: assigned.filter((row) => row.taskId === task.id && (isOwner || row.userId === ctx.caller.userId)).map((row) => row.userId),
        }));
      },
    },
    /** Every row and column this replica holds, for the example's checks. The server never answers it. */
    replicaDocuments: {
      type: "query",
      run: (ctx) => {
        if (ctx.onServer) throw new Refusal("forbidden", "Only a replica answers this.");
        return ctx.db.select().from(documents).orderBy(asc(documents.title)).all();
      },
    },
    /** The first person to open a workspace becomes its owner. */
    create: {
      type: "mutation",
      run: (ctx) => {
        if (ctx.db.select().from(members).limit(1).get()) throw new Refusal("conflict", "This workspace has an owner.");
        ctx.db.insert(members).values({ userId: ctx.caller.userId, role: "owner" }).run();
        return null;
      },
    },
    addMember: {
      type: "mutation",
      run: (ctx, args) => {
        owner(ctx);
        ctx.db
          .insert(members)
          .values({ userId: user(args, "user"), role: "member" })
          .onConflictDoNothing()
          .run();
        return null;
      },
    },
    /** Revokes access: the person's assignments go with their membership. */
    removeMember: {
      type: "mutation",
      run: (ctx, args) => {
        owner(ctx);
        const userId = user(args, "user");
        if (userId === ctx.caller.userId) throw new Refusal("conflict", "The owner stays.");
        ctx.db.delete(assignments).where(eq(assignments.userId, userId)).run();
        ctx.db.delete(members).where(eq(members.userId, userId)).run();
        return null;
      },
    },
    /** A document, its first task and who does it, in one transaction. */
    plan: {
      type: "mutation",
      run: (ctx, args) => {
        owner(ctx);
        const documentId = id(args, "documentId");
        const taskId = id(args, "taskId");
        const assignee = user(args, "assignee");
        if (!ctx.db.select().from(members).where(eq(members.userId, assignee)).get()) throw new Refusal("invalid_args", "That person isn't a member.");
        const note =
          typeof args === "object" && args !== null && !Array.isArray(args) && typeof args.ownerNote === "string" && args.ownerNote
            ? args.ownerNote.slice(0, 500)
            : null;
        ctx.db
          .insert(documents)
          .values({ id: documentId, title: text(args, "title", 200), ownerNote: note, shared: flag(args, "shared") })
          .run();
        ctx.db
          .insert(tasks)
          .values({ id: taskId, documentId, title: text(args, "taskTitle", 200), done: false })
          .run();
        ctx.db.insert(assignments).values({ taskId, userId: assignee }).run();
        return null;
      },
    },
    /** Gives a task to one person, taking it from whoever had it. */
    assign: {
      type: "mutation",
      run: (ctx, args) => {
        owner(ctx);
        const taskId = id(args, "taskId");
        const assignee = user(args, "user");
        if (!ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()) throw new Refusal("not_found", "That task is gone.");
        if (!ctx.db.select().from(members).where(eq(members.userId, assignee)).get()) throw new Refusal("invalid_args", "That person isn't a member.");
        ctx.db.delete(assignments).where(eq(assignments.taskId, taskId)).run();
        ctx.db.insert(assignments).values({ taskId, userId: assignee }).run();
        return null;
      },
    },
    setShared: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        owner(ctx);
        ctx.db
          .update(documents)
          .set({ shared: flag(args, "shared") })
          .where(eq(documents.id, id(args, "documentId")))
          .run();
        return null;
      },
    },
    renameDocument: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        owner(ctx);
        ctx.db
          .update(documents)
          .set({ title: text(args, "title", 200) })
          .where(eq(documents.id, id(args, "documentId")))
          .run();
        return null;
      },
    },
    /** The owner, or a person the task is assigned to. */
    setDone: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        const role = member(ctx);
        const taskId = id(args, "taskId");
        const assigned = ctx.db
          .select()
          .from(assignments)
          .where(and(eq(assignments.taskId, taskId), eq(assignments.userId, ctx.caller.userId)))
          .get();
        if (role !== "owner" && !assigned) throw new Refusal("forbidden", "That task isn't yours.");
        if (!ctx.db.select().from(tasks).where(eq(tasks.id, taskId)).get()) throw new Refusal("not_found", "That task is gone.");
        ctx.db
          .update(tasks)
          .set({ done: flag(args, "done") })
          .where(eq(tasks.id, taskId))
          .run();
        return null;
      },
    },
  },
};
