<script setup lang="ts">
import { ref } from "vue";
import Shelf from "./Shelf.vue";

/** The examples' demo sign-in: this browser remembers a name (../sign-in/server.ts). */
const person = ref(localStorage.getItem("person"));
const typed = ref("");
function enter() {
  localStorage.setItem("person", (person.value = typed.value.trim().toLowerCase()));
}
function left() {
  localStorage.removeItem("person");
  person.value = null;
}
</script>

<template>
  <main>
    <Shelf v-if="person" :key="person" :person="person" @left="left" />
    <form v-else class="card" @submit.prevent="enter">
      <label for="user">Your name</label>
      <p class="hint">A demo sign-in: any name of 2 letters or more works, and each is its own person.</p>
      <div class="row">
        <input id="user" v-model="typed" data-testid="user" autocomplete="off" pattern="[A-Za-z][A-Za-z0-9\-]{1,30}" title="2 to 31 letters, digits or dashes, starting with a letter" required autofocus />
        <button data-testid="sign-in">Sign in</button>
      </div>
    </form>
  </main>
</template>
