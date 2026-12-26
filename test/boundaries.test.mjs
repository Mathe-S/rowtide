import { expect, it } from "vitest";
import { checkImports } from "../scripts/boundaries.mjs";

it.each([
  ["core/index.ts", 'import type { ReactNode } from "react"'],
  ["core/index.ts", 'export * from "../browser/index.js"'],
  ["core/index.ts", 'import "cloudflare:workers"'],
  ["core/index.d.ts", 'declare module "cloudflare:workers" {}'],
  ["core/state.ts", 'import fs from "node:fs"'],
  ["core/state.ts", '/// <reference lib="dom" />'],
  ["browser/index.ts", 'import("../cloudflare/index.js")'],
  ["browser/index.ts", "import(name)"],
  ["browser/index.ts", 'import("@sqlite.org/sqlite-wasm")'],
  ["core/index.ts", 'import type { Database } from "@sqlite.org/sqlite-wasm"'],
  ["cloudflare/index.ts", 'export type { Page } from "@/web/app"'],
  ["react/view.tsx", 'import "../../../app/private.js"'],
  ["browser/index.d.ts", 'export type Leak = import("../cloudflare/index.js").State'],
  ["core/index.d.ts", 'export { type User } from "../../../app/user.js"'],
  ["core/index.ts", 'import "drizzle-orm"'],
  ["browser/index.ts", 'import type { Db } from "../drizzle/index.js"'],
  ["react/index.ts", 'import { eq } from "drizzle-orm"'],
  ["drizzle/index.ts", 'export * from "../browser/index.js"'],
  ["drizzle/index.ts", 'import { DurableObject } from "cloudflare:workers"'],
  ["drizzle/index.ts", 'export * from "./browser/index.js"'],
  ["drizzle/index.ts", 'import { drizzle } from "drizzle-orm/postgres-js"'],
  ["drizzle/browser/index.ts", 'import "../../cloudflare/index.js"'],
  ["drizzle/browser/index.ts", 'import "../cloudflare/index.js"'],
  ["drizzle/browser/index.ts", 'import { useState } from "react"'],
  ["drizzle/cloudflare/index.ts", 'import "../../browser/index.js"'],
  ["drizzle/react/index.ts", 'import "../cloudflare/index.js"'],
  // Drizzle stays out of a page's first load and out of the hub.
  ["drizzle/react/client.ts", 'import { objectSpec } from "../index.js"'],
  ["drizzle/browser/serve.ts", 'import { deviceRunner } from "../device.js"'],
  ["drizzle/browser/hub.ts", 'import { eq } from "drizzle-orm"'],
  ["drizzle/spec.ts", 'import { is } from "drizzle-orm"'],
  ["drizzle/react/index.ts", 'import("@sqlite.org/sqlite-wasm")'],
  ["tanstack-db/index.ts", 'import { rowReader } from "../drizzle/index.js"'],
  ["browser/index.ts", 'import { createTransaction } from "@tanstack/db"'],
  // The panel brings nothing of the engine into its own file.
  ["inspector/index.ts", 'import { watchReplica } from "../browser/index.js"'],
  // It runs in Node, beside a test, and brings nothing of the engine or of a test runner.
  ["testing/index.ts", 'import { SOCKET_PROTOCOL } from "../core/index.js"'],
  ["testing/index.ts", 'import { chromium } from "playwright"'],
  ["testing/index.ts", 'import fs from "node:fs"'],
])("rejects %s containing %s", (file, source) => {
  expect(() => checkImports(file, source)).toThrow("cannot import");
});

it("allows imports within a layer and through the public entry of a dependency", () => {
  checkImports("core/data.d.ts", 'import type { Id } from "./id.js"');
  checkImports("browser/client.ts", 'export * from "../core/index.js"');
  checkImports("browser/client.d.ts", 'import type { Database } from "@sqlite.org/sqlite-wasm"');
  checkImports("cloudflare/index.ts", 'import "cloudflare:workers"');
  checkImports("react/hook.tsx", 'import "react"; import "../browser/index.js"');
  checkImports("drizzle/rules.ts", 'import "../core/index.js"; import "drizzle-orm"; import "./caller.js"');
  checkImports("drizzle/browser/serve.ts", 'import "../../browser/index.js"; import "../caller.js"; import type { AnyObject } from "../object.js"; import("../device.js"); import("@sqlite.org/sqlite-wasm")');
  checkImports("drizzle/cloudflare/sync-object.ts", 'import "cloudflare:workers"; import "../../cloudflare/index.js"; import "drizzle-orm/durable-sqlite"');
  checkImports("tanstack-db/index.ts", 'import "@tanstack/db"; import { scopeKey } from "../core/index.js"');
  checkImports("inspector/index.ts", 'import type { DeviceSync } from "../browser/index.js"; import "./dom.js"');
  checkImports("testing/index.ts", 'import http from "node:http"; import net from "node:net"');
  checkImports("drizzle/react/client.ts", 'import "react"; import "../../react/index.js"; import("../browser/index.js")');
});
