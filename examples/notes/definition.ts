// #region quickstart-definition
import { asc, eq } from "drizzle-orm";
import { integer, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";
import { all, defineSync, migrations, Refusal, text, visibility, type MethodContext, type ObjectDefinition } from "../shared/define";
// #endregion quickstart-definition

/**
 * A shared board of notes: one object, `notes/<board>`. Anyone signed in
 * may read it, add a note and edit any note. Only its author removes one.
 *
 * This file is the whole application model. The Worker's Durable Object
 * (worker.ts) and the browser's SQLite worker (src/device.ts) both load it,
 * so a write runs the same handler in a replica and on the server.
 */

// #region quickstart-definition
export const notes = sqliteTable("notes", {
  id: textColumn("id").primaryKey(),
  author: textColumn("author").notNull(),
  body: textColumn("body").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const schema = { notes };
type NotesSchema = typeof schema;
type Ctx = MethodContext<NotesSchema>;

export type Note = { id: string; author: string; body: string; createdAt: number; updatedAt: number };

const NOTE_ID = /^[a-z0-9-]{8,40}$/;

/**
 * Words the board refuses. Only the server has the list (here: one word),
 * so a replica accepts the note at once and the server's refusal undoes it.
 */
function moderate(ctx: Ctx, body: string) {
  if (ctx.onServer && /\bspam\b/i.test(body)) throw new Refusal("invalid_args", "The board doesn't take that word.");
}
// #endregion quickstart-definition

const noteOf = (ctx: Ctx, id: string) => {
  const note = ctx.db.select().from(notes).where(eq(notes.id, id)).get();
  if (!note) throw new Refusal("not_found", "That note is gone.");
  return note;
};

// #region quickstart-definition
export const notesDefinition: ObjectDefinition<NotesSchema> = {
  kind: "notes",
  schema,
  migrations: migrations([
    {
      tag: "0000_notes",
      sql: `CREATE TABLE notes (
  id TEXT PRIMARY KEY NOT NULL,
  author TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
)`,
    },
  ]),
  sync: defineSync(schema, {
    roles: ["writer"],
    // Everyone with a valid token writes on the board.
    roleOf: () => "writer",
    tables: { notes: visibility(notes, { roles: { writer: { rows: all } } }) },
  }),
  methods: {
    list: {
      type: "query",
      run: (ctx) => ctx.db.select().from(notes).orderBy(asc(notes.createdAt), asc(notes.id)).all(),
    },
    add: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        // The tab chooses the ID, so the replica's row and the server's are the same row.
        const id = text(args, "id", 40);
        if (!NOTE_ID.test(id)) throw new Refusal("invalid_args", "id must be a note ID");
        const body = text(args, "body", 500);
        moderate(ctx, body);
        ctx.db.insert(notes).values({ id, author: ctx.caller.userId, body, createdAt: ctx.now, updatedAt: ctx.now }).run();
        return id;
      },
    },
    // #endregion quickstart-definition
    edit: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        const note = noteOf(ctx, text(args, "id", 40));
        const body = text(args, "body", 500);
        moderate(ctx, body);
        ctx.db.update(notes).set({ body, updatedAt: ctx.now }).where(eq(notes.id, note.id)).run();
        return null;
      },
    },
    remove: {
      type: "mutation",
      instant: true,
      run: (ctx, args) => {
        const note = noteOf(ctx, text(args, "id", 40));
        if (note.author !== ctx.caller.userId) throw new Refusal("forbidden", "Only its author removes a note.");
        ctx.db.delete(notes).where(eq(notes.id, note.id)).run();
        return null;
      },
    },
    // #region quickstart-definition
  },
};
// #endregion quickstart-definition
