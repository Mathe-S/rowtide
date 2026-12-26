import { describe, expect, it } from "vitest";
import { triggerName, triggerStatements, writesRuledTable } from "../src/cloudflare/index.ts";
import {
  all,
  CATCH_UP_WINDOW_MS,
  compileVisibility,
  notSent,
  own,
  syncCallerOf,
  syncReplicaSchema,
  syncSchemaVersion,
  tablesDependingOn,
} from "../src/core/index.ts";

// Tables described without a schema library: a name, a key and columns.
const table = (name, key, columns) => ({ name, key, columns: Object.fromEntries(columns.map((column) => [column, { name: `${column}_col` }])) });
const reader = {
  isTable: (value) => typeof value === "object" && value !== null && "columns" in value && "key" in value,
  name: (value) => value.name,
  primaryKey: (value) => value.key.map((column) => `${column}_col`),
  columns: (value) => value.columns,
};

const docs = table("docs", ["id"], ["title", "id", "owner", "secret"]);
const shares = table("shares", ["doc", "member"], ["doc", "member"]);
const audit = table("audit", ["id"], ["id", "note"]);
const schema = { docs, shares, audit, helper: () => null };
const mine = () => "owner = me";
const rule = (target, rest) => ({ kind: "rule", table: target, scope: null, dependsOn: [], history: null, ...rest });
const entries = () => ({
  docs: rule(docs, {
    roles: { owner: { rows: all }, member: { rows: mine, columns: ["title", "owner"], scoped: true, masked: { title: "'-'" } } },
    scope: { column: docs.columns.owner, is: "userId" },
    dependsOn: [own(shares), audit],
  }),
  shares: rule(shares, { roles: { member: { rows: mine, scoped: true } }, scope: { column: shares.columns.member, is: "identity" } }),
  audit: notSent("Operators only"),
});
const compile = (change = (value) => value) => compileVisibility(schema, ["owner", "member"], change(entries()), reader);

describe("compiling rules", () => {
  it("sends the key first, then the chosen columns in table order, and nothing without an entry", () => {
    const { tables, notSent: never } = compile();
    expect([...tables.keys()]).toEqual(["docs", "shares"]);
    expect([...never]).toEqual([["audit", "Operators only"]]);
    const compiled = tables.get("docs");
    expect(compiled.key).toEqual(["id_col"]);
    expect(compiled.roles.get("owner")).toMatchObject({ rows: all, columns: ["id_col", "title_col", "owner_col", "secret_col"], scoped: false });
    expect(compiled.roles.get("member")).toMatchObject({ columns: ["id_col", "title_col", "owner_col"], scoped: true });
    expect([...compiled.roles.get("member").masked]).toEqual([["title_col", "'-'"]]);
    expect(compiled.roles.get("guest")).toBeUndefined();
    expect(compiled.scope).toEqual({ column: "owner_col", is: "userId" });
    expect([compiled.dependsOn, [...compiled.ownDependsOn]]).toEqual([["shares", "audit"], ["shares"]]);
    expect(tables.get("shares").key).toEqual(["doc_col", "member_col"]);
  });

  it.each([
    ["a table with no entry", (value) => ({ ...value, shares: undefined }), "neither a visibility rule nor notSent"],
    ["an entry that is not a table", (value) => ({ ...value, helper: notSent("x") }), "isn't a table of the schema"],
    ["a rule for another table", (value) => ({ ...value, shares: { ...value.shares, table: docs } }), "is for another table"],
    ["an unknown role", (value) => ({ ...value, shares: { ...value.shares, roles: { admin: { rows: all } } } }), 'names role "admin"'],
    ["an unknown column", (value) => ({ ...value, shares: { ...value.shares, roles: { member: { rows: all, columns: ["nope"] } } } }), 'names column "nope"'],
    ["a scoped role without a scope", (value) => ({ ...value, shares: { ...value.shares, scope: null } }), "names no scope column"],
    [
      "a scope from another table",
      (value) => ({ ...value, shares: { ...value.shares, scope: { column: docs.columns.owner, is: "userId" } } }),
      "column of another table",
    ],
    ["a masked key", (value) => ({ ...value, shares: { ...value.shares, roles: { member: { rows: all, masked: { doc: "1" } } } } }), "masks its primary key"],
    [
      "a masked column the role isn't sent",
      (value) => ({ ...value, docs: { ...value.docs, roles: { member: { rows: all, columns: ["title"], masked: { secret: "1" } } } } }),
      "isn't sent",
    ],
    ["a dependency outside the schema", (value) => ({ ...value, docs: { ...value.docs, dependsOn: [table("gone", ["id"], ["id"])] } }), "isn't in the schema"],
    ["an own() dependency without a scope", (value) => ({ ...value, docs: { ...value.docs, dependsOn: [own(audit)] } }), "no rule with a scope"],
  ])("refuses %s", (_name, change, message) => {
    expect(() => compile(change)).toThrow(message);
  });

  it("refuses a platform table and an empty reason", () => {
    const internal = table("_jobs", ["id"], ["id"]);
    expect(() => compileVisibility({ internal }, ["owner"], { internal: rule(internal, { roles: {} }) }, reader)).toThrow("Platform table _jobs");
    expect(() => notSent(" ")).toThrow("says why");
  });

  it("names the tables a write can change visibility of, an own() dependency only for the writer's people", () => {
    const rules = compile();
    expect(tablesDependingOn(rules, ["shares"])).toEqual(["docs"]);
    expect(tablesDependingOn(rules, ["shares"], new Set())).toEqual([]);
    expect(tablesDependingOn(rules, ["shares"], new Set(["shares"]))).toEqual(["docs"]);
    expect(tablesDependingOn(rules, ["audit"], new Set())).toEqual(["docs"]);
    expect(tablesDependingOn(rules, ["docs"])).toEqual([]);
  });
});

