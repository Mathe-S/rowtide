import { current, expect, results, startWorker, status, until } from "./harness.mjs";

/**
 * The public demo in a real browser: a board of one's own, a second person
 * with its link, cards moved by mouse, finger and keys, the "go offline"
 * button with two tabs, a title the server refuses, and the limits that
 * keep it affordable.
 */

const titles = (page) => page.locator("[data-card]").evaluateAll((cards) => cards.map((card) => card.dataset.card));
const has = (page, title) => until(async () => (await titles(page)).includes(title), `"${title}" never showed`);
const gone = (page, title) => until(async () => !(await titles(page)).includes(title), `"${title}" never went`);
const column = (page, name) => page.locator("section").filter({ has: page.getByRole("heading", { name: new RegExp(`^${name}`) }) });
const inColumn = (page, name, title) => until(async () => (await column(page, name).locator(`[data-card="${title}"]`).count()) === 1, `"${title}" never reached ${name}`);
const press = (page, name) => page.getByRole("button", { name, exact: true }).click();
const card = (page, title) => page.locator(`[data-card="${title}"]`);

const order = (page, name) => column(page, name).locator("[data-card]").evaluateAll((cards) => cards.map((card) => card.dataset.card));
const ordered = async (page, name, wanted) => {
  let last;
  await until(async () => (last = await order(page, name)).join() === wanted.join(), `${name} never read ${wanted.join(", ")}`).catch((error) => {
    throw new Error(`${error.message}: it reads ${last?.join(", ")}`);
  });
};
const middle = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return [x + width / 2, y + height / 2];
};

async function add(page, title, to = "To do") {
  await page.getByRole("button", { name: `New card in ${to}` }).click();
  await page.getByRole("textbox", { name: `New card in ${to}` }).fill(title);
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
}

/** Through the status menu, as S opens it. */
async function moveTo(page, title, to) {
  await card(page, title).focus();
  await page.keyboard.press("s");
  await page.getByRole("combobox", { name: "Change status" }).fill(to);
  await page.keyboard.press("Enter");
}

