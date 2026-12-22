import { notesDefinition } from "../../examples/notes/definition";
import { SyncObject } from "../../examples/shared/sync-object";
import { route } from "../../examples/shared/worker";
import { definition as simulatedDefinition } from "../simulation/definition.mjs";
import { cardsDefinition, plainDefinition } from "./definitions.mjs";

export { LiveObject } from "../live/worker.mjs";

/** The Worker under test: the examples' routes and object, with the notes example's definition and the test-only ones. */

export class CardsObject extends SyncObject {
  constructor(ctx, env) {
    super(ctx, env, cardsDefinition);
  }
}

export class NotesObject extends SyncObject {
  constructor(ctx, env) {
    super(ctx, env, notesDefinition);
  }
}

/** What the simulated devices work on (test/simulation), for its traces to be replayed. */
export class SimulatedObject extends SyncObject {
  constructor(ctx, env) {
    super(ctx, env, simulatedDefinition);
  }
}

export class PlainObject extends SyncObject {
  constructor(ctx, env) {
    super(ctx, env, plainDefinition);
  }
}

export default {
  fetch: (request, env) => route(request, env, { cards: (bindings) => bindings.CARDS, notes: (bindings) => bindings.NOTES, plain: (bindings) => bindings.PLAIN }),
};
