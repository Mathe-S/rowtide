import { describe, expect, it } from "vitest";
import { all, compileVisibility, createReplicaRunner, isScope, MAX_SCOPE_SIZE, notSent, parseSyncClientMessage, scope, scopeKey, scopeOf, syncSchemaVersion } from "../src/core/index.ts";

// Parts of an object's rows, without a database: their names, their compiling, and which methods a replica that holds some of them may run.

describe("a scope's key", () => {
  it("is the same for the same arguments however they were written, and names them again", () => {
    const one = scope("range", { to: 2, from: { day: 1, at: [3, { b: 1, a: 2 }] } });
    const other = scope("range", { from: { at: [3, { a: 2, b: 1 }], day: 1 }, to: 2 });
    expect(scopeKey(one)).toBe(scopeKey(other));
    expect(scopeOf(scopeKey(one))).toEqual(one);
    expect(scopeKey(scope("all"))).toBe(scopeKey({ scope: "all", args: null }));
    expect(scopeKey(scope("a", ["b"]))).not.toBe(scopeKey(scope("a", "b")));
  });

  it("takes as much room as it is long: other letters are written out", () => {
    const key = scopeKey(scope("name", "Åse 🙂"));
    expect(new TextEncoder().encode(key).length).toBe(key.length);
    expect(scopeOf(key)).toEqual(scope("name", "Åse 🙂"));
    // As long as the object lets it be, by that count.
    const long = { t: "follow", scope: "name", args: "å".repeat(Math.ceil(MAX_SCOPE_SIZE / 6)) };
    expect(() => parseSyncClientMessage(long)).toThrow("bad scope");
  });
});

const table = (name) => ({ table: name });
const schema = { tasks: table("tasks"), events: table("events"), people: table("people") };
const reader = { isTable: (value) => typeof value?.table === "string", name: ({ table: name }) => name, primaryKey: () => ["id"], columns: () => ({ id: { name: "id" }, day: { name: "day" } }) };
const rule = (of, more = {}) => ({ kind: "rule", table: of, roles: { member: { rows: all } }, scope: null, dependsOn: [], history: null, ...more });
const entries = { tasks: rule(schema.tasks), events: rule(schema.events), people: notSent("test") };
const isText = (args) => typeof args === "string";
const compile = (scopes) => compileVisibility(schema, ["member"], entries, reader, scopes);

describe("compiling scopes", () => {
  it("joins each scope's condition to the tables it names, and leaves the others whole", () => {
    const { scopes, tables } = compile({ project: { args: isText, tables: { tasks: "by project" } }, since: { args: isText, tables: { events: "by day", tasks: "by age" } } });
    expect([...tables.get("tasks").parts]).toEqual([["project", "by project"], ["since", "by age"]]);
    expect([...tables.get("events").parts.keys()]).toEqual(["since"]);
    expect([...scopes.get("since").tables]).toEqual(["events", "tasks"]);
    expect(compile().tables.get("tasks").parts).toBeNull();
  });

  it("refuses one that couldn't narrow anything", () => {
    expect(() => compile({ project: { args: isText, tables: {} } })).toThrow(/names no table/);
    expect(() => compile({ project: { args: isText, tables: { task: "x" } } })).toThrow(/isn't a table/);
    expect(() => compile({ project: { args: isText, tables: { people: "x" } } })).toThrow(/no visibility rule/);
    expect(() => compile({ "by project": { args: isText, tables: { tasks: "x" } } })).toThrow(/can't name a scope/);
  });

  it("gives a part only for arguments its check says yes to", () => {
    const { scopes } = compile({
      project: { args: isText, tables: { tasks: "x" } },
      loose: { args: () => 1, tables: { tasks: "x" } },
      broken: { args: ({ id }) => id.length > 0, tables: { tasks: "x" } },
    });
    expect([scope("project", "p"), scope("project", 1), scope("loose"), scope("broken", {}), scope("none")].map((ref) => isScope(scopes, ref))).toEqual([true, false, false, false, false]);
    expect(isScope(undefined, scope("project", "p"))).toBe(false);
  });

  it("makes another schema version, and none for an object that is held whole", () => {
    const version = (scopes) => syncSchemaVersion(["0000"], compile(scopes).tables.values());
    const project = { args: isText, tables: { tasks: "x" } };
    expect(version({})).toBe(version(undefined));
    expect(version({ project })).not.toBe(version(undefined));
    expect(version({ project, since: project })).toBe(version({ since: project, project }));
  });
});

describe("a method over a replica that holds parts", () => {
  const { scopes } = compile({ project: { args: isText, tables: { tasks: "x" } }, since: { args: isText, tables: { events: "x" } } });
  const reads = { whole: ["other"], tasks: ["tasks"], both: ["events", "tasks"], undeclared: ["tasks"], wrong: ["tasks"] };
  const needs = {
    tasks: ({ id }) => scope("project", id.trim()),
    both: ({ id }) => [scope("project", id), scope("since", id)],
    wrong: () => scope("since", "p"),
  };
  const ran = [];
  const runner = createReplicaRunner({
    kind: "test",
    schemaVersion: "1.0",
    migrations: { journal: { entries: [] }, migrations: {} },
    scopes,
    needs: (method, args) => needs[method]?.(args),
    verdict: () => null,
    query: (method) => (reads[method] ? () => (ran.push(method), { outcome: { value: method }, tables: reads[method] }) : undefined),
    instant: Object.keys(reads),
    mutation: (method) => (reads[method] ? () => (ran.push(method), { outcome: { value: method }, read: [], written: reads[method] }) : undefined),
    refusal: () => null,
  });
  const input = (method, held, args = { id: "p" }) => ({ objectName: "x", role: "member", method, args, caller: {}, scopes: new Set(held.map(scopeKey)) });
  const run = (...given) => runner.run({}, input(...given));
  const write = (...given) => runner.write({}, { ...input(...given), id: "w", now: 0 });
  const project = scope("project", "p");

  it("is local only with every part it needs", () => {
    for (const does of [run, write]) {
      expect(does("whole", [])).toMatchObject({ local: true, value: "whole" });
      expect(does("tasks", [project])).toMatchObject({ local: true, value: "tasks" });
      expect(does("both", [project, scope("since", "p")])).toMatchObject({ local: true });
      ran.length = 0;
      expect(does("tasks", [])).toEqual({ local: false, reason: "not-held" });
      expect(does("tasks", [scope("project", "q")])).toEqual({ local: false, reason: "not-held" });
      expect(does("both", [project])).toEqual({ local: false, reason: "not-held" });
      // It isn't even run: half the rows could have made it write the wrong thing.
      expect(ran).toEqual([]);
    }
  });

  it("isn't when it touches a table in parts and doesn't say which, or names a part of another table", () => {
    for (const does of [run, write]) {
      expect(does("undeclared", [project])).toEqual({ local: false, reason: "unscoped" });
      expect(does("wrong", [project, scope("since", "p")])).toEqual({ local: false, reason: "unscoped" });
    }
  });

  it("leaves arguments it can't read to the server", () => {
    for (const does of [run, write]) expect(does("tasks", [project], { id: null })).toEqual({ local: false, reason: "unavailable" });
  });
});
