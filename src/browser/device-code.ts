import type { ReplicaRunner } from "../core/index.js";
import type { DeviceObjectSpec } from "./messages.js";

/**
 * The application's device code by object kind: each kind's queries and
 * instant writes as a `ReplicaRunner`, loaded on first use. The application
 * registers its kinds with lazy imports, so nothing of a kind reaches a
 * page until its sync starts.
 */

export type DeviceCodeLoaders<Kind extends string, Caller> = { readonly [K in Kind]: () => Promise<ReplicaRunner<Caller>> };

export type DeviceCode<Kind extends string, Caller> = {
  readonly kinds: readonly Kind[];
  has(kind: string): kind is Kind;
  /** The kind's device code. A failed download is tried again by the next caller. */
  load(kind: Kind): Promise<ReplicaRunner<Caller>>;
  /** Whether any of the kind's tables has a visibility rule. Without one no replica holds rows and no answer is local. */
  synced(kind: Kind): Promise<boolean>;
  /** What a tab opens a replica of an object with, or null while the kind has no rules. */
  spec(kind: Kind, name: string): Promise<DeviceObjectSpec | null>;
};

export function deviceCode<Kind extends string, Caller>(loaders: DeviceCodeLoaders<Kind, Caller>): DeviceCode<Kind, Caller> {
  const kinds = Object.keys(loaders) as Kind[];
  const runners = new Map<Kind, Promise<ReplicaRunner<Caller>>>();
  const has = (kind: string): kind is Kind => Object.hasOwn(loaders, kind);
  const load = (kind: Kind): Promise<ReplicaRunner<Caller>> => {
    if (!has(kind)) return Promise.reject(new Error(`No device code for ${String(kind)} objects`));
    let runner = runners.get(kind);
    if (!runner) {
      runner = loaders[kind]();
      runner.catch(() => runners.delete(kind));
      runners.set(kind, runner);
    }
    return runner;
  };
  return {
    kinds,
    has,
    load,
    synced: async (kind) => (await load(kind)).synced,
    spec: async (kind, name) => {
      const runner = await load(kind);
      if (!runner.synced || runner.schemaVersion === null) return null;
      return { kind, name, schemaVersion: runner.schemaVersion, migrations: runner.migrations, instant: runner.instant };
    },
  };
}
