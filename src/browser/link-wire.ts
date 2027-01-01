import type { ErrorMessage, MutationResult, SyncClientMessage, SyncServerMessage } from "../core/index.js";
import type { MutMessage } from "./link-writes.js";

/**
 * What an object link needs from the application's socket protocol: how a
 * socket opens and carries its token, how it is kept alive, the close codes
 * that mean a token ran out or another person signed in, and the
 * application's own channels on the same socket. Rowtide sends and reads
 * only the sync messages below.
 */

export type SocketHandlers = { message(data: string): void; close(code: number, reason: string): void };
export type LinkSocket = { send(data: string): void; close(code?: number, reason?: string): void };
export type OpenSocket = (url: string, protocols: string[], handlers: SocketHandlers) => Promise<LinkSocket>;

/** A keepalive on one socket: `heard` on every message, `probe` asks now whether it still answers, `stop` when the socket goes. */
export type LinkKeepalive = { heard(): void; probe(): void; stop(): void };

/** What a link sends: sync messages, instant writes and a fresh token. */
export type LinkClientMessage = SyncClientMessage | MutMessage | { t: "auth"; token: string };
/** What a link reads; anything else on the socket is the application's. `authOk` carries the server's clock. */
export type LinkServerMessage = SyncServerMessage | MutationResult | ErrorMessage | { t: "authOk"; now?: number };

/**
 * The application's own traffic on a link's socket, by tab and channel
 * number: one socket per object serves both. A link without any passes
 * `noChannels`.
 */
export type SocketChannels = {
  add(tab: string, channel: number, socketOpen: boolean): void;
  socketOpened(): void;
  /** What to send for a channel's message, or null to send nothing. */
  outgoing(tab: string, channel: number, data: string): string | null;
  /** A sync message arrived: channels that follow changes may be told. */
  fromSync(message: LinkServerMessage): void;
  /** Whether the message was a channel's, and so not the link's. */
  incoming(message: LinkServerMessage): boolean;
  /** Closes a channel; returns what to send the server for it. */
  remove(tab: string, channel: number): string[];
  removeTab(tab: string, code: number, reason: string): string[];
  closeAll(code: number, reason: string): void;
};

export const noChannels: SocketChannels = {
  add: () => undefined,
  socketOpened: () => undefined,
  outgoing: () => null,
  fromSync: () => undefined,
  incoming: () => false,
  remove: () => [],
  removeTab: () => [],
  closeAll: () => undefined,
};

export type LinkWire = {
  openSocket: OpenSocket;
  /** The WebSocket subprotocols that carry the token. A token never goes in a URL. */
  protocols(token: string): string[];
  ping: string;
  pong: string;
  keepalive(ping: () => void, dead: () => void): LinkKeepalive;
  /** `tryLater`: the server says that it can't do anything now (`SocketSyncHost.closeTryLater`). The replica stands in for it until a socket stays open. */
  close: { noKeepalive: number; otherPerson: number; tokenExpired: number; tryLater?: number };
  /** When a token expires on this device's clock, or null when it can't be read. */
  expiryOf(token: string): number | null;
  refreshBeforeExpiryMs: number;
  refreshAtLeastAfterMs: number;
};
