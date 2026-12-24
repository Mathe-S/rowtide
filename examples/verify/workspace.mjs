import { current, expect, namedAfterSchema, noteWorkerNames, results, signIn, startWorker, until } from "./harness.mjs";

/**
 * The workspace example in a real browser: an owner and two members, each
 * with their own replica. The checks read what each replica holds (its row
 * counts and its documents' columns), not only what the page shows.
 */

const held = (page) => page.evaluate(async () => (await window.rowtide.inspect())?.tables ?? null);
const version = (page) => page.evaluate(async () => (await window.rowtide.inspect())?.version ?? null);
const replicaDocuments = (page) => page.evaluate(async () => (await window.rowtide.query("replicaDocuments", {}))?.value ?? null);
const titles = (page, testId) => page.getByTestId(testId).allTextContents();
const counts = (page, expected, message) =>
  until(async () => {
    const tables = await held(page);
    return tables && Object.entries(expected).every(([table, count]) => tables[table] === count);
  }, message);

async function plan(page, { title, note, task, assignee, shared }) {
  await page.getByTestId("plan-title").fill(title);
  await page.getByTestId("plan-note").fill(note);
  await page.getByTestId("plan-task").fill(task);
  await page.getByTestId("plan-assignee").selectOption(assignee);
  await page.getByTestId("plan-shared").setChecked(shared);
  await page.getByTestId("plan-submit").click();
}

