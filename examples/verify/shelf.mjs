import { connectionTo } from "@rowtide/sync/testing";
import { current, expect, results, signIn, startWorker, status, until, wake } from "./harness.mjs";

/**
 * The shelf example in a real browser: a Vue page that reads its replica
 * through TanStack DB. A joined, sorted and filtered list, totals, a place
 * that goes with its things, a write the server refuses, and one made offline.
 */

const list = (page) => page.locator("[data-item]").evaluateAll((items) => items.map((item) => item.querySelector("span").textContent));
const reads = async (page, wanted, message) => {
  let last;
  await until(async () => (last = await list(page)).join() === wanted.join(), message).catch((error) => {
    throw new Error(`${error.message}: it reads ${last?.join(" | ")}`);
  });
};
const place = (page, name) => page.locator(`[data-place="${name}"]`);

async function addPlace(page, name) {
  await page.getByLabel("New place").fill(name);
  await page.getByRole("button", { name: "Add place" }).click();
  await place(page, name).waitFor();
}
async function addThing(page, name, where) {
  await page.getByLabel("New thing").fill(name);
  await page.getByLabel("Its place").selectOption({ label: where });
  await page.getByRole("button", { name: "Add thing" }).click();
}
const more = (page, name) => page.getByLabel(`One more: ${name}`).click();

export async function verifyShelf(browser, port) {
  const { check, done } = results("shelf");
  const worker = await startWorker("shelf", port);
  const connection = await connectionTo(worker.origin);
  const [adaContext, boContext] = [await browser.newContext(), await browser.newContext()];
  const problems = [];
  try {
    const [ada, bo] = [await adaContext.newPage(), await boContext.newPage()];
    for (const page of [ada, bo]) page.on("pageerror", (error) => problems.push(error.message));

    await check("a live query joins and sorts what two people write", async () => {
      await signIn(ada, connection.origin, "ada");
      await current(ada);
      await addPlace(ada, "Attic");
      await addPlace(ada, "Cellar");
      await addThing(ada, "Rope", "Attic");
      await addThing(ada, "Jam", "Cellar");
      await reads(ada, ["Jam, Cellar: 1", "Rope, Attic: 1"], "Ada's list isn't right");
      await signIn(bo, worker.origin, "bo");
      await reads(bo, ["Jam, Cellar: 1", "Rope, Attic: 1"], "Bo's list isn't right");
      await addThing(bo, "Lamp", "Attic");
      await reads(ada, ["Jam, Cellar: 1", "Lamp, Attic: 1", "Rope, Attic: 1"], "Bo's lamp didn't land in its place");
    });

    await check("a changed row changes its line and the totals, and two people's changes both count", async () => {
      await Promise.all([more(ada, "Jam"), more(ada, "Jam"), more(bo, "Jam"), more(bo, "Jam")]);
      await reads(ada, ["Jam, Cellar: 5", "Lamp, Attic: 1", "Rope, Attic: 1"], "the amount isn't right for Ada");
      await reads(bo, ["Jam, Cellar: 5", "Lamp, Attic: 1", "Rope, Attic: 1"], "the amount never changed");
      await until(async () => (await place(bo, "Cellar").textContent()).includes("kinds: 1, things in all: 5"), "the total never changed");
    });

    await check("a filter narrows the list, and hears of what comes", async () => {
      await ada.getByLabel("Find a thing").fill("la");
      await reads(ada, ["Lamp, Attic: 1"], "the filter didn't hold");
      await addThing(bo, "Ladder", "Cellar");
      await reads(ada, ["Ladder, Cellar: 1", "Lamp, Attic: 1"], "a new match never showed");
      await ada.getByLabel("Find a thing").fill("");
    });

    await check("what the server refuses is undone, and the person hears why", async () => {
      await more(ada, "Jam");
      await until(async () => (await ada.getByRole("alert").textContent()).includes("There is room for 5 of a thing. It was undone."), "no refusal was shown");
      await reads(ada, ["Jam, Cellar: 5", "Ladder, Cellar: 1", "Lamp, Attic: 1", "Rope, Attic: 1"], "the refused amount stayed");
    });

    await check("offline, a place goes with its things, and everyone hears of it afterwards", async () => {
      connection.cut("sync");
      await place(ada, "Attic").getByRole("button").click();
      await reads(ada, ["Jam, Cellar: 5", "Ladder, Cellar: 1"], "the attic's things stayed");
      expect((await status(ada)).waiting === 1, "the write doesn't wait");
      expect((await list(bo)).length === 4, "Bo heard of it");
      connection.restore();
      await wake(ada);
      await reads(bo, ["Jam, Cellar: 5", "Ladder, Cellar: 1"], "Bo never heard of it");
      await until(async () => (await status(ada)).waiting === 0, "the write never settled");
    });

    await check("a reload with the server cut off shows the saved shelf", async () => {
      connection.cut("sync");
      await ada.reload();
      await reads(ada, ["Jam, Cellar: 5", "Ladder, Cellar: 1"], "the saved replica wasn't shown");
      connection.restore();
    });

    await check("no page raised an error", async () => expect(problems.length === 0, problems.join("; ")));
  } finally {
    await adaContext.close();
    await boContext.close();
    await connection.close();
    await worker.stop();
  }
  return done();
}
