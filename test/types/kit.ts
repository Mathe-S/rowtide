import { all, defineObject, flag, integer, oneOf, optional, text } from "@rowtide/sync/drizzle";
import { createClient, type LiveReplica } from "@rowtide/sync/drizzle/react";
import { integer as integerColumn, sqliteTable, text as textColumn } from "drizzle-orm/sqlite-core";

/** The kit's types: what a definition lets through and what a page gets. Compiled by `pnpm check`, never run. */

const items = sqliteTable("items", { id: textColumn("id").primaryKey(), count: integerColumn("count").notNull() });

const object = defineObject({
  kind: "items",
  schema: { items },
  migrations: [],
  roles: ["owner", "guest"],
  roleOf: ({ caller }) => (caller.userId === "a" ? "owner" : null),
  visibility: { items: { owner: all, guest: { rows: all, columns: ["id"] } } },
  methods: ({ query, mutation }) => ({
    list: query(({ db }) => db.select().from(items).all()),
    pick: query({
      args: { kind: oneOf("a", "b"), on: optional(flag), other: optional(oneOf("c")) },
      run(_ctx, args) {
        const known: { kind: "a" | "b"; on?: boolean; other?: "c" } = args;
        return known.kind;
      },
    }),
    at: query({ args: { at: integer(), note: optional(text()) }, run: (_ctx, { at, note }) => `${at.toFixed()}${note?.length}` }),
    add: mutation({ instant: true, args: { id: text(3) }, run: (ctx, { id }) => void ctx.db.insert(items).values({ id, count: 1 }).run() }),
    role: query(({ role }) => {
      const known: "owner" | "guest" = role;
      return known;
    }),
    join: mutation({
      anyone: true,
      run({ role }) {
        // @ts-expect-error a caller without a role may call this one
        const known: "owner" | "guest" = role;
        return known;
      },
    }),
  }),
});

declare const replica: LiveReplica;
const { useQuery, useWrite } = createClient(object, { app: "a", getToken: async () => null, workers: {} as never });

export function Page() {
  const list: { id: string; count: number }[] | undefined = useQuery(replica, "list").value;
  const at: string | undefined = useQuery(replica, "at", { at: 1 }).value;
  // @ts-expect-error it needs its arguments
  useQuery(replica, "at");
  // @ts-expect-error of their types
  useQuery(replica, "at", { at: "1" });
  // @ts-expect-error it takes none
  useQuery(replica, "list", { at: 1 });
  // @ts-expect-error a mutation is no query
  useQuery(replica, "add", { id: "a" });
  // @ts-expect-error there is none of this name
  useQuery(replica, "nothing");
  const write = useWrite(replica);
  // @ts-expect-error a query is no mutation
  void write("list");
  // @ts-expect-error it needs its arguments
  void write("add");
  void write("add", { id: "a" }, { onShown() {} }).then((end) => {
    if (!end.ok) return end.undone;
    const nothing: null = end.value;
    return nothing;
  });
  return [list, at];
}

defineObject({
  kind: "items",
  schema: { items },
  migrations: [],
  roles: ["owner", "member", "guest"],
  roleOf: () => "guest",
  visibility: { items: { owner: all } },
  methods: ({ query, mutation }) => ({
    // `role` is one of those that `only` names.
    one: mutation({ only: "owner", run: ({ role }) => role satisfies "owner" }),
    two: query({ only: ["owner", "member"], server: true, args: { id: text(10) }, run: ({ role }, { id }) => [role satisfies "owner" | "member", id] }),
    all: query({ run: ({ role }) => role satisfies "owner" | "member" | "guest" }),
    // @ts-expect-error a role it hasn't
    none: query({ only: "admin", run: () => null }),
    // @ts-expect-error a mutation runs on the server as it is
    write: mutation({ server: true, run: () => null }),
  }),
});

const input = { kind: "items", schema: { items }, migrations: [], roles: ["owner"], roleOf: () => "owner", methods: () => ({}) } as const;
// @ts-expect-error every table has an entry
defineObject({ ...input, visibility: {} });
// @ts-expect-error a role it hasn't
defineObject({ ...input, visibility: { items: { guest: all } } });
// @ts-expect-error a column the table hasn't
defineObject({ ...input, visibility: { items: { owner: { rows: all, columns: ["id", "gone"] } } } });
// @ts-expect-error a role that isn't listed
defineObject({ ...input, roleOf: () => "guest", visibility: { items: { owner: all } } });
