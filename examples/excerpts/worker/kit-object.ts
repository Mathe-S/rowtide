import { asc, eq, isNull, sum } from "drizzle-orm";
import { integer as integerColumn, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineObject, flag, integer, notSent, oneOf, optional, Refusal, scope, text, type StandardSchema } from "@rowtide/sync/drizzle";

/** Compiled for docs/kit.md: one object with everything a definition may say. */

const members = sqliteTable("members", {
  userId: textColumn("user_id").primaryKey(),
  role: textColumn("role", { enum: ["owner", "member"] }).notNull(),
});
const tasks = sqliteTable("tasks", {
  id: textColumn("id").primaryKey(),
  projectId: textColumn("project_id").notNull(),
  title: textColumn("title").notNull(),
  size: integerColumn("size").notNull(),
  hiddenAt: integerColumn("hidden_at"),
});
const audit = sqliteTable("audit", { id: textColumn("id").primaryKey(), what: textColumn("what").notNull() });

/** Stands for a schema of Zod, Valibot or ArkType, which this repository doesn't install. */
declare const renaming: StandardSchema<{ id: string; projectId: string; title: string }>;

const id = text(36, /^[a-z0-9-]{8,36}$/);
const isId = (args: unknown) => typeof args === "string" && args.length <= 36;

export const planner = defineObject({
  kind: "planner",
  schema: { members, tasks, audit },
  migrations: [
    {
      tag: "0000_planner",
      sql: `CREATE TABLE members (user_id TEXT PRIMARY KEY NOT NULL, role TEXT NOT NULL);
--> statement-breakpoint
CREATE TABLE tasks (id TEXT PRIMARY KEY NOT NULL, project_id TEXT NOT NULL, title TEXT NOT NULL, size INTEGER NOT NULL, hidden_at INTEGER);
--> statement-breakpoint
CREATE TABLE audit (id TEXT PRIMARY KEY NOT NULL, what TEXT NOT NULL)`,
    },
  ],
  // #region roles
  roles: ["owner", "member"],
  roleOf: ({ db, caller }) => db.select().from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,
  // #endregion roles
  // #region visibility
  visibility: {
    members: { owner: all, member: all },
    tasks: {
      owner: all,
      member: { rows: () => isNull(tasks.hiddenAt), columns: ["id", "projectId", "title", "size"] },
    },
    audit: notSent("only the server reads it"),
  },
  // Any text; another one with every change to a condition above.
  rulesRevision: "2: members don't see hidden tasks",
  // #endregion visibility
  // #region scopes
  scopes: {
    project: { args: isId, tables: { tasks: (projectId) => eq(tasks.projectId, projectId as string) } },
  },
  // #endregion scopes
  methods: ({ query, mutation }) => ({
    // #region scopes
    inProject: query({
      args: { projectId: id },
      needs: ({ projectId }) => scope("project", projectId),
      run: ({ db }, { projectId }) =>
        db.select({ id: tasks.id, title: tasks.title, size: tasks.size }).from(tasks)
          .where(eq(tasks.projectId, projectId)).orderBy(asc(tasks.title)).all(),
    }),
    // #endregion scopes
    // #region server
    /** All there is to do, hidden tasks too. A member hears the number, and no more. */
    load: query({ server: true, run: ({ db }) => db.select({ size: sum(tasks.size) }).from(tasks).get() ?? null }),
    // #endregion server
    // #region args
    addTask: mutation({
      instant: true,
      args: { id, projectId: id, title: text(200), size: integer(1, 5), urgent: optional(flag), kind: oneOf("bug", "idea") },
      needs: ({ projectId }) => scope("project", projectId),
      run({ db }, { id, projectId, title, size, urgent, kind }) {
        db.insert(tasks).values({ id, projectId, title: `${urgent ? "Now: " : ""}${title} (${kind})`, size }).run();
      },
    }),
    // #endregion args
    // #region standard
    renameTask: mutation({
      instant: true,
      args: renaming, // z.object({ id: z.string(), projectId: z.string(), title: z.string().min(1) }), say
      needs: ({ projectId }) => scope("project", projectId),
      run({ db }, { id, title }) {
        if (!db.update(tasks).set({ title }).where(eq(tasks.id, id)).returning().get()) throw new Refusal("not_found", "That task is gone.");
      },
    }),
    // #endregion standard
    // #region roles
    /** Whoever comes first owns the object. They have no role yet, so `role` is null here. */
    claim: mutation({
      anyone: true,
      run({ db, caller, role }) {
        if (role !== null || db.select().from(members).limit(1).get()) throw new Refusal("conflict", "It has an owner.");
        db.insert(members).values({ userId: caller.userId, role: "owner" }).run();
      },
    }),
    addMember: mutation({
      only: "owner",
      args: { user: text(60) },
      run: ({ db }, { user }) => void db.insert(members).values({ userId: user, role: "member" }).onConflictDoNothing().run(),
    }),
    // #endregion roles
  }),
});
