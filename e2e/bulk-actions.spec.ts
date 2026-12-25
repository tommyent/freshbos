import type { Page } from "@playwright/test";
import { apiIn, createBusiness } from "./business-helpers";
import { api, create, createClient, expect, test, today, uniq } from "./helpers";

// Bulk actions FreshBooks has on its lists (#1391).

/** Ticks the rows holding these texts on the page that's open. */
async function tick(page: Page, texts: string[]) {
  for (const text of texts)
    await page.getByRole("row").filter({ hasText: text }).getByRole("checkbox").check();
  await expect(page.getByRole("status").filter({ hasText: "Selected:" })).toHaveText(
    `Selected: ${texts.length}`,
  );
}

const openMenu = (page: Page) => page.getByRole("button", { name: "Bulk Actions" }).click();
const item = (page: Page, name: string) => page.getByRole("menuitem", { name, exact: true });

const read = async (page: Page, resource: string, id: string) =>
  (await api(page, "GET", `/api/resources/${resource}/${id}`)).data;

test("recurring templates: archive, restore and delete the ticked rows", async ({ page }) => {
  const client = await createClient(page);
  const names = [uniq("Hosting"), uniq("Support")];
  const ids: string[] = [];
  for (const description of names) {
    const template = await create(page, "recurringProfiles", {
      clientSourceId: client.sourceId,
      description,
      frequency: "m",
      nextDate: "2099-01-01",
      // The list shows the lines, the client's tab the description.
      lines: [{ name: description, qty: 1, unitCost: 100 }],
    });
    ids.push(template.sourceId);
  }
  const states = async () => {
    const rows = await Promise.all(ids.map((id) => read(page, "recurringProfiles", id)));
    return rows.map((r) => r.visibilityState ?? 0);
  };

  await page.goto("/recurring-templates");
  await tick(page, names);
  await openMenu(page);
  await expect(item(page, "Restore")).toHaveCount(0);
  await item(page, "Archive").click();
  await expect(page.getByText("Archived 2 recurring templates")).toBeVisible();
  expect(await states()).toEqual([2, 2]);

  await page.getByRole("button", { name: "View archived recurring templates" }).click();
  await tick(page, names);
  await openMenu(page);
  await expect(item(page, "Archive")).toHaveCount(0);
  await item(page, "Restore").click();
  await expect(page.getByText("Restored 2 recurring templates")).toBeVisible();
  expect(await states()).toEqual([0, 0]);

  // A client's tab lists archived templates too, and offers the same actions.
  await page.goto(`/clients/${client.sourceId}`);
  await page.getByRole("tab", { name: "Recurring Templates", exact: true }).click();
  await tick(page, [names[0]]);
  await openMenu(page);
  await item(page, "Archive").click();
  await expect(page.getByText("Archived 1 recurring template", { exact: true })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: names[0] })).toContainText("Archived");
  // Both kinds ticked: each action takes the rows it fits.
  await tick(page, names);
  await openMenu(page);
  await expect(item(page, "Archive")).toBeVisible();
  await item(page, "Restore").click();
  await expect(page.getByText("Restored 1 recurring template", { exact: true })).toBeVisible();
  expect(await states()).toEqual([0, 0]);

  await page.goto("/recurring-templates");
  await tick(page, names);
  await openMenu(page);
  await item(page, "Delete").click();
  await expect(page.getByText("Deleted 2 recurring templates")).toBeVisible();
  expect(await states()).toEqual([1, 1]);
});

