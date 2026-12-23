import { BTreeIndex, createTransaction, type Collection, type CollectionConfig, type PendingMutation, type SyncConfig } from "@tanstack/db";
import type { FedRows, ReplicaHandle, ReplicaPhase, RowsFeed, TableRows } from "../browser/index.js";
import { scopeKey, type NotLocalReason, type ScopeRef } from "../core/index.js";

/**
 * A replica's tables as TanStack DB collections, for its live queries: they
 * work out what a changed row changes in their answer, where a query over the
 * replica runs again.
 *
 * ```ts
 * const tables = replicaTables(handle);
 * const cards = createCollection(tables.collection({ table: rowsOf(cardsTable), getKey: (card) => card.id }));
 * const open = createLiveQueryCollection((q) => q.from({ card: cards }).where(({ card }) => eq(card.done, 0)));
 * ```
 *
 * - **Reads only.** A collection holds the rows the replica shows, the
 *   person's waiting writes among them. Write with the replica's named
 *   methods (`handle.write`): the server decides, and the change comes back
 *   through here. A collection's own `insert`, `update` and `delete` throw.
 * - **One state.** Tables that one transaction changed change together: a
 *   live query over several of them never sees one without the other.
 * - **Whole tables.** Each collection keeps every row of its table that the
 *   replica holds in the page's memory.
 */
export type ReplicaTables = {
  /** What `createCollection` takes. One table may have several collections. */
  collection<T extends object, K extends string | number>(options: TableOptions<T, K>): TableCollection<T, K>;
};

export type TableCollection<T extends object, K extends string | number> = CollectionConfig<T, K> & { id: string };

export type TableOptions<T extends object, K extends string | number> = {
  /** A Drizzle table as `rowsOf` describes it, or a table's SQL name: its rows are then its columns as SQLite holds them. */
  table: string | { name: string; row(columns: { [column: string]: unknown }): T };
  getKey(row: T): K;
  /** The parts of the object it is about, for a table sent in parts. They are used while the collection syncs, and it is ready once the replica holds them. */
  needs?: ScopeRef | readonly ScopeRef[];
  /** Defaults to the replica and the table. */
  id?: string;
};

/** A page can't read this table: its rules, or the application's code, don't let it. */
export class TableUnavailableError extends Error {
  constructor(
    readonly table: string,
    readonly reason: NotLocalReason,
  ) {
    super(`The replica can't give the table "${table}" whole: ${reason}`);
    this.name = "TableUnavailableError";
  }
}

type Params = Parameters<SyncConfig<object, string | number>["sync"]>[0];
type Change = { type: "insert" | "update"; value: object } | { type: "delete"; key: string | number };
/** A collection that syncs. `held`: each row as it was last given, by its key in SQLite. */
type Member = { options: TableOptions<object, string | number>; params: Params; held: Map<string, { key: string | number; row: readonly unknown[] }>; ready: boolean };

export function replicaTables(handle: Pick<ReplicaHandle, "key" | "subscribe" | "feedRows" | "holdScope">): ReplicaTables {
  /** The collections that sync now, by the name their table is fed under. */
  const members = new Map<string, Set<Member>>();
  let feed: RowsFeed | null = null;
  let stopStatus: (() => void) | null = null;
  let ids = 0;

  const take = ({ tables }: FedRows) => {
    const changes: { member: Member; changes: Change[] }[] = [];
    const errors: unknown[] = [];
    for (const [table, rows] of Object.entries(tables))
      for (const member of [...(members.get(table) ?? [])]) {
        if (!("reason" in rows)) {
          if (member.ready) member.params.reportHealthy();
          try {
            changes.push({ member, changes: changesTo(member, rows) });
          } catch (error) {
            // Its `row` or `getKey` threw: the others get theirs.
            errors.push(error);
          }
          continue;
        }
        const error = new TableUnavailableError(table, rows.reason);
        if (member.ready) {
          // The person's role changed: it sees none of them now.
          changes.push({ member, changes: emptied(member) });
          member.params.reportError(error);
        } else {
          members.get(table)!.delete(member);
          member.params.fail(error);
        }
      }
    errors.push(...together(changes.filter(({ member, changes }) => changes.length > 0 || !member.ready)));
    // The feed reports it, and gives these rows again with the next.
    raise(errors);
  };

  /** The person lost the object: their replica was deleted, and so are these rows. */
  const lost = (phase: ReplicaPhase) => {
    if (phase !== "forbidden" && phase !== "signed-out") return;
    const held = [...members.values()].flatMap((among) => [...among]).filter(({ ready }) => ready);
    const errors = together(held.map((member) => ({ member, changes: emptied(member) })).filter(({ changes }) => changes.length > 0));
    for (const [table, among] of members) want(table, among);
    raise(errors);
  };

  /** Every row of a table from here on. */
  const want = (table: string, among: ReadonlySet<Member>) =>
    feed?.want(table, [...new Set([...among].flatMap(({ options }) => [options.needs ?? []].flat() as ScopeRef[]).map(scopeKey))]);

  const join = (member: Member): (() => void) => {
    const { needs = [] } = member.options;
    const table = nameOf(member.options);
    const parts = (Array.isArray(needs) ? needs : [needs]) as readonly ScopeRef[];
    const scopes = parts.map((ref) => handle.holdScope(ref));
    const among = members.get(table) ?? new Set();
    members.set(table, among.add(member));
    if (!feed) {
      feed = handle.feedRows(take);
      stopStatus = handle.subscribe(({ phase }) => lost(phase));
    }
    // Every row again, for the new one; the others see no change in them.
    want(table, among);
    return () => {
      for (const scope of scopes) scope.release();
      among.delete(member);
      if (among.size) return;
      members.delete(table);
      feed?.drop(table);
      if (members.size) return;
      feed?.stop();
      stopStatus?.();
      feed = stopStatus = null;
    };
  };

  return {
    collection: (options) => {
      const given = options as unknown as Member["options"];
      return {
        id: options.id ?? `${handle.key} ${nameOf(options)} ${++ids}`,
        getKey: options.getKey,
        // Without an index, a join or a sorted query looks at every row for each change.
        autoIndex: "eager",
        defaultIndexType: BTreeIndex,
        sync: { rowUpdateMode: "full", sync: (params) => join({ options: given, params: params as unknown as Params, held: new Map(), ready: false }) },
      };
    },
  };
}

