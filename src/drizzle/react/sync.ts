import { createContext, createElement, useContext, useEffect, useState, type ReactNode } from "react";
import type { DeviceSync, DeviceSyncOptions } from "../../browser/index.js";
import type { HubOptions, Workers } from "../browser/index.js";

/**
 * Sync in a page: one for the whole application, whatever number of object
 * kinds it has. The engine arrives by dynamic import once someone is signed
 * in, so a page's first load doesn't carry it.
 */

export type SyncOptions = {
  /** The application's name in the browser: its files, locks and workers are named after it. Never change it. */
  app: string;
  /**
   * A token for the person signed in, or null when no one is. `forceRefresh`
   * asks for a newly issued one. Reject when the server can't be reached.
   */
  getToken(options: { forceRefresh: boolean }): Promise<string | null>;
  /** Makes the worker file that calls `serveSync`, twice. */
  workers: Workers;
  /** Limits, and how to read a token that is no JWT. Give `serveSync` the same. */
  hub?: HubOptions;
  /** The server no longer takes this page's code: ask the person to reload. */
  onReload?(): void;
  /** Something failed that may be worth reporting. The message names no rows or people. `console.error` when left out. */
  onProblem?(object: string, message: string): void;
  /** A replica was compared with the server's rows (the object's `checks`). Any `mismatches` are worth reporting. */
  onChecked?: DeviceSyncOptions["onChecked"];
};

const engine = () => import("../browser/index.js");

type Tokens = { get(options?: { force?: boolean }): Promise<string | null> };
type Running = { sync: DeviceSync | null; failed: boolean };
const NOT_RUNNING: Running = Object.freeze({ sync: null, failed: false });

export type Sync = {
  /** Runs sync for `person`, the ID in their tokens, while it is mounted; null while no one is signed in. */
  SyncProvider(props: { person: string | null; children?: ReactNode }): ReactNode;
  /**
   * Deletes the person's replicas from this device. Call it before ending
   * the session. `confirm` is asked when changes still wait to be sent, which
   * go with them; the answer is false when it says no.
   */
  signOut(options?: { confirm?(waiting: number): boolean | Promise<boolean> }): Promise<boolean>;
  /** This tab's sync, for `useSyncState` and whatever the hooks don't cover; null until it has started. */
  useSync(): DeviceSync | null;
  /** @internal */
  useRunning(): Running;
  /** @internal A token for a request to the object. */
  token(options?: { force?: boolean }): Promise<string | null>;
};

export function createSync(options: SyncOptions): Sync {
  const context = createContext<Running>(NOT_RUNNING);
  /** Who sync runs for now, and their tokens: another person never gets the ones before. */
  let session: { person: string; sync: DeviceSync | null; tokens: Promise<Tokens>; signedOut: boolean } | null = null;
  const tokensOf = (): Promise<Tokens> =>
    engine().then(
      ({ tokenSource }) => tokenSource((ask) => options.getToken(ask), options.hub?.readToken),
      () => ({ get: ({ force = false } = {}) => options.getToken({ forceRefresh: force }) }),
    );
  const problem = (object: string, message: string) =>
    options.onProblem ? options.onProblem(object, message) : console.error(`Sync of ${object.split("/")[0]}: ${message}`);

  function SyncProvider({ person, children }: { person: string | null; children?: ReactNode }): ReactNode {
    const [running, setRunning] = useState<Running>(NOT_RUNNING);
    useEffect(() => {
      if (person === null) return;
      const mine = { person, sync: null as DeviceSync | null, tokens: tokensOf(), signedOut: false };
      session = mine;
      let stopped = false;
      void Promise.all([engine(), mine.tokens])
        .then(([{ appNames, hubApp, startSync }, tokens]) => {
          if (stopped) return;
          // Signed out while this loaded: nothing opens the replicas again, and the page reads from the server until it goes.
          if (mine.signedOut) return setRunning({ sync: null, failed: true });
          const names = appNames(options.app);
          mine.sync = startSync(
            names,
            options.workers,
            {
              person,
              viewAs: false,
              getToken: ({ forceRefresh }) => tokens.get({ force: forceRefresh }),
              onReload: options.onReload && (() => options.onReload!()),
              onProblem: problem,
              onChecked: options.onChecked,
            },
            hubApp(names, options.hub),
            options.hub?.network,
          );
          setRunning({ sync: mine.sync, failed: false });
        })
        .catch((error: unknown) => {
          problem("all", error instanceof Error ? error.message : "couldn't start");
          // The page still works, from the server.
          if (!stopped) setRunning({ sync: null, failed: true });
        });
      return () => {
        stopped = true;
        if (session === mine) session = null;
        setRunning(NOT_RUNNING);
        void mine.sync?.stop();
      };
    }, [person]);
    return createElement(context.Provider, { value: running }, children);
  }

  return {
    SyncProvider,
    useRunning: () => useContext(context),
    useSync: () => useContext(context).sync,
    token: async (ask) => (session ? (await session.tokens).get(ask) : null),
    async signOut({ confirm } = {}) {
      // No one, and still replicas: the provider went first, or never ran on this page.
      const { sync } = session ?? { sync: null };
      const waiting = sync?.state.pendingWrites ?? 0;
      if (waiting && confirm && !(await confirm(waiting))) return false;
      if (sync) await sync.signOut();
      else {
        if (session) session.signedOut = true;
        const mine = session?.person;
        const { appNames, deleteReplicas, lastPerson } = await engine();
        const names = appNames(options.app);
        const person = mine ?? lastPerson(names);
        if (person !== null) await deleteReplicas(names, person);
      }
      return true;
    },
  };
}
