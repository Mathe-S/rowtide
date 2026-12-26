import { rowsOf } from "@rowtide/sync/drizzle";
import type { ReplicaHandle } from "@rowtide/sync/browser";
import { scope } from "@rowtide/sync/core";
import { replicaTables } from "@rowtide/sync/tanstack-db";
import { createCollection, createLiveQueryCollection, eq } from "@tanstack/db";
import { items, places } from "../../shelf/shelf";

/** Compiled for docs/tanstack-db.md. */

declare const handle: ReplicaHandle;

// #region collections
const tables = replicaTables(handle); // Once for each replica that is open.

const itemsHere = createCollection(tables.collection({ table: rowsOf(items), getKey: (item) => item.id }));
const placesHere = createCollection(tables.collection({ table: rowsOf(places), getKey: (place) => place.id }));

const list = createLiveQueryCollection((q) =>
  q
    .from({ item: itemsHere })
    .innerJoin({ place: placesHere }, ({ item, place }) => eq(item.placeId, place.id))
    .orderBy(({ item }) => item.name)
    .select(({ item, place }) => ({ id: item.id, name: item.name, place: place.name })),
);
// #endregion collections

// #region named
type Item = { id: string; place_id: string; name: string; amount: number };
const named = createCollection(tables.collection({ table: "items", getKey: (item: Item) => item.id }));
// #endregion named

// #region parts
const december = createCollection(
  tables.collection({ table: rowsOf(items), getKey: (item) => item.id, needs: scope("month", "2026-12") }),
);
// #endregion parts

export { december, list, named };
