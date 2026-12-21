/** The examples' socket protocol around Rowtide's sync messages: subprotocols, keepalive text and close codes. */
export const SOCKET_PROTOCOL = "rowtide-example.v1";
/** The token rides in a second subprotocol, never in the URL. */
export const TOKEN_PROTOCOL_PREFIX = "token.";
export const PING = "ping";
export const PONG = "pong";
export const CLOSE_NO_KEEPALIVE = 4000;
export const CLOSE_TOKEN_EXPIRED = 4001;
export const CLOSE_OTHER_PERSON = 4002;
