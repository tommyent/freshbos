/**
 * Server-paged lists (QA round 6): "Select all N matching" never outlives the list it was chosen
 * on, unticking a row after it keeps the rest, and the list's search, sort, paging, filters and
 * view live in the URL so Back and a link bring them back.
 */
import { api, create, createClient, createInvoice, expect, test, uniq } from "./helpers";
import { apiIn, newLogin } from "./business-helpers";

async function books(page: import("@playwright/test").Page, count: number, drafts: number) {
  const client = await createClient(page);
  const tag = uniq("R6 list");
  for (let i = 0; i < count; i += 1)
    await createInvoice(page, client.sourceId, 100 + i, {
      description: `${tag} ${String(i + 1).padStart(2, "0")}`,
      status: i < drafts ? "draft" : "sent",
    });
  return { client, tag };
}

const searchBox = (page: import("@playwright/test").Page) => page.locator(".ui-search-pill input");

const bulkCount = (page: import("@playwright/test").Page) =>
  page.locator(".ui-bulk-bar .ui-bulk-count");

test("changing a filter clears Select all, and unticking one row keeps the others", async ({
  page,
}) => {
  const { client } = await books(page, 20, 4);
  await page.goto(`/invoices?client=${client.sourceId}&per=15`);
  await expect(page.locator(".pagination")).toContainText("of 20");

  await page.getByRole("checkbox", { name: "Select all rows on page" }).check();
  // Select all matching sits before the menu and can push it past the right edge.
  await page.setViewportSize({ width: 450, height: 800 });
  await page.getByRole("button", { name: "Bulk Actions" }).click();
  const menu = page.getByRole("menu", { name: "Bulk Actions" });
  await expect(menu).toBeVisible();
  expect(await menu.evaluate((el) => el.getBoundingClientRect().right)).toBeLessThanOrEqual(450);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Select all 20 matching" }).click();
  await expect(bulkCount(page)).toContainText("Selected: 20");

  // Untick one row: all except that one stay selected, on every page.
  await page.getByRole("checkbox", { name: "Select row 1", exact: true }).uncheck();
  await expect(bulkCount(page)).toContainText("Selected: 19");
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByRole("checkbox", { name: "Select row 1", exact: true })).toBeChecked();
  await expect(bulkCount(page)).toContainText("Selected: 19");

  // A filter change is a new list: nothing stays selected.
  await page.getByTitle("Advanced Search").click();
  await page.locator(".adv-panel select").first().selectOption("Draft");
  await expect(page).toHaveURL(/status=draft/);
  await expect(page.locator(".pagination")).toContainText("1–4 of 4");
  await expect(page.locator(".ui-bulk-bar")).toHaveCount(0);
  for (const box of await page.getByRole("checkbox", { name: /Select row/ }).all())
    await expect(box).not.toBeChecked();
});

test("search, sort, page, page size, currency filter and view survive Back and a link", async ({
  page,
}) => {
  const { client, tag } = await books(page, 20, 0);
  const url = `/invoices?client=${client.sourceId}&q=${encodeURIComponent(tag)}&sort=amount&dir=asc&page=2&per=15&cur=USD`;
  await page.goto(url);
  await expect(searchBox(page)).toHaveValue(tag);
  await expect(page.getByLabel("Items per page")).toHaveValue("15");
  await expect(page.getByLabel("Page range")).toHaveValue("2");
  // Amount ascending: page 2 starts at the 16th cheapest (115.00).
  const firstRow = page.getByRole("table").locator("tbody tr").first();
  await expect(firstRow).toContainText(`${tag} 16`);

  await firstRow.getByText(`${tag} 16`).click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  await page.goBack();
  await expect(page).toHaveURL(/page=2/);
  await expect(page).toHaveURL(/per=15/);
  await expect(page).toHaveURL(/sort=amount/);
  await expect(page).toHaveURL(/cur=USD/);
  await expect(searchBox(page)).toHaveValue(tag);
  await expect(page.getByLabel("Page range")).toHaveValue("2");
  await expect(page.getByRole("table").locator("tbody tr").first()).toContainText(`${tag} 16`);

  // The deleted view is in the URL too.
  await page.goto(`/invoices?view=deleted&client=${client.sourceId}`);
  await expect(page.getByRole("heading", { name: "Deleted Invoices" })).toBeVisible();
});

