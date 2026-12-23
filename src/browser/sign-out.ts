import type { HubMessage, TabMessage } from "./messages.js";

/**
 * Deleting a person's replicas on sign-out. The holder deletes them when
 * one is alive; when none is, no worker holds the files and the page
 * deletes the replicas' folder itself. Each sign-out is first written to a
 * record in `localStorage`, which every tab sends with its `hello`, so a
 * sign-out that couldn't finish (the page navigated, the files were busy)
 * is finished by the next hub that has a holder.
 */

export type SignOutConfig = {
  /** The `localStorage` key of the people still owed a wipe. */
  recordKey: string;
  /** The `localStorage` key of the person last seen on this device. */
  personKey: string;
  /** The replicas' folder in the private file system (the SAH pool's directory). */
  poolDirectory: string;
  /** Where the holding tab's in-page hub listens when there is no `SharedWorker`. */
  fallbackChannel: string;
  /** Deletes what the application saved outside the replicas' folder. When it fails, the replicas are deleted all the same, and the sign-out then rejects with its error. */
  beforeWipe?: () => Promise<unknown>;
};

const ANSWER_MS = 3_000;

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Asks a hub over a port to delete the person's replicas; resolves whether its holder did. */
export function askHubToSignOut(
  port: {
    postMessage(message: TabMessage): void;
    addEventListener(type: "message", listener: (event: MessageEvent) => void): void;
    removeEventListener(type: "message", listener: (event: MessageEvent) => void): void;
  },
  person: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const id = Math.floor(Math.random() * 2 ** 31);
    const timer = setTimeout(() => finish(false), ANSWER_MS);
    const listener = (event: MessageEvent) => {
      const message = event.data as HubMessage;
      if (message?.t === "signed-out" && message.id === id) finish(message.wiped);
    };
    const finish = (wiped: boolean) => {
      clearTimeout(timer);
      port.removeEventListener("message", listener);
      resolve(wiped);
    };
    port.addEventListener("message", listener);
    port.postMessage({ t: "sign-out", id, person });
  });
}

export type SignOuts = ReturnType<typeof signOuts>;

/** The sign-out record and wipes under the application's names. */
export function signOuts(config: SignOutConfig) {
  /** People whose replicas are still owed a wipe. */
  function signOutRecord(store: Storage | null = storage()): string[] {
    try {
      const value: unknown = JSON.parse(store?.getItem(config.recordKey) ?? "[]");
      return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    } catch {
      return [];
    }
  }

  function writeRecord(persons: string[], store: Storage | null) {
    try {
      if (persons.length) store?.setItem(config.recordKey, JSON.stringify([...new Set(persons)]));
      else store?.removeItem(config.recordKey);
    } catch {
      // Without storage the wipe happens now or not at all.
    }
  }

  function recordSignOut(person: string, store: Storage | null = storage()) {
    writeRecord([...signOutRecord(store), person], store);
  }

  /**
   * Notes who syncs on this device now. Another person before means that one
   * signed out, or the browser's session changed hands: their replicas are owed a
   * wipe, whether or not a hub saw the change (a hub forgets when its last tab
   * closes).
   */
  function notePerson(person: string, store: Storage | null = storage()) {
    try {
      const previous = store?.getItem(config.personKey);
      if (previous && previous !== person) recordSignOut(previous, store);
      store?.setItem(config.personKey, person);
    } catch {
      // Without storage, only a hub that saw both people wipes the first.
    }
  }

  /** Wiped: forget them in the record. */
  function forgetSignOuts(persons: readonly string[], store: Storage | null = storage()) {
    writeRecord(
      signOutRecord(store).filter((person) => !persons.includes(person)),
      store,
    );
  }

  /** Deletes every replica on the device by removing the pool's folder; fails while a holder's worker holds it. */
  async function removeReplicaFolder(): Promise<boolean> {
    try {
      const root = await navigator.storage.getDirectory();
      await root.removeEntry(config.poolDirectory, { recursive: true });
      return true;
    } catch (error) {
      // No folder: nothing was saved.
      return error instanceof DOMException && error.name === "NotFoundError";
    }
  }

  /**
   * Deletes the person's replicas on this device: through the hub (`port`, or
   * the holding tab's channel where there is no shared worker) when a holder
   * is alive, else by removing the replicas' folder. Resolves how: `holder`,
   * `folder`, or `later` (the record stays for the next hub with a holder).
   * Rejects, once that is done, with the error of a `beforeWipe` that failed.
   */
  async function signOutReplicas(person: string, port: Parameters<typeof askHubToSignOut>[0] | null): Promise<"holder" | "folder" | "later"> {
    recordSignOut(person);
    // What the application saved outside the pool, in files no worker holds.
    let failed: { error: unknown } | null = null;
    try {
      await config.beforeWipe?.();
    } catch (error) {
      failed = { error };
    }
    const how = await wipe(person, port);
    if (failed) throw failed.error;
    return how;
  }

  async function wipe(person: string, port: Parameters<typeof askHubToSignOut>[0] | null): Promise<"holder" | "folder" | "later"> {
    const wiped = port ? await askHubToSignOut(port, person) : await askFallbackHolder(person);
    if (wiped) {
      forgetSignOuts([person]);
      return "holder";
    }
    if (await removeReplicaFolder()) {
      // Everyone's replicas went with the folder.
      writeRecord([], storage());
      return "folder";
    }
    return "later";
  }

  /** Where there is no shared worker, the holding tab's hub listens on a broadcast channel. */
  async function askFallbackHolder(person: string): Promise<boolean> {
    if (typeof BroadcastChannel === "undefined") return false;
    const channel = new BroadcastChannel(config.fallbackChannel);
    const port = {
      postMessage: (message: TabMessage) => channel.postMessage(message),
      addEventListener: (type: "message", listener: (event: MessageEvent) => void) => channel.addEventListener(type, listener),
      removeEventListener: (type: "message", listener: (event: MessageEvent) => void) => channel.removeEventListener(type, listener),
    };
    try {
      return await askHubToSignOut(port, person);
    } finally {
      channel.close();
    }
  }

  return { signOutRecord, recordSignOut, notePerson, forgetSignOuts, removeReplicaFolder, signOutReplicas };
}