test("services: change billable for the ticked rows, and new time follows it", async ({ page }) => {
  const client = await createClient(page);
  const names = [uniq("Travel"), uniq("Admin")];
  const ids: string[] = [];
  for (const name of names)
    ids.push((await create(page, "services", { name, billable: true })).sourceId);
  await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    serviceSourceId: ids[0],
    duration: 3600,
    billable: true,
    startedAt: `${today()}T12:00:00`,
  });

  await page.goto("/items");
  await page.getByRole("tab", { name: /^Services/ }).click();
  await tick(page, names);
  await openMenu(page);
  await item(page, "Change Billable").click();
  const dialog = page.getByRole("dialog", { name: "Change Billable" });
  await dialog.getByText("Mark hours tracked against these services").click();
  await dialog.getByRole("button", { name: "Update 2 Services" }).click();
  await expect(page.getByText("Marked 2 service(s) as Non-Billable")).toBeVisible();
  for (const [i, id] of ids.entries()) {
    await expect(page.getByRole("row").filter({ hasText: names[i] })).toContainText("Non-Billable");
    expect((await read(page, "services", id)).billable).toBe(false);
  }

  // Client time is billable until a Non-Billable service is picked.
  await page.goto("/time-tracking");
  await page.getByRole("button", { name: "New Entry" }).first().click();
  await page.locator("#time-entry-client").click();
  await page.getByRole("combobox", { name: "Search clients" }).fill(client.organization);
  await page.getByRole("option", { name: client.organization }).click();
  const billable = page.getByLabel("Billable", { exact: true });
  await expect(billable).toBeChecked();
  await page.locator("#time-entry-service").selectOption(ids[0]);
  await expect(billable).not.toBeChecked();
  await page.locator("#time-entry-service").selectOption("");
  await expect(billable).toBeChecked();

  // A new day on an existing row respects the change without altering the earlier time.
  await page.getByRole("tab", { name: "Week" }).click();
  const cells = page.getByRole("row").filter({ hasText: names[0] }).getByRole("textbox");
  await expect(cells).toHaveCount(7);
  const empty = (await cells.first().inputValue()) ? cells.nth(1) : cells.first();
  await empty.fill("0:30");
  await empty.blur();
  await expect(page.getByText(/^Logged 0:30 on /)).toBeVisible();
  const { data } = await api(
    page,
    "GET",
    `/api/resources/timeEntries?clientSourceId=${client.sourceId}`,
  );
  expect(data).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ duration: 3600, billable: true }),
      expect.objectContaining({ duration: 1800, billable: false }),
    ]),
  );
});

test("services: add the ticked rows to all new projects", async ({ page }) => {
  // Keep the new-project defaults out of the business shared by the other specs.
  const business = await createBusiness(page, uniq("Studio"));
  const names = [uniq("Strategy"), uniq("Support")];
  for (const name of names)
    await apiIn(page, business, "POST", "/api/resources/services", { name });
  await page.goto(`/items?business=${business}`);
  await page.getByRole("tab", { name: /^Services/ }).click();
  const change = async (toast: string) => {
    await tick(page, names);
    await openMenu(page);
    await item(page, "Change Add to Projects").click();
    const dialog = page.getByRole("dialog", { name: "Change Add to Projects" });
    await dialog.getByText("Automatically add these services to all new projects").click();
    await dialog.getByRole("button", { name: "Update 2 Services" }).click();
    await expect(page.getByText(toast)).toBeVisible();
  };
  await change("New projects will start with 2 service(s)");
  for (const name of names)
    await expect(page.getByRole("row").filter({ hasText: name })).toContainText("Always");

  // New Project starts with them ticked, without a reload.
  await page.locator('a[href$="/projects"]:visible').first().click();
  await expect(page.getByRole("heading", { name: "Projects", level: 1 })).toBeVisible();
  await page.getByRole("button", { name: "Create New…" }).click();
  await page.getByText("Hourly Project", { exact: true }).click();
  for (const name of names) await expect(page.getByLabel(name, { exact: true })).toBeChecked();

  // Prime Settings, then turn one service off from its own form.
  await page.goto("/settings/time-tracking");
  const first = page.getByLabel(names[0], { exact: true });
  await expect(first).toBeChecked();
  const openServices = async () => {
    await page.getByRole("link", { name: "Items and Services" }).click();
    await page.getByRole("tab", { name: /^Services/ }).click();
  };
  await openServices();
  await page.getByRole("cell", { name: names[0] }).click();
  const form = page.getByRole("dialog");
  await form.getByText("Automatically add this service to all new projects").click();
  await form.getByRole("button", { name: "Save Service" }).click();
  await expect(page.getByRole("row").filter({ hasText: names[0] })).not.toContainText("Always");
  await expect(page.getByRole("row").filter({ hasText: names[1] })).toContainText("Always");

  // Both screens must see the other's save without a reload.
  await page.goBack();
  await expect(first).not.toBeChecked();
  await first.check();
  await page.getByRole("button", { name: "Save Changes" }).click();
  await expect(page.getByText("Time Tracking saved")).toBeVisible();
  await openServices();
  await expect(page.getByRole("row").filter({ hasText: names[0] })).toContainText("Always");
});

