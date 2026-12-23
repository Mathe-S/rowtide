import { describe, expect, it } from "vitest";
import { notes as notesDefinition } from "../../examples/notes/notes";
import { defineSync, notSent, schemaVersionOf } from "../../src/drizzle/index.ts";
import { workspace as workspaceDefinition } from "../../examples/workspace/workspace";

/** A replica's schema version (`syncSchemaVersion`, through the kit's `schemaVersionOf`): a replica under another version is replaced. */

describe("syncSchemaVersion", () => {
  it("is stable for the same migrations and rules", () => {
    expect(schemaVersionOf(notesDefinition)).toBe(schemaVersionOf(notesDefinition));
    expect(schemaVersionOf(notesDefinition)).toMatch(/^\d+\.[0-9a-f]{16}$/);
    expect(schemaVersionOf(workspaceDefinition)).not.toBe(schemaVersionOf(notesDefinition));
  });

  it("changes with a new migration", () => {
    const { migrations } = notesDefinition;
    const more = {
      ...notesDefinition,
      migrations: {
        journal: { entries: [...migrations.journal.entries, { idx: migrations.journal.entries.length, tag: "9999_more" }] },
        migrations: { ...migrations.migrations },
      },
    };
    expect(schemaVersionOf(more)).not.toBe(schemaVersionOf(notesDefinition));
  });

  it("changes when a rule's tables change", () => {
    const { schema, sync } = workspaceDefinition;
    const fewer = defineSync(schema, {
      roles: sync.roles,
      roleOf: sync.roleOf,
      tables: Object.fromEntries(Object.keys(schema).map((key) => [key, notSent("test")])),
    });
    expect(schemaVersionOf({ ...workspaceDefinition, sync: fewer })).not.toBe(schemaVersionOf(workspaceDefinition));
  });
});
