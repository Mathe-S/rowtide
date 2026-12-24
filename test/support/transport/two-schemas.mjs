import { OTHER_SCHEMA } from "../replicas.mjs";
import { runner } from "./app.mjs";
import { boardSpec } from "./test-hub.mjs";

/** The next build's device code: another migration, and what it makes of a write of the one before. */
export const next = {
  ...runner,
  schemaVersion: OTHER_SCHEMA,
  migrateWrite: ({ method, args }) => ({ method, args: { ...args, body: `${args.body} (moved)` } }),
};
/** The board as a tab of the next build opens it. */
export const nextSpec = boardSpec(undefined, OTHER_SCHEMA);

/** The object is deployed: it starts again with this schema, so its sockets drop. */
export function deployTo(f, schema, object = f.board) {
  object.schema = schema;
  for (const socket of f.server.openSockets(object)) socket.connection.close(1006, "deploy");
}