test("time: apply the ticked entries to the client's retainer", async ({ page }) => {
  const client = await createClient(page);
  const notes = [uniq("Before the retainer"), uniq("Not billable"), uniq("Planning")];
  const ids: string[] = [];
  for (const [i, note] of notes.entries()) {
    const entry = await create(page, "timeEntries", {
      clientSourceId: client.sourceId,
      duration: 3600,
      billable: i !== 1,
      isLogged: true,
      note,
      startedAt: `${today()}T12:00:00`,
    });
    ids.push(entry.sourceId);
  }
  const retainerOf = async (id: string) => (await read(page, "timeEntries", id)).retainerId ?? null;

  // No retainer yet: it says why, and nothing changes.
  await page.goto("/time-tracking");
  await page.getByRole("tab", { name: "All" }).click();
  await tick(page, notes);
  await openMenu(page);
  await item(page, "Apply to Retainer").click();
  await expect(page.getByText("The selected time can't go on a retainer.")).toBeVisible();

  const retainer = await create(page, "retainers", {
    clientSourceId: client.sourceId,
    title: uniq("Retainer"),
    amount: 1000,
    hoursBudget: 10,
    startDate: today(-1),
  });
  expect(await retainerOf(ids[0])).toBeNull();
  await page.goto("/retainers");
  const row = page.getByRole("row").filter({ hasText: client.organization });
  await row.click();
  const usage = page.getByRole("dialog");
  await expect(usage).toContainText("0 of 10 hrs used");
  await usage.getByRole("button", { name: "Close" }).first().click();
  await page.locator('a[href$="/time-tracking"]:visible').first().click();
  await page.getByRole("tab", { name: "All" }).click();
  await tick(page, notes);
  await openMenu(page);
  await item(page, "Apply to Retainer").click();
  await expect(page.getByText("Applied 2 time entries to the retainer. Skipped 1")).toBeVisible();
  expect(await retainerOf(ids[0])).toBe(retainer.sourceId);
  expect(await retainerOf(ids[1])).toBeNull();
  expect(await retainerOf(ids[2])).toBe(retainer.sourceId);
  await page.goBack();
  await expect(row).toContainText("2 of 10 hrs used");
  await row.click();
  await expect(usage).toContainText("2 of 10 hrs used");
});

test("credits: print, mark as sent and email the ticked rows, on a client and in Payments", async ({
  page,
  context,
}) => {
  const client = await createClient(page);
  const names = [uniq("Goodwill"), uniq("Discount")];
  const ids: string[] = [];
  for (const description of names) {
    const credit = await create(page, "creditNotes", {
      clientSourceId: client.sourceId,
      description,
      date: today(),
      lines: [{ name: description, qty: 1, unitCost: 25 }],
    });
    ids.push(credit.sourceId);
  }
  const statuses = async () =>
    (await Promise.all(ids.map((id) => read(page, "creditNotes", id)))).map((c) => c.status);

  await page.goto(`/clients/${client.sourceId}`);
  await page.getByRole("tab", { name: "Credits", exact: true }).click();
  await tick(page, [names[0]]);
  await openMenu(page);
  await item(page, "Mark as Sent").click();
  await expect(page.getByText("Marked as sent: 1 credit", { exact: true })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: names[0] })).toContainText("Sent");
  expect(await statuses()).toEqual(["sent", "created"]);

  // Print opens both on one page, a sheet each.
  await tick(page, names);
  await openMenu(page);
  const opened = context.waitForEvent("page");
  await item(page, "Print").click();
  const paper = await opened;
  await expect(paper.locator(".sheet")).toHaveCount(2);
  for (const name of names) await expect(paper.locator("body")).toContainText(name);
  await paper.close();

  await page.goto("/payments");
  await page.getByRole("tab", { name: /^Credit Notes/ }).click();
  await page.getByPlaceholder("Search").last().fill(names[1]);
  await tick(page, [names[1]]);
  await openMenu(page);
  await item(page, "Send by Email").click();
  await expect(page.getByText("Sent 1 credit", { exact: true })).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: names[1] })).toContainText("Sent");
  expect(await statuses()).toEqual(["sent", "sent"]);

  // Delete is on a client's tab too.
  await page.goto(`/clients/${client.sourceId}`);
  await page.getByRole("tab", { name: "Credits", exact: true }).click();
  await tick(page, names);
  await openMenu(page);
  await item(page, "Delete").click();
  await expect(page.getByText("Deleted 2 credit note(s)")).toBeVisible();
  await expect(page.getByRole("row").filter({ hasText: names[0] })).toHaveCount(0);

  // Payments has both: Restore for deleted credits, Delete for the rest.
  await page.goto("/payments");
  await page.getByRole("tab", { name: /^Credit Notes/ }).click();
  await page.getByRole("button", { name: "deleted", exact: true }).click();
  await tick(page, names);
  await openMenu(page);
  await expect(item(page, "Send by Email")).toHaveCount(0);
  await expect(item(page, "Delete")).toHaveCount(0);
  await item(page, "Restore").click();
  await expect(page.getByText("Restored 2 credit note(s)")).toBeVisible();
  await page.goto("/payments");
  await page.getByRole("tab", { name: /^Credit Notes/ }).click();
  await tick(page, names);
  await openMenu(page);
  await item(page, "Delete").click();
  await expect(page.getByText("Deleted 2 credit note(s)")).toBeVisible();
});

