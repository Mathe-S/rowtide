import { is } from "drizzle-orm";
import { SQLiteTable } from "drizzle-orm/sqlite-core";
import {
  all,
  type Json,
  type MigrateWrite,
  type NotSent,
  type ReplicaMigrations,
  type ScopeRef,
} from "../core/index.js";
import { parseArgs, type ArgsInput, type ArgsOf } from "./args.js";
import type { Caller } from "./caller.js";
import { Refusal } from "./refusal.js";
import { defineSync, visibility, type Db, type RoleRule, type RowCondition, type Rule, type Schema, type Scopes, type SyncRules, type TableKeys } from "./rules.js";

/**
 * One object, described once for its Durable Object and for the browser:
 * its Drizzle tables, migrations, visibility rules and methods.
 */

/** What a method gets, on the server and in a replica alike. */
export type MethodContext<S extends Schema = Schema, R extends string = string> = {
  db: Db<S>;
  caller: Caller;
  /** The caller's role in this object. Null only in a method for `anyone`. */
  role: R;
  /** The server's clock for a confirmed write; the device's corrected clock for an instant one. */
  now: number;
  objectName: string;
  /** True in the Durable Object. A check that needs what only the server has runs behind it. */
  onServer: boolean;
};

/** The parts a method reads and writes, from its arguments: without it, one that touches a table sent in parts isn't run in a replica. */
type Needs = { needs?(args: Json): ScopeRef | readonly ScopeRef[] };

/**
 * A method as the engine runs it, over arguments it hasn't checked.
 * `anyone`: it also runs for a signed-in caller without a role, on the
 * server; every other method refuses them (`forbidden`). `only`: the roles
 * it runs for, when not all of them. `check`: the arguments as its handler
 * gets them, or a refusal.
 */
export type Method<S extends Schema = Schema> = Needs & { anyone?: boolean; only?: readonly string[]; check?(args: Json): Json } & (
    /** `server`: only the server runs it, over every row. */
    | { type: "query"; server?: boolean; run(ctx: MethodContext<S>, args: Json): Json }
    /** `instant`: a tab runs it in its replica first and the server confirms or refuses it. */
    | { type: "mutation"; instant?: boolean; run(ctx: MethodContext<S>, args: Json): Json }
  );

/** The arguments and result of a method, for the client's types; there is no such value at run time. */
type Typed<A, V> = { readonly "~types"?: { args: A; value: V } };
/** A method that returns nothing answers null. */
type Answered<V> = V extends void ? null : V;

type Returned = Json | void;
export type Query<S extends Schema, A, V> = Extract<Method<S>, { type: "query" }> & Typed<A, V>;
export type Mutation<S extends Schema, A, V> = Extract<Method<S>, { type: "mutation" }> & Typed<A, V>;

type Role<R extends string, Anyone> = Anyone extends true ? R | null : R;
type Context<S extends Schema, R extends string, Anyone> = Omit<MethodContext<S, R>, "role"> & { role: Role<R, Anyone> };

/** `O`: the roles a method is for. */
type For<O extends string, Anyone> = {
  /** Also for a signed-in caller without a role here, whose `role` is null. */
  anyone?: Anyone;
  /** The role or roles that may call it; every other caller is refused (`forbidden`). All of them when left out. */
  only?: O | readonly O[];
};
type Described<S extends Schema, O extends string, A extends ArgsInput, V, Anyone extends boolean> = For<O, Anyone> & {
  args: A;
  /** The parts it reads and writes, for tables sent in parts (`scopes`). */
  needs?(args: ArgsOf<A>): ScopeRef | readonly ScopeRef[];
  run(ctx: Context<S, NoInfer<O>, Anyone>, args: ArgsOf<A>): V;
};
type Plain<S extends Schema, O extends string, V, Anyone extends boolean> = For<O, Anyone> & {
  args?: undefined;
  needs?(): ScopeRef | readonly ScopeRef[];
  run(ctx: Context<S, NoInfer<O>, Anyone>): V;
};
type OnServer = {
  /**
   * Only the server answers it, and it reads every row of every table: it
   * decides itself what the caller may know. Without this, a query reads what
   * the caller's role may see, in the replica and on the server alike.
   */
  server?: boolean;
};
type Instant = {
  /** Runs in the person's replica first: it shows at once, works offline, and the server confirms or refuses it. */
  instant?: boolean;
};

