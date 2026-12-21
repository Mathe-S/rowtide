import type { LinkKeepalive, LinkWire, OpenSocket } from "@rowtide/sync/browser";
import { CLOSE_NO_KEEPALIVE, CLOSE_OTHER_PERSON, CLOSE_TOKEN_EXPIRED, PING, PONG, SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "../protocol";
import { readToken } from "../tokens";

/** The examples' socket: how it opens, carries its token and is kept alive. */

const OPEN_WITHIN_MS = 10_000;
const KEEPALIVE_MS = 30_000;
const ANSWER_WITHIN_MS = 5_000;

export const browserSocket: OpenSocket = (url, protocols, handlers) =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url, protocols);
    let opened = false;
    const timer = setTimeout(() => {
      reject(new Error("The connection didn't open in time."));
      socket.close();
    }, OPEN_WITHIN_MS);
    socket.addEventListener("open", () => {
      opened = true;
      clearTimeout(timer);
      resolve(socket);
    });
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") handlers.message(event.data);
    });
    socket.addEventListener("close", (event) => {
      clearTimeout(timer);
      if (opened) handlers.close(event.code, event.reason);
      else reject(new Error(`The connection closed before it opened (${event.code}).`));
    });
  });

/** Pings every half minute; `dead` runs once when a ping gets no answer in time. */
function keepalive(ping: () => void, dead: () => void): LinkKeepalive {
  let heardAt = Date.now();
  let waiting: ReturnType<typeof setTimeout> | null = null;
  const ask = () => {
    if (waiting) return;
    ping();
    waiting = setTimeout(() => {
      stop();
      dead();
    }, ANSWER_WITHIN_MS);
  };
  const interval = setInterval(ask, KEEPALIVE_MS);
  const stop = () => {
    clearInterval(interval);
    if (waiting) clearTimeout(waiting);
    waiting = null;
  };
  return {
    heard() {
      heardAt = Date.now();
      if (waiting) clearTimeout(waiting);
      waiting = null;
    },
    probe() {
      if (Date.now() - heardAt >= ANSWER_WITHIN_MS) ask();
    },
    stop,
  };
}

export const tokenExpiry = (token: string): number | null => {
  const payload = readToken(token);
  return payload ? payload.exp * 1000 : null;
};

export const wire: LinkWire = {
  openSocket: browserSocket,
  protocols: (token) => [SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`],
  ping: PING,
  pong: PONG,
  keepalive,
  close: { noKeepalive: CLOSE_NO_KEEPALIVE, otherPerson: CLOSE_OTHER_PERSON, tokenExpired: CLOSE_TOKEN_EXPIRED },
  expiryOf: tokenExpiry,
  refreshBeforeExpiryMs: 60_000,
  refreshAtLeastAfterMs: 30_000,
};
