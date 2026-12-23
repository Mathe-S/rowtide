import { createContext, createElement, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import type { DeviceSync, DeviceSyncOptions } from "../../browser/index.js";
import type { HubOptions, Workers } from "../browser/index.js";
import { readJwt } from "../caller.js";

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

/** One person's time on the page, from the provider's start for them to its end: whose tokens a request goes out with. */
export type Session = {
  readonly person: string;
  /** Another person's follows, or no one's. */
  ended: boolean;
  /** A token of this person: null once the session ended, no one is signed in, or someone else is. Rejects when none can be had now. */
  token(options?: { force?: boolean }): Promise<string | null>;
};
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
  useRunning(): Running & { session: Session | null };
  /** @internal The session of now, for what starts before a component has heard of it. */
  session(): Session | null;
};

export function createSync(options: SyncOptions): Sync {
  const context = createContext<Running & { session: Session | null }>({ ...NOT_RUNNING, session: null });
  /** Who sync runs for now, and their tokens: another person never gets the ones before. */
  let session: (Session & { sync: DeviceSync | null; tokens: Promise<Tokens>; signedOut: boolean }) | null = null;
  const tokensOf = (): Promise<Tokens> =>
    engine().then(
      ({ tokenSource }) => tokenSource((ask) => options.getToken(ask), options.hub?.readToken),
      () => ({ get: ({ force = false } = {}) => options.getToken({ forceRefresh: force }) }),
    );
  const startSession = (person: string) => {
    const started = {
      person,
      sync: null as DeviceSync | null,
      tokens: tokensOf(),
      ended: false,
      /** `signOut` was called before sync had started. */
      signedOut: false,
      async token(ask?: { force?: boolean }) {
        const token = await (await started.tokens).get(ask);
        // Someone may have signed in from another tab. A token that can't be read says nothing: the server knows whose it is.
        const named = token === null ? null : (options.hub?.readToken ?? readJwt)(token)?.userId;
        return started.ended || (named && named !== person) ? null : token;
      },
    };
    return started;
  };
  const problem = (object: string, message: string) =>
    options.onProblem ? options.onProblem(object, message) : console.error(`Sync of ${object.split("/")[0]}: ${message}`);

  function SyncProvider({ person, children }: { person: string | null; children?: ReactNode }): ReactNode {
    const [running, setRunning] = useState<Running>(NOT_RUNNING);
    const [current, setCurrent] = useState<Session | null>(null);
    useEffect(() => {
      if (person === null) return;
      const mine = startSession(person);
      session = mine;
      setCurrent(mine);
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
        mine.ended = true;
        if (session === mine) session = null;
        setCurrent(null);
        setRunning(NOT_RUNNING);
        void mine.sync?.stop();
      };
    }, [person]);
    const value = useMemo(() => ({ ...running, session: current }), [running, current]);
    return createElement(context.Provider, { value }, children);
  }

  return {
    SyncProvider,
    useRunning: () => useContext(context),
    useSync: () => useContext(context).sync,
    session: () => session,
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
