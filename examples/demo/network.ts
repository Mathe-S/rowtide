import { browserSocket, type HubOptions } from "@rowtide/sync/drizzle/browser";
import type { LinkSocket } from "@rowtide/sync/browser";

/**
 * The demo's "go offline" button. The hub, which holds the one connection
 * for all of this browser's tabs, hears it on a channel and drops the
 * connection. The page's own files keep loading.
 */

const CHANNEL = "rowtide-demo:offline";

/** What the hub reaches the network through. Give it to `serveSync`. */
export function networkSwitch(): NonNullable<HubOptions["network"]> {
  let offline = false;
  const open = new Map<LinkSocket, () => void>();
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent<{ offline?: boolean }>) => {
    if (data.offline === undefined) return channel.postMessage({ offline }); // A tab that just opened asks.
    offline = data.offline;
    if (!offline) return;
    for (const [socket, dropped] of [...open]) {
      open.delete(socket);
      dropped();
      socket.close();
    }
  };
  return {
    online: () => !offline && navigator.onLine,
    fetch: (input, init) => (offline ? Promise.reject(new TypeError("Offline")) : fetch(input, init)),
    async openSocket(url, protocols, handlers) {
      if (offline) throw new Error("Offline");
      let gone = false;
      const close = (code: number, reason: string) => {
        if (gone) return;
        gone = true;
        open.delete(socket);
        handlers.close(code, reason);
      };
      const socket = await browserSocket(url, protocols, { message: (data) => gone || handlers.message(data), close });
      if (offline) {
        socket.close();
        throw new Error("Offline");
      }
      open.set(socket, () => close(1006, ""));
      return socket;
    },
  };
}

/** A tab's side of the switch: `changed` hears it from this tab and every other. */
export function offlineSwitch(changed: (offline: boolean) => void) {
  const channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent<{ offline?: boolean }>) => {
    if (data.offline !== undefined) changed(data.offline);
  };
  channel.postMessage({});
  return {
    set(offline: boolean) {
      channel.postMessage({ offline });
      changed(offline);
      // The kit's tab wakes the hub on this, rather than wait out its next try.
      if (!offline) setTimeout(() => window.dispatchEvent(new Event("online")), 50);
    },
    stop: () => channel.close(),
  };
}
