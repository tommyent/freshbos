import type { Page } from "@playwright/test";
import { api, create, createClient, expect, test, today, uniq } from "./helpers";

// A client's tabs offer the same actions for ticked rows as each record's own list (#1390), and
// open newest first (#1388).

/** Opens the client's tab and ticks the rows holding these texts. */
async function tick(page: Page, clientId: string, tab: string, texts: string[]) {
  await page.goto(`/clients/${clientId}`);
  await page.getByRole("tab", { name: tab, exact: true }).click();
  for (const text of texts)
    await page.getByRole("row").filter({ hasText: text }).getByRole("checkbox").check();
  await expect(page.getByRole("status").filter({ hasText: "Selected:" })).toHaveText(
    `Selected: ${texts.length}`,
  );
}

/** Picks an action from the Bulk Actions menu. */
async function act(page: Page, name: string) {
  await page.getByRole("button", { name: "Bulk Actions" }).click();
  await page.getByRole("menuitem", { name, exact: true }).click();
}

const read = async (page: Page, resource: string, id: string) =>
  (await api(page, "GET", `/api/resources/${resource}/${id}`)).data;

test("a client's invoices: mark as sent, mark as paid, archive and restore", async ({ page }) => {
  const client = await createClient(page);
  const lines = [{ name: "Design", qty: 1, unitCost: 100 }];
  const make = () =>
    create(page, "invoices", { clientSourceId: client.sourceId, status: "draft", lines });
  const [a, b] = [await make(), await make()];
  const both = [a.invoiceNumber, b.invoiceNumber];

  await tick(page, client.sourceId, "Invoices", both);
  await act(page, "Mark as Sent");
  await expect(page.getByText(/Marked 2 .*sent/i)).toBeVisible();
  expect((await read(page, "invoices", a.sourceId)).status).toBe("sent");

  await tick(page, client.sourceId, "Invoices", both);
  await act(page, "Mark as Paid");
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /^Record 2/ })
    .click();
  await expect(page.getByText("Recorded payments for 2 invoice(s)")).toBeVisible();
  expect(Number((await read(page, "invoices", b.sourceId)).outstanding)).toBe(0);

  // The tab lists archived invoices too: each selection offers what fits it.
  await tick(page, client.sourceId, "Invoices", [a.invoiceNumber]);
  await act(page, "Archive");
  const row = page.getByRole("row").filter({ hasText: a.invoiceNumber });
  await expect(row).toContainText("Archived");
  await row.getByRole("checkbox").check();
  await page.getByRole("button", { name: "Bulk Actions" }).click();
  await expect(page.getByRole("menuitem", { name: "Restore", exact: true })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "Archive", exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("row").filter({ hasText: b.invoiceNumber }).getByRole("checkbox").check();
  await act(page, "Restore");
  await expect(row).not.toContainText("Archived");
});

test("a client's expenses: change merchant and generate an invoice", async ({ page }) => {
  const client = await createClient(page);
  const [first, second, renamed] = [uniq("Paper"), uniq("Ink"), uniq("Office Supply")];
  for (const [vendor, amount] of [
    [first, "18.40"],
    [second, "42.00"],
  ])
    await create(page, "expenses", {
      vendor,
      amount,
      date: today(),
      currencyCode: "USD",
      clientSourceId: client.sourceId,
      billable: true,
    });

  await tick(page, client.sourceId, "Expenses", [first, second]);
  await act(page, "Change Merchant");
  await page.getByRole("dialog").getByRole("textbox").first().fill(renamed);
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /Apply|Save|Change/ })
    .last()
    .click();
  await expect(page.getByRole("row").filter({ hasText: renamed })).toHaveCount(2);

  await page.locator("thead").getByRole("checkbox").check();
  await act(page, "Generate Invoice");
  await expect(page).toHaveURL(/\/invoices\/\d+/);
  await expect(page.getByRole("main")).toContainText("$60.40");
});

test("a client's time: mark as billed and generate an invoice", async ({ page }) => {
  const client = await createClient(page);
  const [call, review] = [uniq("Client call"), uniq("Design review")];
  for (const note of [call, review])
    await create(page, "timeEntries", {
      clientSourceId: client.sourceId,
      isLogged: true,
      note,
      duration: 1800,
      billable: true,
      startedAt: `${today()}T12:00:00`,
    });

  await tick(page, client.sourceId, "Time Tracking", [call]);
  await act(page, "Mark as Billed");
  await expect(page.getByText("Marked 1 time entry as Billed")).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: call })).not.toContainText("Unbilled");

  await tick(page, client.sourceId, "Time Tracking", [review]);
  await act(page, "Generate Invoice");
  await expect(page.getByRole("dialog")).toContainText("Invoice");
});

