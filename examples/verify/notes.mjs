import { current, expect, results, signIn, startProxy, startWorker, status, until, wake } from "./harness.mjs";

/**
 * The notes example in a real browser, against a local Worker: two people,
 * two tabs, a reload with sync cut off, writes made offline, a refusal the
 * replica makes itself and one only the server makes.
 */

const bodies = (page) => page.getByTestId("note-body").allTextContents();
const has = (page, body) => until(async () => (await bodies(page)).includes(body), `"${body}" never showed`);
const gone = (page, body) => until(async () => !(await bodies(page)).includes(body), `"${body}" never went`);
const note = (page, body) => page.getByTestId("note").filter({ hasText: body });

async function add(page, body) {
  await page.getByTestId("new-note").fill(body);
  await page.getByTestId("add").click();
}

async function edit(page, from, to) {
  await note(page, from).getByTestId("edit").click();
  await page.getByTestId("edit-body").fill(to);
  await page.getByTestId("save").click();
}

export async function verifyNotes(browser, port) {
  const { check, done } = results("notes");
  const worker = await startWorker("notes", port);
  // Ada reaches the Worker through a proxy that can cut her sync off; Bo goes straight to it.
  const proxy = await startProxy(port, port + 50);
  const adaContext = await browser.newContext();
  const boContext = await browser.newContext();
  const problems = [];
  try {
    const ada = await adaContext.newPage();
    const bo = await boContext.newPage();
    for (const [who, page] of [
      ["ada", ada],
      ["bo", bo],
    ])
      page.on("pageerror", (error) => problems.push(`${who}: ${error.message}`));

    await check("a person signs in and their replica becomes current", async () => {
      await signIn(ada, proxy.origin, "ada");
      await current(ada);
      await ada.getByTestId("empty").waitFor();
      expect((await status(ada)).saved, "the replica is kept in memory, not saved");
    });

    await check("a note is created and read from the replica", async () => {
      await add(ada, "milk");
      await has(ada, "milk");
      expect((await ada.getByTestId("notes").getAttribute("data-from")) === "replica", "the list came from the server");
      await until(async () => (await status(ada)).pending === 0, "the write never settled");
    });

    await check("a second person sees it, and each sees the other's writes", async () => {
      await signIn(bo, worker.origin, "bo");
      await has(bo, "milk");
      await add(bo, "tea");
      await has(ada, "tea");
    });

    await check("an edit reaches the other person", async () => {
      await edit(ada, "tea", "green tea");
      await has(bo, "green tea");
      await gone(bo, "tea");
    });

    await check("the replica refuses what the server would: only an author removes a note", async () => {
      await note(bo, "milk").getByTestId("remove").click();
      await until(async () => (await bo.getByTestId("problem").textContent())?.includes("Only its author"), "no refusal was shown");
      expect((await bodies(bo)).includes("milk") && (await bodies(ada)).includes("milk"), "the note went anyway");
    });

    await check("a note is deleted for both people", async () => {
      await note(ada, "milk").getByTestId("remove").click();
      await gone(ada, "milk");
      await gone(bo, "milk");
    });

    await check("the server refuses a write the replica accepted, and the replica undoes it", async () => {
      await add(ada, "buy spam");
      await until(async () => (await ada.getByTestId("problem").textContent())?.includes("undone"), "no refusal was shown");
      await gone(ada, "buy spam");
      expect(!(await bodies(bo)).includes("buy spam"), "the other person got the refused note");
      const held = await ada.evaluate(() => window.rowtide.inspect());
      expect(held.tables.notes === 1, `the replica holds ${held.tables.notes} notes, not 1`);
    });

    let second;
    await check("a second tab shares the replica and the one socket", async () => {
      second = await adaContext.newPage();
      await second.goto(proxy.origin);
      await has(second, "green tea");
      await current(second);
      const holding = [(await status(ada)).holding, (await status(second)).holding];
      expect(holding.filter(Boolean).length === 1, `tabs holding the replicas: ${holding}`);
      await add(second, "from the second tab");
      await has(ada, "from the second tab");
      await has(bo, "from the second tab");
      const held = await second.evaluate(() => window.rowtide.inspect());
      expect(held.link.sockets === 1, `the hub opened ${held.link.sockets} sockets for two tabs`);
    });

    await check("when the holding tab closes, the other takes over and keeps writing", async () => {
      await ada.close();
      await until(async () => (await status(second)).holding, "the second tab never took the replicas");
      await current(second);
      await add(second, "after the hand-over");
      await has(bo, "after the hand-over");
    });

    await check("a reload with sync cut off reads the saved replica", async () => {
      proxy.cut();
      await second.reload();
      await has(second, "green tea");
      await has(second, "after the hand-over");
      await until(async () => (await second.getByTestId("notes").getAttribute("data-from")) === "replica", "the list never came from the replica");
      expect((await status(second)).phase !== "current", "the replica claims to be current while cut off");
    });

    await check("writes made offline show at once and wait", async () => {
      // The whole device is offline: the replica keeps answering reads and taking writes.
      await adaContext.setOffline(true);
      await add(second, "written offline");
      await has(second, "written offline");
      // Bo removes a note Ada is about to edit.
      await note(bo, "green tea").getByTestId("remove").click();
      await gone(bo, "green tea");
      await edit(second, "green tea", "black tea");
      await has(second, "black tea");
      await until(async () => (await status(second)).pending === 2, "two writes should be waiting");
      // Longer than the wait after which an online device with a dead socket reads from the server.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      expect((await second.getByTestId("notes").getAttribute("data-from")) === "replica", "offline reads left the replica");
      expect((await bodies(second)).includes("black tea"), "the offline edit went");
      expect(!(await bodies(bo)).includes("written offline"), "an offline write reached the other person");
    });

    await check("after rejoining, the waiting writes are sent and a refused one is undone", async () => {
      await adaContext.setOffline(false);
      proxy.restore();
      await wake(second);
      await current(second);
      await until(async () => (await status(second)).pending === 0, "the waiting writes never settled", 30_000);
      await has(bo, "written offline");
      // The note was removed while Ada was away: her edit is refused and its row goes.
      await gone(second, "black tea");
      await gone(second, "green tea");
      const [mine, theirs] = [(await bodies(second)).sort(), (await bodies(bo)).sort()];
      expect(JSON.stringify(mine) === JSON.stringify(theirs), `the two people differ: ${mine} / ${theirs}`);
    });

    await check("no page raised an error", async () => expect(problems.length === 0, problems.join("; ")));
  } finally {
    await adaContext.close();
    await boContext.close();
    await proxy.stop();
    await worker.stop();
  }
  return done();
}
