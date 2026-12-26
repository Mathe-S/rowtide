<script setup lang="ts">
import { refusalText } from "@rowtide/sync/drizzle";
import type { DeviceSyncState } from "@rowtide/sync/browser";
import type { Json } from "@rowtide/sync/core";
import { count, eq, ilike, sum, useLiveQuery } from "@tanstack/vue-db";
import { onUnmounted, ref, shallowRef } from "vue";
import { openShelf } from "./replica";

const props = defineProps<{ person: string }>();
const emit = defineEmits<{ left: [] }>();

const { sync, handle, places, items } = openShelf(props.person);
const status = shallowRef(handle.status);
const state = shallowRef<DeviceSyncState>(sync.state);
const stops = [handle.subscribe((next) => (status.value = next)), sync.subscribe(() => (state.value = sync.state))];
onUnmounted(() => {
  for (const stop of stops) stop();
  void sync.stop();
});

// #region queries
const words = ref("");
/** Things with the name of their place, by name. A changed row changes its own line; nothing is read again. */
const { data: list } = useLiveQuery(
  (q) =>
    q
      .from({ item: items })
      .innerJoin({ place: places }, ({ item, place }) => eq(item.placeId, place.id))
      .where(({ item }) => ilike(item.name, `%${words.value}%`))
      .orderBy(({ item }) => item.name)
      .orderBy(({ item }) => item.id)
      .select(({ item, place }) => ({ id: item.id, name: item.name, amount: item.amount, place: place.name })),
  [words],
);
const { data: shelves } = useLiveQuery((q) => q.from({ place: places }).orderBy(({ place }) => place.name));
/** How many kinds of thing each place holds, and how many things. */
const { data: totals } = useLiveQuery((q) =>
  q
    .from({ item: items })
    .groupBy(({ item }) => item.placeId)
    .select(({ item }) => ({ placeId: item.placeId, kinds: count(item.id), things: sum(item.amount) })),
);
// #endregion queries

// #region write
const problem = ref("");
/** A write is the replica's, by its method's name: it shows in the collections at once, and a refusal takes it back. */
async function write(method: string, args: Json) {
  problem.value = "";
  const result = await handle.write(method, args);
  if (!result.local) return void (problem.value = "The shelf isn't open yet. Try again in a moment.");
  if ("error" in result) return void (problem.value = refusalText(result.error));
  const end = await result.settled;
  if (end.outcome === "refused") problem.value = `${refusalText(end.error)} It was undone.`;
}
// #endregion write

const newPlace = ref("");
const newItem = ref("");
const chosen = ref("");
function addPlace() {
  const id = crypto.randomUUID();
  void write("addPlace", { id, name: newPlace.value.trim() });
  [newPlace.value, chosen.value] = ["", id];
}
function addItem() {
  void write("addItem", { id: crypto.randomUUID(), placeId: chosen.value, name: newItem.value.trim() });
  newItem.value = "";
}
const amountOf = (placeId: string) => totals.value.find((total) => total.placeId === placeId);

async function leave() {
  const waiting = state.value.pendingWrites;
  if (waiting && !window.confirm(`${waiting} not saved on the server yet. Sign out and lose them?`)) return;
  await sync.signOut();
  emit("left");
}
</script>

<template>
  <header>
    <h1>What is where</h1>
    <p class="who">
      Signed in as <strong data-testid="person">{{ person }}</strong> <button type="button" class="quiet" @click="leave">Sign out</button>
    </p>
  </header>
  <p class="status" data-testid="status" :data-status="JSON.stringify({ ...status, waiting: state.pendingWrites, saved: state.saved })">{{ status.phase }}, {{ state.pendingWrites }} waiting to send</p>
  <p role="alert">{{ problem }}</p>

  <h2>Places</h2>
  <form class="row" @submit.prevent="addPlace">
    <input v-model="newPlace" aria-label="New place" placeholder="New place" required />
    <button>Add place</button>
  </form>
  <ul>
    <li v-for="place in shelves" :key="place.id" class="row" :data-place="place.name">
      <span class="grow"><strong>{{ place.name }}</strong> <span class="meta">kinds: {{ amountOf(place.id)?.kinds ?? 0 }}, things in all: {{ amountOf(place.id)?.things ?? 0 }}</span></span>
      <button type="button" class="quiet" @click="write('removePlace', { id: place.id })">Remove {{ place.name }}</button>
    </li>
  </ul>

  <h2>Things</h2>
  <form class="row" @submit.prevent="addItem">
    <input v-model="newItem" aria-label="New thing" placeholder="New thing" required />
    <select v-model="chosen" aria-label="Its place" required>
      <option value="" disabled>Where?</option>
      <option v-for="place in shelves" :key="place.id" :value="place.id">{{ place.name }}</option>
    </select>
    <button>Add thing</button>
  </form>
  <p class="row"><input v-model="words" type="text" aria-label="Find a thing" placeholder="Find a thing" /></p>
  <ul>
    <li v-for="item in list" :key="item.id" class="card row" :data-item="item.name">
      <span class="grow">{{ item.name }}, {{ item.place }}: {{ item.amount }}</span>
      <button type="button" :aria-label="`One fewer: ${item.name}`" :disabled="item.amount === 0" @click="write('addAmount', { id: item.id, by: -1 })">Fewer</button>
      <button type="button" :aria-label="`One more: ${item.name}`" @click="write('addAmount', { id: item.id, by: 1 })">More</button>
    </li>
  </ul>
</template>