test("Select all in the deleted view selects deleted invoices, and Restore restores them", async ({
  page,
}) => {
  const { client } = await books(page, 17, 0);
  const listed = await api<{ data: { rows: Array<{ sourceId: string }> } }>(
    page,
    "GET",
    `/api/invoices/list?client=${client.sourceId}&all=1`,
  );
  // 16 deleted, 1 still active.
  for (const row of listed.data.rows.slice(0, 16))
    await api(page, "DELETE", `/api/resources/invoices/${row.sourceId}`);

  await page.goto(`/invoices?client=${client.sourceId}&view=deleted&per=15`);
  await expect(page.locator(".pagination")).toContainText("of 16");
  await page.getByRole("checkbox", { name: "Select all rows on page" }).check();
  await page.getByRole("button", { name: "Select all 16 matching" }).click();
  await expect(bulkCount(page)).toContainText("Selected: 16");
  await page.getByRole("button", { name: "Bulk Actions" }).click();
  await page.getByRole("menuitem", { name: "Restore" }).click();
  await expect(page.getByText("Restored 16 invoices")).toBeVisible();
  const deleted = await api<{ data: { total: number } }>(
    page,
    "GET",
    `/api/invoices/list?client=${client.sourceId}&view=deleted&limit=1`,
  );
  expect(deleted.data.total).toBe(0);
});

test("Expenses keep their Advanced Search and search through Back", async ({ page }) => {
  await page.goto("/expenses?billable=billable&q=Acme&per=50");
  await expect(searchBox(page)).toHaveValue("Acme");
  await page.goto("/invoices");
  await page.goBack();
  await expect(page).toHaveURL(/billable=billable/);
  await expect(page).toHaveURL(/q=Acme/);
  await expect(searchBox(page)).toHaveValue("Acme");
  await page.getByTitle("Advanced Search").click();
  const billable = page.locator(".adv-panel select").filter({ hasText: "Non-Billable" });
  await expect(billable).toHaveValue("billable");
});

test("the selection bar never offers Edit or Duplicate: each row has its own", async ({ page }) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 100);
  await create(page, "expenses", { amount: "10.00", date: "2026-03-02", vendor: uniq("Vendor") });
  await create(page, "billVendors", { name: uniq("Vendor") });
  const bar = page.locator(".ui-bulk-bar");
  for (const path of ["/invoices", "/expenses", "/vendors", "/clients", "/team-members"]) {
    await page.goto(path);
    const box = page.getByRole("checkbox", { name: "Select row 1", exact: true });
    await box.check();
    // One Bulk Actions menu on every list (#1390), and Clear.
    await expect(bar.getByRole("button"), path).toHaveText(["Bulk Actions", "Clear"]);
    await bar.getByRole("button", { name: "Bulk Actions" }).click();
    await expect(page.getByRole("menu"), path).toBeVisible();
    await expect(bar.getByText(/^(Edit|Duplicate)$/), path).toHaveCount(0);
    await expect(page.getByRole("menuitem", { name: /^(Edit|Duplicate)$/ }), path).toHaveCount(0);
    const row = page.locator("tbody tr").filter({ has: box });
    await expect(row.getByTitle("Edit", { exact: true }), path).toHaveCount(1);
    if (path === "/invoices" || path === "/expenses")
      await expect(row.getByTitle("Duplicate", { exact: true }), path).toHaveCount(1);
  }
  await page.locator("tbody tr").first().click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("Team Members has one way to view roles even with the introduction open", async ({ page }) => {
  await page.goto("/team-members");
  await expect(page.getByRole("region", { name: "Teams Make Collaboration Easier" })).toBeVisible();
  const roles = page.getByRole("button", { name: /^View Roles/ });
  await expect(roles).toHaveCount(1);
  await roles.click();
  await expect(page.getByRole("dialog")).toContainText("Access Matrix");
});

