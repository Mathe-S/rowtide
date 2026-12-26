import { describe, expect, it } from "vitest";
import { betterHolders } from "../src/browser/holder-rank.ts";

// Which of a hub's tabs should hold the replicas, by the schema versions its
// device code has. With whole tabs: transport/two-schemas.test.mjs.

const tab = (name, code) => ({ name, code: new Map(Object.entries(code)) });
const used = (...replicas) => replicas.map(([kind, schemaVersion]) => ({ kind, schemaVersion }));
const better = (holder, waiting, replicas) => betterHolders(holder.code, waiting, replicas).map(({ name }) => name);

const older = tab("older", { board: "1.a", list: "4.l" });
const newer = tab("newer", { board: "2.b", list: "4.l" });

describe("the tab the replicas should be with", () => {
  it("is one with newer code for an object of its version, however many the holder opens", () => {
    const replicas = used(["board", "2.b"], ["board", "1.a"], ["board", "1.a"], ["list", "4.l"]);
    expect(better(older, [newer], replicas)).toEqual(["newer"]);
    expect(better(newer, [older], replicas)).toEqual([]);
  });

  it("is the holder while no object is of the newer version", () => {
    expect(better(older, [newer], used(["board", "1.a"], ["list", "4.l"]))).toEqual([]);
  });

  it("is one that opens more of them, where neither version is the newer: after a rollback, or a deploy of rules alone", () => {
    expect(better(newer, [older], used(["board", "1.a"], ["list", "4.l"]))).toEqual(["older"]);
    const rules = tab("rules", { board: "1.c", list: "4.l" });
    expect(better(older, [rules], used(["board", "1.c"], ["list", "4.l"]))).toEqual(["rules"]);
    expect(better(older, [rules], used(["board", "1.c"], ["board", "1.a"]))).toEqual([]);
  });

  it("isn't one that is only as good, or whose code for the objects isn't known", () => {
    const replicas = used(["board", "2.b"], ["list", "4.l"]);
    expect(better(newer, [tab("same", { board: "2.b", list: "4.l" }), tab("new", {})], replicas)).toEqual([]);
    expect(better(older, [tab("new", {})], used())).toEqual([]);
  });

  it("is every one of the best, and has the newest code of three builds", () => {
    const newest = tab("newest", { board: "3.c", list: "4.l" });
    const too = tab("too", { board: "3.c", list: "4.l" });
    expect(better(older, [newer, newest, too], used(["board", "3.c"], ["board", "2.b"], ["board", "2.b"], ["list", "4.l"]))).toEqual(["newest", "too"]);
  });

  it("is settled after each has held them once at most, whatever their code", () => {
    let state = 1;
    const below = (n) => (state = (state * 48271) % 2147483647) % n;
    const version = () => `${1 + below(3)}.${"ab"[below(2)]}`;
    let passed = 0;
    for (let run = 0; run < 3_000; run++) {
      const kinds = ["x", "y", "z"];
      const tabs = Array.from({ length: 2 + below(4) }, (_, at) => tab(at, Object.fromEntries(kinds.flatMap((kind) => (below(4) ? [[kind, version()]] : [])))));
      const replicas = Array.from({ length: 1 + below(6) }, () => ({ kind: kinds[below(3)], schemaVersion: version() }));
      const held = [tabs[0]];
      for (;;) {
        const [next] = betterHolders(held.at(-1).code, tabs.filter((other) => other !== held.at(-1)), replicas);
        if (!next) break;
        expect(held).not.toContain(next);
        held.push(next);
      }
      passed += held.length - 1;
    }
    expect(passed).toBeGreaterThan(500);
  });
});
