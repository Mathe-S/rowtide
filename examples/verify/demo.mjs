import { current, expect, results, startWorker, status, until } from "./harness.mjs";

/**
 * The public demo in a real browser: a board of one's own, a second person
 * with its link, the "go offline" button with two tabs, a title the server
 * refuses, and the limits that keep it affordable.
 */

const titles = (page) => page.locator("[data-card]").evaluateAll((cards) => cards.map((card) => card.dataset.card));
const has = (page, title) => until(async () => (await titles(page)).includes(title), `"${title}" never showed`);
const gone = (page, title) => until(async () => !(await titles(page)).includes(title), `"${title}" never went`);
const column = (page, name) => page.locator("section").filter({ has: page.getByRole("heading", { name: new RegExp(`^${name}`) }) });
const inColumn = (page, name, title) => until(async () => (await column(page, name).locator(`[data-card="${title}"]`).count()) === 1, `"${title}" never reached ${name}`);
const press = (page, name) => page.getByRole("button", { name, exact: true }).click();
const card = (page, title) => page.locator(`[data-card="${title}"]`);

async function add(page, title, to = "To do") {
  await page.getByLabel(`New card in ${to}`).fill(title);
  await column(page, to).getByRole("button", { name: "Add" }).click();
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
      await card(two, "Paint the fence").getByRole("button", { name: "Move to Doing" }).click();
      await inColumn(one, "Doing", "Paint the fence");
      expect((await one.getByTestId("me").textContent()) !== (await two.getByTestId("me").textContent()), "both have the same name");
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
      await card(one, "Paint the fence").getByRole("button", { name: "Move to Done" }).click();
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
      await one.screenshot({ path: `${process.env.ROWTIDE_SHOTS}/demo-narrow.png`, fullPage: true });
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
