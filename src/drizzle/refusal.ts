import { SyncRefusal, type SyncErrorCode, type WireError } from "../core/index.js";

/** A refusal the caller may see: throw it in a method. Its message is shown to them. Anything else thrown is reported as `internal`, with no detail. */
export class Refusal extends Error {
  constructor(
    readonly code: SyncErrorCode,
    message?: string,
  ) {
    super(message ?? code);
    this.name = "Refusal";
  }
}

const refusal = ({ code, message }: Refusal): WireError => ({ code, ...(message !== code ? { data: message } : {}) });

/** The refusal the server would send for this throw, or null for any other failure. */
export const refusalOf = (error: unknown): WireError | null => (error instanceof Refusal ? refusal(error) : null);

/** The wire form of anything thrown: a refusal keeps its code and message, anything else is `internal`. */
export const wireError = (error: unknown): WireError => refusalOf(error) ?? (error instanceof SyncRefusal ? { code: error.code } : { code: "internal" });

const WORDS: Partial<Record<string, string>> = {
  unavailable: "The server can't be reached. Try again in a moment.",
  internal: "Something went wrong on the server.",
  unauthenticated: "Sign in again.",
  token_expired: "Sign in again.",
  forbidden: "You can't do that here.",
  not_found: "That isn't there any more.",
  conflict: "That can't be done as things are now.",
  too_large: "That is too large to send.",
};

/** A refusal in words: the server's message, which is safe to show, or a sentence for its code. */
export const refusalText = (error: WireError): string => (typeof error.data === "string" ? error.data : (WORDS[error.code] ?? error.code.replaceAll("_", " ")));