test("a time invoice preview reflects changes to the same selection", async ({ page }) => {
  const client = await createClient(page);
  const clientSourceId = client.sourceId;
  const project = await create(page, "projects", {
    title: uniq("Design"),
    clientSourceId,
    projectType: "hourly_rate",
    billingMethod: "project_rate",
    rateAmount: 90,
  });
  const note = uniq("Planning");
  await create(page, "timeEntries", {
    clientSourceId,
    projectSourceId: project.sourceId,
    isLogged: true,
    note,
    duration: 1800,
    billable: true,
    startedAt: `${today()}T12:00:00`,
  });

  await tick(page, clientSourceId, "Time Tracking", [note]);
  await act(page, "Generate Invoice");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("$45.00");
  await dialog.getByRole("button", { name: "Cancel" }).click();

  const row = page.getByRole("row").filter({ hasText: note });
  await row.getByRole("checkbox").check();
  await act(page, "Mark as Billed");
  await expect(row).not.toContainText("Unbilled");
  await expect(row.getByRole("checkbox")).not.toBeChecked();
  await row.getByRole("checkbox").check();
  await act(page, "Generate Invoice");
  await expect(dialog).toContainText("already billed");
  await expect(dialog.getByRole("button", { name: "Create Draft Invoice" })).toBeDisabled();
});

test("a client's estimates, projects and recurring templates", async ({ page }) => {
  const client = await createClient(page);
  const clientSourceId = client.sourceId;
  const lines = [{ name: "Design", qty: 1, unitCost: 100 }];
  const estimate = await create(page, "estimates", { clientSourceId, status: "draft", lines });
  const project = await create(page, "projects", { title: uniq("Website"), clientSourceId });
  const [one, two] = [uniq("Hosting"), uniq("Support")];
  const templates = [];
  for (const description of [one, two])
    templates.push(
      await create(page, "recurringProfiles", {
        clientSourceId,
        description,
        frequency: "m",
        nextDate: "2099-01-01",
        lines,
      }),
    );
  await tick(page, clientSourceId, "Estimates", [estimate.estimateNumber]);
  await act(page, "Mark as Accepted");
  await expect(page.getByText("Marked 1 estimate(s) as accepted")).toBeVisible();

  await tick(page, clientSourceId, "Projects", [project.title]);
  await act(page, "Archive");
  await expect(page.getByText(`Archived "${project.title}"`)).toBeVisible();

  // Two templates, one question.
  const questions: string[] = [];
  page.on("dialog", (d) => questions.push(d.message()));
  await tick(page, clientSourceId, "Recurring Templates", [one, two]);
  await act(page, "Delete");
  await expect(page.getByText("Deleted 2 recurring templates")).toBeVisible();
  expect(questions).toHaveLength(1);
  expect((await read(page, "recurringProfiles", templates[0].sourceId)).visibilityState).toBe(1);
});

test("a client's tabs open newest first", async ({ page }) => {
  const client = await createClient(page);
  const clientSourceId = client.sourceId;
  const lines = [{ name: "Design", qty: 1, unitCost: 100 }];
  // Made in neither order, so the order can't come from when they were added.
  const days = [today(-2), today(-9), today(-5)];
  const shown = [days[0], days[2], days[1]].map((iso) => {
    const [y, m, d] = iso.split("-");
    return `${m}/${d}/${y}`;
  });
  for (const day of days) {
    await create(page, "estimates", { clientSourceId, createDate: day, lines });
    await create(page, "expenses", {
      clientSourceId,
      vendor: "Corner Shop",
      amount: "10.00",
      date: day,
      currencyCode: "USD",
    });
    await create(page, "timeEntries", {
      clientSourceId,
      isLogged: true,
      note: "Client call",
      duration: 1800,
      startedAt: `${day}T12:00:00`,
    });
  }
  const older = await create(page, "projects", { title: uniq("Older"), clientSourceId });
  // Created times are kept to the second.
  await page.waitForTimeout(1100);
  const newer = await create(page, "projects", { title: uniq("Newer"), clientSourceId });
  // Editing a project doesn't make it a new one.
  await api(page, "PUT", `/api/resources/projects/${older.sourceId}`, { description: "Edited" });

  await page.goto(`/clients/${clientSourceId}`);
  const rows = page.locator("tbody tr");
  for (const tab of ["Estimates", "Expenses", "Time Tracking"]) {
    await page.getByRole("tab", { name: tab, exact: true }).click();
    await expect(rows).toHaveCount(3);
    for (const [i, day] of shown.entries()) await expect(rows.nth(i), tab).toContainText(day);
    const date = page.getByRole("columnheader", { name: /Date/ });
    await expect(date).toHaveAttribute("aria-sort", "descending");
  }
  await page.getByRole("tab", { name: "Projects", exact: true }).click();
  await expect(page.getByRole("columnheader", { name: /Created/ })).toHaveAttribute(
    "aria-sort",
    "descending",
  );
  await expect(rows.nth(0)).toContainText(newer.title);
  await expect(rows.nth(1)).toContainText(older.title);
});