const nameOf = ({ table }: { table: string | { name: string } }): string => (typeof table === "string" ? table : table.name);

function emptied({ held }: Member): Change[] {
  const changes = [...held.values()].map(({ key }): Change => ({ type: "delete", key }));
  held.clear();
  return changes;
}

/** What a collection must be told, with its rows brought up to date once nothing can throw. */
function changesTo({ options, held }: Member, { whole, key, columns, rows, remove }: TableRows): Change[] {
  const { getKey, table } = options;
  const at = key.map((column) => columns.indexOf(column));
  const changes: Change[] = [];
  const gone = whole ? new Set(held.keys()) : new Set(remove.map(idOf));
  const arrived: Change[] = [];
  const come: [id: string, row: { key: string | number; row: readonly unknown[] }][] = [];
  for (const row of rows) {
    const id = idOf(at.map((index) => row[index]));
    gone.delete(id);
    const before = held.get(id);
    if (before && same(before.row, row)) continue;
    const named = Object.fromEntries(columns.map((column, index) => [column, row[index]]));
    const value = typeof table === "string" ? named : table.row(named);
    come.push([id, { key: getKey(value), row }]);
    arrived.push({ type: before ? "update" : "insert", value });
  }
  // First: a row that came may have the key of one that went, as the collection names them.
  for (const id of gone) {
    const before = held.get(id);
    if (!before) continue;
    held.delete(id);
    changes.push({ type: "delete", key: before.key });
  }
  for (const [id, row] of come) held.set(id, row);
  return [...changes, ...arrived];
}

/**
 * Commits every collection's changes as one: a live query over several runs
 * once, after the last. TanStack DB does that for what commits within a
 * transaction, so here is one with no writes of its own. Returns what was
 * thrown by those who heard of it, which keeps no collection from its rows.
 */
function together(changes: { member: Member; changes: Change[] }[]): unknown[] {
  const errors: unknown[] = [];
  const attempt = (run: () => unknown) => {
    try {
      run();
    } catch (error) {
      errors.push(error);
    }
  };
  if (!changes.length) return errors;
  attempt(() =>
    createTransaction({ mutationFn: forward }).mutate(() => {
      for (const { member, changes: its } of changes) {
        // The first replaces whatever an earlier run left.
        member.params.begin({ snapshot: !member.ready });
        for (const change of its) member.params.write(change as never);
      }
      for (const { member } of changes) attempt(() => member.params.commit());
    }),
  );
  for (const { member } of changes) {
    if (member.ready) continue;
    member.ready = true;
    attempt(() => member.params.markReady());
  }
  return errors;
}

function raise(errors: readonly unknown[]) {
  if (errors.length) throw errors.length === 1 ? errors[0] : new AggregateError(errors, "Several listeners of these collections threw");
}

/** Someone who heard of the change wrote to a collection of their own at once, which made it part of the transaction: it goes to that collection's handler. */
async function forward({ transaction }: { transaction: { mutations: readonly PendingMutation[] } }) {
  const calls = new Map<Collection, Map<string, PendingMutation[]>>();
  for (const mutation of transaction.mutations) {
    const collection = mutation.collection as unknown as Collection;
    const byType = calls.get(collection) ?? new Map<string, PendingMutation[]>();
    calls.set(collection, byType.set(mutation.type, [...(byType.get(mutation.type) ?? []), mutation]));
  }
  await Promise.all(
    [...calls].flatMap(([collection, byType]) =>
      [...byType].map(([type, mutations]) => {
        const { onInsert, onUpdate, onDelete } = collection.config;
        const handler = type === "insert" ? onInsert : type === "update" ? onUpdate : onDelete;
        if (!handler) throw new Error(`The collection ${collection.id} takes no ${type}`);
        return handler({ transaction: Object.create(transaction, { mutations: { value: mutations } }), collection } as never);
      }),
    ),
  );
}

const idOf = (key: readonly unknown[]) => JSON.stringify(key, (_, value: unknown) => (typeof value === "bigint" ? `${value}n` : value));

const same = (one: readonly unknown[], other: readonly unknown[]) => one.length === other.length && one.every((value, at) => value === other[at] || (value instanceof Uint8Array && other[at] instanceof Uint8Array && value.join() === other[at].join()));