test("expenses: View Audit Log shows the ticked expense's changes alone", async ({ page }) => {
  const vendors = [uniq("Paper Shop"), uniq("Print Shop")];
  const ids: string[] = [];
  for (const vendor of vendors) {
    const expense = await create(page, "expenses", {
      vendor,
      amount: 20,
      date: today(),
      notes: `Bought at ${vendor}`,
    });
    ids.push(expense.sourceId);
  }
  for (const [i, id] of ids.entries())
    await api(page, "PUT", `/api/expenses/${id}`, { notes: `Changed ${vendors[i]}` });

  await page.goto("/expenses");
  await tick(page, vendors);
  await openMenu(page);
  // It opens one record's changes, so it's there for one expense.
  await expect(item(page, "Delete")).toBeVisible();
  await expect(item(page, "View Audit Log")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Clear", exact: true }).click();

  await tick(page, [vendors[0]]);
  await openMenu(page);
  await item(page, "View Audit Log").click();
  await expect(page).toHaveURL(new RegExp(`record=expenses(:|%3A)${ids[0]}`));
  await expect(page.getByRole("heading", { name: "Audit Log" }).first()).toBeVisible();
  await expect(page.getByRole("main")).toContainText(`Changed ${vendors[0]}`);
  await expect(page.getByRole("main")).not.toContainText(vendors[1]);
});

test("items and services: change the income account of the ticked rows", async ({ page }) => {
  const business = await createBusiness(page, uniq("Studio"));
  const post = async (resource: string, body: Record<string, unknown>) =>
    (await apiIn(page, business, "POST", `/api/resources/${resource}`, body)).data;
  // Opening the chart of accounts makes the starter accounts.
  await apiIn(page, business, "GET", "/api/resources/journalEntryAccounts");
  const training = await post("journalEntryAccounts", {
    accountName: "Training",
    accountNumber: "4150",
    accountType: "income",
  });
  const client = await post("clients", { organization: uniq("Acme"), email: "jane@example.com" });
  const items = [uniq("Workshop"), uniq("Course")];
  for (const name of items) await post("items", { name, rate: "120.00" });
  const service = uniq("Coaching");
  await post("services", { name: service, rate: "80.00" });

  const change = async (names: string[], button: string) => {
    for (const name of names)
      await expect(page.getByRole("row").filter({ hasText: name })).toContainText("4000 Sales");
    await tick(page, names);
    await openMenu(page);
    await item(page, "Change Income Account").click();
    const dialog = page.getByRole("dialog", { name: "Change Income Account" });
    await dialog.getByLabel("Income Account").click();
    await page.getByRole("option", { name: "4150 Training" }).click();
    await dialog.getByRole("button", { name: button }).click();
    await expect(dialog).toHaveCount(0);
    for (const name of names) {
      const row = page.getByRole("row").filter({ hasText: name });
      await expect(row).toContainText("4150 Training");
    }
  };
  await page.goto(`/items?business=${business}`);
  await change(items, "Update 2 Items");
  // The rate stays as it was.
  await expect(page.getByRole("row").filter({ hasText: items[0] })).toContainText("$120.00");
  await page.getByRole("tab", { name: /^Services/ }).click();
  await change([service], "Update 1 Service");
  await expect(page.getByRole("row").filter({ hasText: service })).toContainText("$80.00");

  // Picked on an invoice, both post to Training; a line typed by hand posts to Sales.
  await page.goto(`/invoices/new?client=${client.sourceId}`);
  const names = page.getByRole("combobox", { name: "Item name" });
  for (const [i, name] of [items[0], service].entries()) {
    if (i > 0) await page.getByRole("button", { name: "Add a Line" }).click();
    await names.nth(i).fill(name.slice(0, -1));
    await page.getByRole("option", { name }).click();
  }
  const saved = page.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/resources/invoices"),
  );
  await page.getByRole("button", { name: "Save", exact: true }).first().click();
  const invoice = (await (await saved).json()).data;
  expect(invoice.lines.map((l: { accountSourceId: string | null }) => l.accountSourceId)).toEqual([
    training.sourceId,
    training.sourceId,
  ]);
});