/** Makes an object's methods; `defineObject` hands it to `methods`, typed for the object's tables and roles. */
export type MethodKit<S extends Schema, R extends string> = {
  /** Reads what the caller's role may see. A tab runs it over its replica when the replica has all it reads, else the server does. */
  query<V extends Json>(run: (ctx: MethodContext<S, R>) => V): Query<S, void, V>;
  query<const A extends ArgsInput, V extends Json, Anyone extends boolean = false, O extends R = R>(method: Described<S, O, A, V, Anyone> & OnServer): Query<S, ArgsOf<A>, V>;
  query<V extends Json, Anyone extends boolean = false, O extends R = R>(method: Plain<S, O, V, Anyone> & OnServer): Query<S, void, V>;
  /** Writes, in one transaction. On the server it reads every row. */
  mutation<const A extends ArgsInput, V extends Returned, Anyone extends boolean = false, O extends R = R>(method: Described<S, O, A, V, Anyone> & Instant): Mutation<S, ArgsOf<A>, Answered<V>>;
  mutation<V extends Returned, Anyone extends boolean = false, O extends R = R>(method: Plain<S, O, V, Anyone> & Instant): Mutation<S, void, Answered<V>>;
};

type LooseMethod = { args?: ArgsInput; needs?(args: unknown): ScopeRef | readonly ScopeRef[]; anyone?: boolean; only?: string | readonly string[]; server?: boolean; instant?: boolean; run(ctx: unknown, args: unknown): Returned };

function method(type: "query" | "mutation", input: LooseMethod | LooseMethod["run"]) {
  const { args: description, needs, anyone, only: named, server, instant, run } = typeof input === "function" ? { run: input } : (input as Partial<LooseMethod> & Pick<LooseMethod, "run">);
  const only = typeof named === "string" ? [named] : named;
  if (anyone && only) throw new Error("A method for anyone can't be for some roles only");
  const checked = (args: Json) => (description ? parseArgs(description, args) : undefined);
  return {
    type,
    ...(anyone ? { anyone } : {}),
    ...(only ? { only } : {}),
    ...(type === "query" && server ? { server } : {}),
    check: (args: Json) => (checked(args) ?? null) as Json,
    ...(type === "mutation" ? { instant: instant === true } : {}),
    ...(needs ? { needs: (args: Json) => needs(checked(args)) } : {}),
    run(ctx: Pick<MethodContext, "role">, args: Json): Json {
      if (only && !only.includes(ctx.role)) throw new Refusal("forbidden");
      return run(ctx, checked(args)) ?? null;
    },
  };
}

/** `query` and `mutation` for an object with tables `S` and roles `R`, for methods written outside `defineObject`. */
export function methodKit<S extends Schema, R extends string = string>(): MethodKit<S, R> {
  return { query: (input: never) => method("query", input), mutation: (input: never) => method("mutation", input) } as unknown as MethodKit<S, R>;
}

export type Methods<S extends Schema> = Readonly<Record<string, Method<S>>>;

export type ObjectDefinition<S extends Schema = Schema, M extends Methods<S> = Methods<S>> = {
  /** The object kind: part of its URL and of its replica's file name. */
  kind: string;
  schema: S;
  /** The SQL that builds the object's tables, and a replica's. Add entries; never edit one that shipped. */
  migrations: ReplicaMigrations;
  sync: SyncRules<S>;
  methods: M;
  /** What becomes of a write that waited on a device through a deploy with another schema (`ReplicaMethods.migrateWrite`). */
  migrateWrite?: MigrateWrite;
};

/** An object of any tables and methods, for code that only passes it on. */
export type AnyObject = ObjectDefinition<any, any>;

/** One shipped change of the tables. Statements are separated by `--> statement-breakpoint`, as drizzle-kit writes them. */
export type Migration = { tag: string; sql: string };