describe("the caller", () => {
  const ann = { userId: "u1", identity: "idp|u1", email: "never copied" };

  it("has the role the server derives, and none when it derives none or an unknown one", () => {
    expect(syncCallerOf(["owner", "member"], ann, () => "member")).toEqual({ userId: "u1", identity: "idp|u1", role: "member" });
    expect(syncCallerOf(["owner", "member"], ann, () => null)).toBeNull();
    expect(syncCallerOf(["owner", "member"], ann, () => "admin")).toBeNull();
    expect(syncCallerOf(["owner"], null, () => "owner")).toBeNull();
  });
});

describe("the schema version", () => {
  const version = (tags = ["0000_a", "0001_b"], change) => syncSchemaVersion(tags, compile(change).tables.values());

  it("is stable, counts the migrations and labels a replica with its role", () => {
    expect(version()).toBe(version());
    expect(version()).toMatch(/^2\.[0-9a-f]{16}$/);
    expect(syncReplicaSchema(version(), "member")).toBe(`${version()}:member`);
    expect(() => syncReplicaSchema(version(), "a:b")).toThrow("can't label");
    expect(CATCH_UP_WINDOW_MS).toBe(7 * 24 * 60 * 60_000);
  });

  it("changes with a migration, a sent column or a mask, and not with a row condition", () => {
    const base = version();
    expect(version(["0000_a", "0001_c"])).not.toBe(base);
    const member = (patch) => (value) => ({
      ...value,
      docs: { ...value.docs, roles: { ...value.docs.roles, member: { ...value.docs.roles.member, ...patch } } },
    });
    expect(version(undefined, member({ columns: ["title"], masked: undefined }))).not.toBe(base);
    expect(version(undefined, member({ masked: undefined }))).not.toBe(base);
    expect(version(undefined, member({ rows: all }))).toBe(base);
  });
});

describe("the change log's triggers", () => {
  it("keep their names, and log the old key and the scopes of a moved row", () => {
    const statements = triggerStatements("docs", ["id"], "owner");
    expect([...statements.keys()]).toEqual(["_log_docs_insert", "_log_docs_update", "_log_docs_delete"]);
    expect(triggerName("card_tags", "update")).toBe("_log_card_tags_update");
    expect(statements.get("_log_docs_update")).toContain('CAST(NEW."owner" AS TEXT)');
    expect(triggerStatements("shares", ["doc", "member"]).get("_log_shares_insert")).toContain('json_array(NEW."doc", NEW."member")');
  });

  it("raise the version for writes that reach a ruled table, read or not", () => {
    const reaching = new Set(["docs"]);
    expect(writesRuledTable(reaching, "docs", "UPDATE docs SET title = 1")).toBe(true);
    expect(writesRuledTable(reaching, "audit", "INSERT INTO audit VALUES (1)")).toBe(false);
    expect(writesRuledTable(reaching, null, "WITH x AS (SELECT 1) INSERT INTO docs SELECT * FROM x")).toBe(true);
    expect(writesRuledTable(reaching, null, "SELECT 1")).toBe(false);
  });
});
