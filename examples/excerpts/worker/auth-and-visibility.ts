// #region caller
import { syncCallerOf } from "@rowtide/sync/core";
// #endregion caller
import type { SyncIdentity } from "@rowtide/sync/core";
import { eq, inArray } from "drizzle-orm";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { all, defineSync, on, visibility, type Db } from "@rowtide/sync/drizzle";
import { assignments, documents, members, tasks, workspace } from "../../workspace/workspace";

/** Compiled for docs/auth-and-visibility.md and docs/schema-and-migrations.md. */

const { schema } = workspace;

export function callerFor(db: Db<typeof schema>, verified: SyncIdentity | null) {
  // #region caller
  // `verified` comes from the server's own token check, or is null.
  const caller = syncCallerOf(["owner", "member"], verified, (who) =>
    db.select({ role: members.role }).from(members)
      .where(eq(members.userId, who.userId)).get()?.role ?? null,
  );
  // #endregion caller
  return caller;
}

const steps = sqliteTable("steps", { id: text("id").primaryKey(), taskId: text("task_id").notNull(), done: integer("done").notNull() });

export const stepRules = {
  // #region on
  // A step is seen by whoever sees its task.
  steps: visibility(steps, {
    roles: { owner: { rows: all }, member: { rows: (_caller, db) => inArray(steps.taskId, db.select({ id: tasks.id }).from(tasks)) } },
    // A task written lists the steps with its ID in `taskId`, not every step.
    dependsOn: [on(tasks, "taskId")],
  }),
  // #endregion on
};

export const rules = defineSync(schema, {
  roles: ["owner", "member"],
  roleOf: ({ db, caller }) => callerFor(db, caller)?.role ?? null,
  tables: {
    members: visibility(members, { roles: { owner: { rows: all }, member: { rows: all } } }),
    // #region rules
    // #region some-rules
    documents: visibility(documents, {
      roles: {
        owner: { rows: all },
        // `owner_note` is never sent to a member.
        member: { rows: () => eq(documents.shared, true), columns: ["id", "title", "shared"] },
      },
    }),
    // #endregion some-rules
    tasks: visibility(tasks, {
      roles: {
        owner: { rows: all },
        member: {
          rows: (caller, db) => inArray(tasks.id,
            db.select({ id: assignments.taskId }).from(assignments)
              .where(eq(assignments.userId, caller.userId))),
        },
      },
      // Which tasks a member sees changes when assignments are written.
      dependsOn: [assignments],
    }),
    // #region some-rules
    assignments: visibility(assignments, {
      roles: { owner: { rows: all }, member: { rows: all, scoped: true } },
      scope: { column: assignments.userId, is: "userId" },
    }),
    // #endregion some-rules
    // #endregion rules
  },
});
