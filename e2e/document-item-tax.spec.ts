import type { Page } from "@playwright/test";
import { create, createClient, expect, test, uniq } from "./helpers";

// An item brings its tax to the line it's picked on, so nothing taxed can be picked while the
// taxes are missing, and the editor says what's missing.
const TAXES = (url: URL) => url.pathname === "/api/resources/taxes";

async function taxedItem(page: Page) {
  const tax = await create(page, "taxes", { name: uniq("HST"), amount: "13" });
  const name = uniq("Site photos");
  const body = { name, tax1: tax.sourceId };
  await create(page, "items", { ...body, unit_cost: { amount: "200.00", code: "USD" } });
  return { name, taxLabel: `${tax.name} (13%)` };
}

const failReads = (page: Page) =>
  page.route(TAXES, (route) =>
    route.request().method() === "GET"
      ? route.fulfill({ status: 500, json: { error: "Unavailable" } })
      : route.fallback(),
  );

const itemName = (page: Page, line: number) =>
  page.getByRole("combobox", { name: "Item name" }).nth(line);
const lineTax = (page: Page, line: number) =>
  page.getByRole("combobox", { name: "Tax", exact: true }).nth(line).locator("option:checked");

for (const [kind, path] of [
  ["invoice", "/invoices/new"],
  ["estimate", "/estimates/new"],
  ["recurring template", "/recurring-templates/new"],
]) {
  test(`a new ${kind} says when the taxes didn't load, and Retry brings an item's tax`, async ({
    page,
  }) => {
    const item = await taxedItem(page);
    await failReads(page);
    await page.goto(path);

    const notice = page.getByRole("alert").filter({ hasText: "Couldn't load taxes" });
    await expect(notice).toBeVisible();
    await itemName(page, 0).fill("Travel");
    await page.getByRole("button", { name: "Add a Line" }).click();
    await itemName(page, 1).fill(item.name);
    await expect(page.getByRole("option", { name: item.name })).toHaveCount(0);
    await itemName(page, 1).fill("");

    // Retry fails too: the notice goes while it runs, then comes back.
    const retry = notice.getByRole("button", { name: "Retry" });
    await retry.click();
    await expect(notice).toHaveCount(0);
    await expect(notice).toBeVisible();

    await page.unroute(TAXES);
    await retry.click();
    await expect(notice).toHaveCount(0);
    await itemName(page, 1).fill(item.name.slice(0, -1));
    await page.getByRole("option", { name: item.name }).click();
    await expect(lineTax(page, 1)).toHaveText(item.taxLabel);
    await expect(itemName(page, 0)).toHaveValue("Travel");
  });
}

test("an item can't be picked before slow taxes arrive", async ({ page }) => {
  const item = await taxedItem(page);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(TAXES, async (route) => {
    await gate;
    await route.fallback();
  });
  const items = page.waitForResponse((r) => new URL(r.url()).pathname === "/api/resources/items");
  await page.goto("/invoices/new");
  await items;
  await itemName(page, 0).fill(item.name.slice(0, -1));
  await expect(page.getByRole("option", { name: item.name })).toHaveCount(0);
  release();
  await page.getByRole("option", { name: item.name }).click();
  await expect(lineTax(page, 0)).toHaveText(item.taxLabel);
});

test("a refresh of the taxes that fails changes nothing", async ({ page }) => {
  const item = await taxedItem(page);
  await page.goto("/invoices/new");
  await itemName(page, 0).fill(item.name.slice(0, -1));
  await page.getByRole("option", { name: item.name }).click();
  await expect(lineTax(page, 0)).toHaveText(item.taxLabel);

  // Creating a tax reads the taxes again.
  await failReads(page);
  await page.getByRole("button", { name: "Add a Line" }).click();
  const tax = page.getByRole("combobox", { name: "Tax", exact: true }).nth(1);
  await tax.selectOption({ label: "+ Create Tax" });
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel(/name/i).fill(uniq("Extra"));
  await dialog.getByLabel(/rate/i).fill("5");
  const failed = page.waitForResponse((r) => TAXES(new URL(r.url())) && r.status() === 500);
  await dialog.getByRole("button", { name: /save|create|add/i }).click();
  await failed;
  await expect(dialog).toHaveCount(0);

  await itemName(page, 1).fill(item.name.slice(0, -1));
  await page.getByRole("option", { name: item.name }).click();
  await expect(lineTax(page, 1)).toHaveText(item.taxLabel);
  await expect(page.getByText("Couldn't load taxes")).toHaveCount(0);
});

test("a saved compound tax keeps its total when the taxes didn't load", async ({ page }) => {
  const client = await createClient(page);
  const hst = await create(page, "taxes", { name: uniq("HST"), amount: "13" });
  const levy = await create(page, "taxes", { name: uniq("Levy"), amount: "10", compound: true });
  const invoice = await create(page, "invoices", {
    clientSourceId: client.sourceId,
    lines: [
      {
        name: "Site photos",
        qty: 1,
        unitCost: 200,
        taxName1: hst.name,
        taxPercent1: 13,
        taxName2: levy.name,
        taxPercent2: 10,
      },
    ],
  });
  expect(Number(invoice.amount)).toBe(248.6);
  await failReads(page);
  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  // Save is off until the taxes are given up on.
  await expect(page.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  await expect(page.getByRole("main")).toContainText("$248.60");
  await expect(page.getByRole("alert").filter({ hasText: "Couldn't load taxes" })).toBeVisible();
});

test("a member who can't read taxes is told services come without them", async ({ page }) => {
  // Team Members → Permissions: Estimates on, Invoices and Items & Services off.
  await page.route("**/api/auth/session", async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.permissions, { role: "manager", level: 60 });
    Object.assign(json.permissions.modules, { invoices: false, itemsAndServices: false });
    await route.fulfill({ response, json });
  });
  await page.goto("/estimates/new");
  await expect(page.getByText("You don't have access to taxes")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toHaveCount(0);
});

test("a new invoice opened offline says taxes haven't loaded until back online", async ({
  context,
  page,
}) => {
  const item = await taxedItem(page);
  // Drop the connection as the first taxes read fails so TanStack Query pauses its retry.
  let dropped = false;
  await page.route(TAXES, async (route) => {
    if (!dropped) {
      dropped = true;
      await context.setOffline(true);
      await route.abort("internetdisconnected");
      return;
    }
    await route.fallback();
  });
  await page.goto("/invoices/new");
  await expect(page.getByRole("heading", { name: "New Invoice" })).toBeVisible();
  await expect(itemName(page, 0)).toBeVisible();

  const notice = page.getByRole("note").filter({ hasText: "offline" });
  await expect(notice).toBeVisible();
  await expect(notice.getByRole("button", { name: "Retry" })).toHaveCount(0);
  await itemName(page, 0).fill(item.name);
  await expect(page.getByRole("option", { name: item.name })).toHaveCount(0);
  await itemName(page, 0).fill("");

  await context.setOffline(false);
  await expect(notice).toHaveCount(0);
  await itemName(page, 0).fill(item.name.slice(0, -1));
  await page.getByRole("option", { name: item.name }).click();
  await expect(lineTax(page, 0)).toHaveText(item.taxLabel);
});