/** Builds the migrations from statements in order: one entry per shipped change. */
export function migrations(entries: readonly Migration[]): ReplicaMigrations {
  return {
    journal: { entries: entries.map((entry, idx) => ({ idx, tag: entry.tag })) },
    migrations: Object.fromEntries(entries.map((entry, idx) => [`m${String(idx).padStart(4, "0")}`, entry.sql])),
  };
}

/** Who sees a table: per role `all` its rows, a condition, or a condition with the columns sent. A role left out gets nothing of it. */
export type RoleRows<S extends Schema, R extends string, T extends SQLiteTable> = { readonly [K in R]?: typeof all | RowCondition<S> | RoleRule<S, T> };

/** One entry for every table: who sees it, `visibility(table, …)` for a rule that needs more, or `notSent(reason)`. */
export type Visibility<S extends Schema, R extends string> = {
  readonly [K in TableKeys<S>]: RoleRows<S, R, Extract<S[K], SQLiteTable>> | Rule<S, never> | Rule<S> | NotSent;
};

export type ObjectInput<S extends Schema, R extends string, M> = {
  /** The object's kind: part of its address (`/live/<kind>/<name>`) and of its replicas' file names. */
  kind: string;
  /** Its Drizzle tables. Each needs exactly one primary key. */
  schema: S;
  /** Its tables' SQL, one entry per shipped change, or what drizzle-kit wrote (`drizzle/migrations.js`). */
  migrations: readonly Migration[] | ReplicaMigrations;
  roles: readonly R[];
  /** The caller's role in this object, or null: they get nothing and may call nothing but methods for `anyone`. */
  roleOf(ctx: { db: Db<NoInfer<S>>; caller: Caller; objectName: string }): NoInfer<R> | null;
  visibility: Visibility<NoInfer<S>, NoInfer<R>>;
  /** Named parts of an object too large to hold whole. */
  scopes?: Scopes<NoInfer<S>>;
  /** Any text. Give another one with every change to a row condition, `scoped`, `scope` or `history`, so devices drop the rows they may no longer hold. */
  rulesRevision?: string;
  migrateWrite?: MigrateWrite;
  methods(kit: MethodKit<NoInfer<S>, NoInfer<R>>): M;
};

const KIND = /^[a-z][a-z0-9-]{0,40}$/;

/** Describes an object. Load it in the Worker and in the browser alike: a write runs the same method in both. */
export function defineObject<S extends Schema, const R extends string, M extends Methods<S>>(input: ObjectInput<S, R, M>): ObjectDefinition<S, M> {
  if (!KIND.test(input.kind)) throw new Error(`An object's kind is part of its address: "${input.kind}" must be lowercase letters, digits and dashes`);
  const given = input.migrations;
  const tables = Object.fromEntries(
    Object.entries(input.visibility as Record<string, object>).map(([key, entry]) => {
      if ("kind" in entry && typeof entry.kind === "string") return [key, entry];
      const table = input.schema[key];
      if (!is(table, SQLiteTable)) throw new Error(`visibility.${key} isn't a table of the schema`);
      const roles = Object.fromEntries(Object.entries(entry).map(([role, rows]) => [role, typeof rows === "object" && rows !== null ? rows : { rows }]));
      return [key, visibility(table, { roles })];
    }),
  );
  return {
    kind: input.kind,
    schema: input.schema,
    migrations: "journal" in given ? given : migrations(given),
    sync: defineSync<S>(input.schema, {
      roles: input.roles,
      roleOf: input.roleOf as SyncRules<S>["roleOf"],
      tables: tables as never,
      scopes: input.scopes as Scopes<S> | undefined,
      rulesRevision: input.rulesRevision,
    }),
    methods: input.methods(methodKit<S, R>()),
    ...(input.migrateWrite ? { migrateWrite: input.migrateWrite } : {}),
  };
}

/** The method called `name`, or undefined. A name comes from a device: `toString` is no method. */
export const methodOf = <S extends Schema>(definition: Pick<ObjectDefinition<S>, "methods">, name: string): Method<S> | undefined =>
  Object.hasOwn(definition.methods, name) ? definition.methods[name] : undefined;
