import { sql } from "drizzle-orm";
import { notes } from "../../examples/notes/notes";
import { SyncObject, signedTokens, syncObject, syncWorker } from "../../src/drizzle/cloudflare/index.ts";
import { definition as simulatedDefinition } from "../simulation/definition.mjs";
import { cardsDefinition, plainDefinition } from "./definitions.mjs";
import { kitDefinition, kitGuard } from "./kit-definition.mjs";
import { seen } from "./seen-definition.mjs";

export { Board, Ledger } from "../../examples/demo/worker";
export { TeamObject } from "../../examples/excerpts/worker/existing-app";
export { LiveObject } from "../live/worker.mjs";

/** The Worker under test: the kit's Worker and object, with the notes example's definition and the test-only ones. */

const verify = (token, env) => signedTokens(env.TOKEN_SECRET).verify(token);

export class CardsObject extends SyncObject {
  constructor(ctx, env) {
    super(ctx, env, cardsDefinition, { verify });
  }
}

export const NotesObject = syncObject(notes, { verify });
/** What the simulated devices work on (test/simulation), for its traces to be replayed. */
export const SimulatedObject = syncObject({ ...simulatedDefinition, kind: "simulated" }, { verify });
export const PlainObject = syncObject(plainDefinition, { verify });

/** For the kit's own tests (kit.workers.mjs): a guard, and writes from the server's own code. */
export class KitObject extends syncObject(kitDefinition, { verify, guard: kitGuard }) {
  seed(id) {
    return this.write((db) => void db.insert(kitDefinition.schema.items).values({ id, title: "from the server", secret: "s" }).run());
  }

  why(who, table, id) {
    return this.explainRow({ userId: who, identity: who }, table, id);
  }
}

/** For what each role is answered (visible-queries.workers.mjs). */
export class SeenObject extends syncObject(seen, { verify }) {
  seed(statements) {
    this.write((db) => {
      for (const statement of statements) db.run(sql.raw(statement));
    });
  }

  /** How SQLite runs the last statement of a query for this person, and how often it was asked first what it opens. */
  async planOf(who, method, args) {
    const { sql: storage } = this.ctx.storage;
    const real = storage.exec;
    const steps = [];
    let asked = 0;
    storage.exec = (statement, ...bindings) => {
      if (statement.startsWith("EXPLAIN ")) asked++;
      else if (/pages/.test(statement)) steps.splice(0, steps.length, ...real.call(storage, `EXPLAIN QUERY PLAN ${statement}`, ...bindings).toArray().map(({ detail }) => detail));
      return real.call(storage, statement, ...bindings);
    };
    try {
      await this.call(await signedTokens(this.env.TOKEN_SECRET).issue(who), this.objectName, { method, args });
    } finally {
      delete storage.exec;
    }
    return { steps, asked };
  }
}

export default syncWorker(
  { cards: "CARDS", notes: "NOTES", plain: "PLAIN", kit: "KIT" },
  { verify, allow: ({ name }, caller) => name !== "closed" || caller.userId === "owner1", fetch: (request) => new Response(`own ${new URL(request.url).pathname}`) },
);