export async function verifyWorkspace(browser, port) {
  const { check, done } = results("workspace");
  const worker = await startWorker("workspace", port);
  const contexts = await Promise.all([browser.newContext(), browser.newContext(), browser.newContext()]);
  const problems = [];
  try {
    await noteWorkerNames(contexts[0]);
    const [ada, bo, cy] = await Promise.all(contexts.map((context) => context.newPage()));
    for (const [who, page] of [
      ["ada", ada],
      ["bo", bo],
      ["cy", cy],
    ])
      page.on("pageerror", (error) => problems.push(`${who}: ${error.message}`));

    await check("a person with no role gets no replica, then creates the workspace and owns it", async () => {
      await signIn(ada, worker.origin, "ada");
      await ada.getByTestId("no-access").waitFor();
      await ada.getByTestId("create").click();
      await ada.locator('[data-testid="workspace"][data-role="owner"]').waitFor();
      await current(ada);
      await namedAfterSchema(ada, "rowtide-workspace");
    });

    await check("the owner adds two members, who each get a replica", async () => {
      for (const name of ["bo", "cy"]) {
        await ada.getByTestId("member-name").fill(name);
        await ada.getByTestId("add-member").click();
        await ada.locator(`[data-testid="member"][data-user="${name}"]`).waitFor();
      }
      await signIn(bo, worker.origin, "bo");
      await signIn(cy, worker.origin, "cy");
      for (const page of [bo, cy]) {
        await page.locator('[data-testid="workspace"][data-role="member"]').waitFor();
        await current(page);
        await counts(page, { members: 3 }, "a member's replica doesn't hold the three members");
      }
    });

    await check("one transaction reaches the three replicas as three different sets of rows", async () => {
      await plan(ada, { title: "Roadmap", note: "budget is 5k", task: "Draft", assignee: "bo", shared: true });
      await counts(ada, { documents: 1, tasks: 1, assignments: 1 }, "the owner's replica lacks the plan");
      // Bo is assigned: the document, the task and his assignment.
      await counts(bo, { documents: 1, tasks: 1, assignments: 1 }, "the assignee's replica lacks the plan");
      // Cy isn't: the shared document only.
      await counts(cy, { documents: 1, tasks: 0, assignments: 0 }, "the other member's replica is wrong");
      const versions = await Promise.all([ada, bo, cy].map(version));
      expect(new Set(versions).size === 1, `the replicas are at different versions: ${versions}`);
    });

    await check("a private column never reaches a member's replica", async () => {
      const [owners, members, others] = await Promise.all([ada, bo, cy].map(replicaDocuments));
      expect(owners[0].ownerNote === "budget is 5k", `the owner's replica has no note: ${JSON.stringify(owners)}`);
      for (const rows of [members, others])
        expect(rows.length === 1 && rows[0].title === "Roadmap" && rows[0].ownerNote === null, `a member's replica: ${JSON.stringify(rows)}`);
      expect(
        (await ada.getByTestId("owner-note").count()) === 1 && (await bo.getByTestId("owner-note").count()) === 0,
        "the page shows the note to the wrong person",
      );
    });

    await check("a private document stays with the owner, while its task reaches the person it is assigned to", async () => {
      await plan(ada, { title: "Salaries", note: "", task: "Review", assignee: "bo", shared: false });
      await counts(ada, { documents: 2, tasks: 2, assignments: 2 }, "the owner's replica lacks the private plan");
      await counts(bo, { documents: 1, tasks: 2, assignments: 2 }, "the assignee's replica is wrong");
      await counts(cy, { documents: 1, tasks: 0, assignments: 0 }, "the other member's replica changed");
      expect(!(await titles(bo, "document-title")).includes("Salaries"), "a member sees the private document");
    });

    await check("reassigning a task moves it between replicas, though the task row wasn't written", async () => {
      await ada.locator('[data-testid="task"]').filter({ hasText: "Draft" }).getByTestId("assignee").selectOption("cy");
      await counts(cy, { tasks: 1, assignments: 1 }, "the new assignee never got the task");
      await counts(bo, { tasks: 1, assignments: 1 }, "the old assignee kept the task");
      expect((await titles(cy, "task-title")).join() === "Draft" && (await titles(bo, "task-title")).join() === "Review", "the pages show the wrong tasks");
    });

    await check("a member's instant write reaches the owner", async () => {
      const done = (page) => page.locator('[data-testid="task"]').filter({ hasText: "Draft" }).getByTestId("done");
      await done(cy).click();
      await until(() => done(cy).isChecked(), "the member's own page never showed the task done");
      await until(() => ada.locator('[data-testid="task"]').filter({ hasText: "Draft" }).getByTestId("done").isChecked(), "the owner never saw the task done");
    });

    await check("a member's replica refuses what only the owner may do", async () => {
      await bo.getByTestId("rename").first().click();
      await until(async () => (await bo.getByTestId("problem").textContent())?.includes("Only the owner"), "no refusal was shown");
      expect((await titles(ada, "document-title")).includes("Roadmap"), "the document was renamed");
    });

    await check("a document made private leaves the members' replicas", async () => {
      await ada.locator('[data-testid="document"]').filter({ hasText: "Roadmap" }).getByTestId("toggle-shared").click();
      await counts(bo, { documents: 0 }, "a member kept the document");
      await counts(cy, { documents: 0 }, "a member kept the document");
      await counts(ada, { documents: 2 }, "the owner lost a document");
    });

    await check("a removed member loses access and their replica", async () => {
      await ada.locator('[data-testid="member"][data-user="cy"]').getByTestId("remove-member").click();
      await cy.getByTestId("no-access").waitFor();
      await until(async () => {
        const tables = await held(cy);
        return !tables || Object.values(tables).every((count) => count === 0);
      }, "the removed member's replica still holds rows");
      const answer = await cy.evaluate(async () => {
        const token = localStorage.getItem("rowtide-workspace:token");
        const response = await fetch("/api/workspace/team/call", {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
          body: JSON.stringify({ method: "members", args: {} }),
        });
        return response.status;
      });
      expect(answer === 403, `the server answered a removed member with ${answer}`);
      await counts(ada, { members: 2, assignments: 1 }, "the owner's replica kept the removed member");
    });

    await check("no page raised an error", async () => expect(problems.length === 0, problems.join("; ")));
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
    await worker.stop();
  }
  return done();
}
