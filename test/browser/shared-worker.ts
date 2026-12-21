import { createHub } from "./app.ts";

/**
 * The harness's shared worker: the hub, with its test hooks on so the
 * harness can add a pending write and check it survives a hand-over.
 */

const scope = self as unknown as { onconnect: ((event: MessageEvent) => void) | null; location: { origin: string } };
const hub = createHub({ origin: scope.location.origin, locks: navigator.locks ?? null, fetch: (input, init) => fetch(input, init), testHooks: true });

scope.onconnect = (event) => {
  const port = event.ports[0];
  if (port) hub.connect(port);
};
