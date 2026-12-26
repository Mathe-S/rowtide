import { SNAPSHOT_PAGES, syncReplicaSchema } from "../../src/core/index.ts";
import { SOCKET_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from "../../src/drizzle/index.ts";
import { SCHEMA_VERSION } from "./definition.mjs";

/** Speaks to the test Worker: its key's calls, and sockets as a device holds them, without a replica. */

export const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const label = (role) => syncReplicaSchema(SCHEMA_VERSION, role);

export function client(url, key) {
  const origin = url.replace(/\/$/, "");
  const post = async (path, body, headers = {}) => {
    const response = await fetch(`${origin}${path}`, { method: "POST", headers: { "x-live-key": key, ...headers }, body: JSON.stringify(body ?? {}) });
    const text = await response.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${path} answered ${response.status}: ${text.slice(0, 200)}`);
    }
  };
  const signIn = async (user) => (await post("/login", { user })).token;
  return {
    origin,
    signIn,
    control: (object, op, body) => post(`/control/${object}/${op}`, body),
    async call(object, user, method, args) {
      const answer = await post(`/live/live/${object}/call`, { method, args }, { authorization: `Bearer ${await signIn(user)}` });
      if (!answer.ok) throw new Error(`${method} was refused: ${JSON.stringify(answer.error)}`);
      return answer.value;
    },
    /** Whole, in one piece, unless `pages`: then as a device of this version asks for it. */
    snapshot: (object, token, { pages = false } = {}) =>
      fetch(`${origin}/live/live/${object}/snapshot`, { headers: { authorization: `Bearer ${token}`, ...(pages ? { accept: SNAPSHOT_PAGES } : {}) } }),
    /** A socket, with what it hears in `on(message, at)`. */
    socket: (object, token, on) =>
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`${origin.replace(/^http/, "ws")}/live/live/${object}`, [SOCKET_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`]);
        const socket = { closed: null, send: (message) => ws.send(typeof message === "string" ? message : JSON.stringify(message)), close: () => ws.close(1000, "done") };
        ws.onopen = () => resolve(socket);
        ws.onerror = () => reject(new Error("The socket didn't open."));
        ws.onclose = ({ code, reason }) => {
          socket.closed = { code, reason };
          on({ t: "closed", code, reason }, performance.now());
        };
        ws.onmessage = ({ data }) => on(data.startsWith("{") ? { ...JSON.parse(data), size: data.length } : { t: data }, performance.now());
      }),
  };
}
