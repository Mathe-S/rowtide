import { startScene } from "./scene.js";

const $ = (id) => document.getElementById(id);
const page = document.body;

const copy = $("copy"), command = $("command"), copied = $("copied");
copy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(command.textContent);
    copy.textContent = "Copied";
    copied.textContent = "Command copied";
    setTimeout(() => { copy.textContent = "Copy command"; copied.textContent = ""; }, 1800);
  } catch {
    getSelection().selectAllChildren(command); // no clipboard: ready for the person's own copy
  }
});

// The page starts flat: readable without the picture. The tall sections come with it.
let scene = null;
const flatten = () => page.classList.add("flat");
page.classList.remove("flat");
try {
  scene = startScene($("sea"), {
    labels: { object: $("label-object"), owner: $("label-owner"), member: $("label-member"), offline: $("label-offline") },
    sections: { object: $("object"), rule: $("rule"), offline: $("offline"), rest: $("rest") },
    onStop: (why) => (why === "slow" ? setPaused(true) : flatten()),
  });
} catch (error) {
  console.error(error);
}
if (!scene) flatten();

const motion = $("motion"), calm = matchMedia("(prefers-reduced-motion: reduce)");
let paused;
function setPaused(on) {
  paused = on;
  motion.textContent = on ? "Play motion" : "Pause motion";
  scene?.setPaused(on);
}
motion.addEventListener("click", () => setPaused(!paused));
// Someone who asked their system for less motion gets a still picture, with nothing to play.
const follow = () => { motion.hidden = calm.matches; setPaused(calm.matches); };
calm.addEventListener("change", follow);
follow();

/** A button that does a thing and then offers to undo it. */
function toggle(button, words, said, change) {
  let on = false;
  button.addEventListener("click", () => {
    on = !on;
    button.textContent = words[Number(on)];
    button.classList.toggle("on", on);
    $("happened").textContent = said[Number(on)];
    change(on);
  });
}
toggle($("share"), ["Share the hiring plan", "Make it private"],
  ["The hiring plan has left the member’s replica.", "The hiring plan is now in the member’s replica, without its note."],
  (on) => scene?.setShared(on));
toggle($("remove"), ["Remove the member", "Add them back"],
  ["The member has a replica again.", "The member has no role now, and their replica is deleted."],
  (on) => scene?.setRemoved(on));