export async function verifyDemo(browser, port) {
  const { check, done } = results("demo");
  const worker = await startWorker("demo", port, { TOKEN_SECRET: "a-secret-for-the-checks", BOARDS_PER_DAY: 3 });
  const [ada, bo] = [await browser.newContext(), await browser.newContext()];
  const problems = [];
  const open = async (context, url, who) => {
    const page = await context.newPage();
    page.on("pageerror", (error) => problems.push(`${who}: ${error.message}`));
    page.on("console", (message) => message.type() === "error" && /Content Security Policy/i.test(message.text()) && problems.push(`${who}: ${message.text()}`));
    await page.goto(url);
    return page;
  };
  try {
    let one;
    let two;
    let link;
    await check("a visitor starts a board with a few cards on it", async () => {
      one = await open(ada, worker.origin, "ada");
      await press(one, "Start a board");
      await has(one, "Go offline, then move a card");
      await current(one);
      link = one.url();
      expect(/\/b\/[0-9a-f]+-[0-9a-f]{16}-[0-9a-f]{16}$/.test(link), `the board's address is ${link}`);
    });

    await check("someone else with the link sees it, under a name of their own", async () => {
      two = await open(bo, link, "bo");
      await add(one, "Paint the fence");
      await has(two, "Paint the fence");
      await moveTo(two, "Paint the fence", "Doing");
      await inColumn(one, "Doing", "Paint the fence");
      expect((await one.getByTestId("me").textContent()) !== (await two.getByTestId("me").textContent()), "both have the same name");
    });

    await check("a card dragged with the mouse lands between two others, for everyone", async () => {
      await ordered(one, "Doing", ["Open this board in a second tab", "Paint the fence"]);
      const [fromX, fromY] = await middle(card(one, "Drag this card to Doing").locator(".title"));
      const [toX, toY] = await middle(card(one, "Paint the fence"));
      await one.mouse.move(fromX, fromY);
      await one.mouse.down();
      await one.mouse.move(fromX + 20, fromY + 10, { steps: 4 });
      await one.mouse.move(toX, toY - 28, { steps: 12 });
      await one.mouse.up();
      const wanted = ["Open this board in a second tab", "Drag this card to Doing", "Paint the fence"];
      await ordered(one, "Doing", wanted);
      await ordered(two, "Doing", wanted);
      // Escape leaves a card where it was.
      await one.mouse.move(toX, toY);
      await one.mouse.down();
      await one.mouse.move(fromX, fromY, { steps: 8 });
      await one.locator("[data-dragged]").waitFor();
      await one.keyboard.press("Escape");
      await one.mouse.up();
      await ordered(one, "Doing", wanted);
    });

    await check("a finger carries a card once it has rested on it, and scrolls when it hasn't", async () => {
      const swipe = (restMs) =>
        two.evaluate(async (restMs) => {
          const card = document.querySelector('[data-card="Drag this card to Doing"]');
          const list = document.querySelector('[data-column="done"] [data-list]').getBoundingClientRect();
          const from = card.getBoundingClientRect();
          const send = (type, target, clientX, clientY) => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", isPrimary: true, button: type === "pointermove" ? -1 : 0, clientX, clientY }));
          send("pointerdown", card, from.x + 30, from.y + 15);
          await new Promise((resolve) => setTimeout(resolve, restMs));
          send("pointermove", window, list.x + 40, list.bottom + 200);
          await new Promise((resolve) => setTimeout(resolve, 60));
          send("pointerup", window, list.x + 40, list.bottom + 200);
        }, restMs);
      await swipe(0);
      expect((await order(two, "Done")).join() === "Start a board", "a swipe moved it");
      await swipe(400);
      await ordered(two, "Done", ["Start a board", "Drag this card to Doing"]);
      await ordered(one, "Done", ["Start a board", "Drag this card to Doing"]);
    });

    await check("the keys walk, move, rename, rank, remove and undo", async () => {
      await card(one, "Drag this card to Doing").focus();
      await one.keyboard.press("Shift+ArrowUp");
      await ordered(two, "Done", ["Drag this card to Doing", "Start a board"]);
      await one.keyboard.press("ArrowDown");
      await one.keyboard.press("Enter");
      await one.keyboard.type("Start a second board");
      await one.keyboard.press("Enter");
      await has(two, "Start a second board");
      await until(() => one.evaluate(() => document.activeElement?.dataset.card === "Start a second board"), "the renamed card lost the focus");
      await one.keyboard.press("p");
      await one.keyboard.type("urgent");
      await one.keyboard.press("Enter");
      await card(two, "Start a second board").getByRole("button", { name: "Priority: Urgent" }).waitFor();
      await one.keyboard.press("Backspace");
      await gone(two, "Start a second board");
      await one.keyboard.press("ControlOrMeta+z");
      await card(two, "Start a second board").getByRole("button", { name: "Priority: Urgent" }).waitFor();
      await ordered(two, "Done", ["Drag this card to Doing", "Start a second board"]);
    });

    await check("the menu finds a card and a command", async () => {
      await one.keyboard.press("ControlOrMeta+k");
      await one.keyboard.type("paint fence");
      await one.keyboard.press("Enter");
      await until(() => one.evaluate(() => document.activeElement?.dataset.card === "Paint the fence"), "the card has no focus");
      await one.keyboard.press("ControlOrMeta+k");
      await one.keyboard.type("shortcuts");
      await one.keyboard.press("Enter");
      await one.getByRole("dialog", { name: "Keyboard shortcuts" }).waitFor();
      await one.keyboard.press("Escape");
    });

    await check("a title with an address in it shows at once, and the server's refusal undoes it", async () => {
      await add(one, "See www.example.com");
      await until(async () => (await one.getByRole("alert").first().textContent()).includes("it was undone: The demo takes no links"), "no refusal was shown");
      await gone(one, "See www.example.com");
      expect(!(await titles(two)).includes("See www.example.com"), "the other person was shown it");
    });

    await check("offline, two tabs of one person keep working together, and no one else hears of it", async () => {
      const second = await open(ada, link, "ada");
      await has(second, "Paint the fence");
      await press(one, "Go offline");
      await second.getByRole("button", { name: "Go online" }).waitFor();
      await add(second, "Written offline");
      await has(one, "Written offline");
      await moveTo(one, "Paint the fence", "Done");
      await inColumn(second, "Done", "Paint the fence");
      // Longer than a replica may hear nothing while its device is online.
      await new Promise((resolve) => setTimeout(resolve, 6_000));
      const now = await status(one);
      expect(now.waiting === 2 && ["retrying", "connecting"].includes(now.phase), `the status is ${JSON.stringify(now)}`);
      expect(!(await titles(two)).includes("Written offline"), "the other person got it");
    });

    await check("back online, what waited reaches everyone", async () => {
      await press(one, "Go online");
      await has(two, "Written offline");
      await inColumn(two, "Done", "Paint the fence");
      await until(async () => (await status(one)).waiting === 0, "the writes never settled");
    });

    await check("the inspector says what sync does, by the keys alone, and no contents until asked", async () => {
      const panel = one.locator("rowtide-inspector");
      await card(one, "Written offline").focus();
      await one.keyboard.press("i");
      await panel.getByRole("tab", { name: "Replica", selected: true }).waitFor();
      await panel.getByText("in a file on this device").waitFor();
      await one.keyboard.press("ArrowRight");
      await panel.getByRole("cell", { name: "the replica" }).waitFor();
      await one.keyboard.press("End");
      await panel.getByRole("cell", { name: "cards" }).waitFor();
      expect(!(await panel.locator("section").textContent()).includes("Written offline"), "it shows a card's title");
      await panel.getByLabel("Show contents").check();
      await panel.getByRole("button", { name: "cards" }).click();
      await panel.getByRole("cell", { name: "Written offline" }).waitFor();
      await one.keyboard.press("Escape");
      await panel.waitFor({ state: "detached" });
      await until(() => one.evaluate(() => document.activeElement?.dataset.card === "Written offline"), "the card didn't get the focus back");
    });

    await check("a board the demo didn't make isn't there", async () => {
      const forged = link.replace(/.$/, (digit) => (digit === "0" ? "1" : "0"));
      const page = await open(bo, forged, "bo");
      await page.getByText("This board has ended").waitFor();
      await page.close();
    });

    await check("there are only so many boards a day", async () => {
      const ask = async () => (await fetch(`${worker.origin}/api/boards`, { method: "POST" })).status;
      expect([await ask(), await ask(), await ask()].join() === "200,200,429", "a fourth board was made");
    });

    await check("no page raised an error or broke the content policy", async () => expect(problems.length === 0, problems.join("; ")));
    if (process.env.ROWTIDE_SHOTS) {
      await one.screenshot({ path: `${process.env.ROWTIDE_SHOTS}/demo-wide.png` });
      await one.setViewportSize({ width: 375, height: 812 });
      await one.screenshot({ path: `${process.env.ROWTIDE_SHOTS}/demo-narrow.png` });
      const welcome = await open(bo, worker.origin, "bo");
      await welcome.screenshot({ path: `${process.env.ROWTIDE_SHOTS}/demo-welcome.png` });
    }
  } finally {
    await ada.close();
    await bo.close();
    await worker.stop();
  }
  return done();
}