test("a manager can open rows without checkboxes for unavailable actions", async ({
  page,
  browser,
}) => {
  const manager = await newLogin(page, browser, { role: "manager" });
  const p = manager.page;
  const id = manager.home.id;
  const { data: client } = await apiIn(p, id, "POST", "/api/resources/clients", {
    organization: uniq("Studio"),
  });
  await apiIn(p, id, "POST", "/api/resources/recurringProfiles", {
    clientSourceId: client.sourceId,
    frequency: "m",
    nextDate: "2099-01-01",
    lines: [{ name: "Hosting", qty: 1, unitCost: 100 }],
  });
  await apiIn(p, id, "POST", "/api/expenses/mileage", {
    date: "2026-03-02",
    distance: 8,
    rateId: "US",
  });
  for (const path of ["/team-members", "/recurring-templates", "/mileage"]) {
    await p.goto(path);
    const row = p.locator("tbody tr").first();
    await expect(row).toBeVisible();
    // A manager can archive templates, but can't delete them.
    await expect(row.getByRole("checkbox")).toHaveCount(path === "/recurring-templates" ? 1 : 0);
    await expect(row.getByTitle("Delete", { exact: true })).toHaveCount(0);
    await row.getByRole("button", { name: /^Open/ }).press("Enter");
    if (path === "/recurring-templates")
      await expect(p.getByRole("button", { name: "Save Recurring Template" })).toBeVisible();
    else await expect(p.getByRole("dialog")).toBeVisible();
  }

  await p.goto("/recurring-templates");
  await p.locator("tbody tr").first().getByRole("checkbox").check();
  await p.getByRole("button", { name: "Bulk Actions" }).click();
  await expect(p.getByRole("menuitem")).toHaveText(["Archive"]);
  await p.getByRole("menuitem", { name: "Archive" }).click();
  await expect(p.getByText("Archived 1 recurring template")).toBeVisible();
  await manager.context.close();
});

test("Invoices, Estimates, Expenses and Sent Emails open sorted by date, newest first (#1382)", async ({
  page,
}) => {
  const main = page.getByRole("main");
  const sortedBy = (name: string | RegExp) =>
    expect(main.getByRole("columnheader", { name })).toHaveAttribute("aria-sort", "descending");
  const opensByDate = async (path: string, api: string, header: string | RegExp, sort: string) => {
    const list = page.waitForRequest((r) => r.url().includes(api) && r.url().includes("sort="));
    await page.goto(path);
    const url = new URL((await list).url());
    await sortedBy(header);
    expect(url.searchParams.get("sort")).toBe(sort);
    expect(url.searchParams.get("dir")).toBe("desc");
  };

  await opensByDate("/invoices", "/api/invoices/list", "Issued Date / Due Date", "dates");
  await opensByDate("/estimates", "/api/estimates/list", /^Issued Date/, "date");
  await opensByDate("/expenses", "/api/expenses/page", /^Date \/ Source/, "date");

  await page.goto("/clients");
  const emails = page.waitForRequest(
    (r) =>
      r.url().includes("/api/clients/list") &&
      r.url().includes("tab=emails") &&
      r.url().includes("sort="),
  );
  await page.getByRole("tab", { name: /^Sent Emails/ }).click();
  const emailsUrl = new URL((await emails).url());
  await sortedBy("Sent Date");
  expect(emailsUrl.searchParams.get("sort")).toBe("date");
  expect(emailsUrl.searchParams.get("dir")).toBe("desc");

  // A client's Invoices tab sorts in the browser.
  const client = await createClient(page);
  await page.goto(`/clients/${client.sourceId}`);
  await sortedBy(/^Issued Date/);
});

test("Agreements sort newest first by sent date or the draft's creation date", async ({ page }) => {
  // The API lists by creation date. The oldest agreement was sent after the second draft.
  const data = [
    { title: "New draft", createdAt: "2026-06-09", sentAt: null },
    { title: "Older draft", createdAt: "2026-06-02", sentAt: null },
    { title: "Sent later", createdAt: "2026-06-01", sentAt: "2026-06-05" },
  ].map((row, i) => ({
    ...row,
    sourceId: String(i + 1),
    agreementNumber: `A-${i + 1}`,
    status: row.sentAt ? "sent" : "draft",
  }));
  await page.route(/\/api\/agreements(\?.*)?$/, (route) => route.fulfill({ json: { data } }));
  await page.goto("/agreements");
  const sent = page.getByRole("columnheader", { name: "Sent" });
  const titles = page.locator("tbody tr td:nth-child(2)");
  await expect(sent).toHaveAttribute("aria-sort", "descending");
  await expect(titles).toHaveText(["New draft", "Sent later", "Older draft"]);
  await sent.getByRole("button").click();
  await expect(titles).toHaveText(["Older draft", "Sent later", "New draft"]);
});
