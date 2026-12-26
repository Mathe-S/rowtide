// #region define
import { and, eq, gte, inArray, isNull, lt } from "drizzle-orm";
// #endregion define
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
// #region needs
import { scope } from "@rowtide/sync/core";
// #endregion needs
import { notSent } from "@rowtide/sync/core";
import { all, defineSync, on, visibility, type Method } from "@rowtide/sync/drizzle";

/** Compiled for docs/scopes.md. */

const members = sqliteTable("members", { userId: text("user_id").primaryKey(), role: text("role").notNull() });
const projects = sqliteTable("projects", { id: text("id").primaryKey(), name: text("name").notNull() });
const tasks = sqliteTable("tasks", { id: text("id").primaryKey(), projectId: text("project_id").notNull(), title: text("title").notNull(), doneAt: text("done_at") });
const comments = sqliteTable("comments", { id: text("id").primaryKey(), taskId: text("task_id").notNull(), body: text("body").notNull() });
const schema = { members, projects, tasks, comments };

// #region define
const isId = (args: unknown) => typeof args === "string" && args.length <= 36;

export const rules = defineSync(schema, {
  roles: ["member"],
  roleOf: ({ db, caller }) => db.select({ role: members.role }).from(members).where(eq(members.userId, caller.userId)).get()?.role ?? null,
  tables: {
    members: visibility(members, { roles: { member: { rows: all } } }),
    projects: visibility(projects, { roles: { member: { rows: all } } }),
    tasks: visibility(tasks, { roles: { member: { rows: all } } }),
    // Which part a comment is in changes when its task moves.
    comments: visibility(comments, { roles: { member: { rows: all } }, dependsOn: [on(tasks, "taskId")] }),
  },
  scopes: {
    // One project's tasks, with their comments.
    project: {
      args: isId,
      tables: {
        tasks: (id) => eq(tasks.projectId, id as string),
        comments: (id, db) => inArray(comments.taskId, db.select({ id: tasks.id }).from(tasks).where(eq(tasks.projectId, id as string))),
      },
    },
  },
});
// #endregion define

const isMonth = (args: unknown) => typeof args === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(args);

export const byTime = defineSync(schema, {
  roles: ["member"],
  roleOf: () => "member",
  tables: { members: notSent("not shown"), projects: notSent("not shown"), comments: notSent("not shown"), tasks: visibility(tasks, { roles: { member: { rows: all } } }) },
  // #region months
  scopes: {
    // What isn't done, whenever it was made.
    open: { args: (args) => args === null, tables: { tasks: () => isNull(tasks.doneAt) } },
    // What was done in one month: "2026-12".
    doneIn: { args: isMonth, tables: { tasks: (month) => and(gte(tasks.doneAt, `${month}-01`), lt(tasks.doneAt, `${month}-32`)) } },
  },
  // #endregion months
});
export const methods = {
  // #region needs
  "tasks.inProject": {
    type: "query",
    needs: (args) => scope("project", (args as { projectId: string }).projectId),
    run: ({ db }, args) => db.select().from(tasks).where(eq(tasks.projectId, (args as { projectId: string }).projectId)).all(),
  },
  "tasks.rename": {
    type: "mutation",
    instant: true,
    // The page knows the project, so it says so: the replica can't look it up in a part it may not hold.
    needs: (args) => scope("project", (args as { projectId: string }).projectId),
    run: ({ db }, args) => {
      const { id, title } = args as { id: string; title: string };
      db.update(tasks).set({ title }).where(eq(tasks.id, id)).run();
      return null;
    },
  },
  // No `needs`: it looks through every project, so the server answers it.
  "tasks.search": {
    type: "query",
    run: ({ db }, args) => db.select().from(tasks).where(eq(tasks.title, (args as { title: string }).title)).all(),
  },
  // #endregion needs
} satisfies Record<string, Method<typeof schema>>;
