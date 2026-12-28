import type { Locator, Page } from "@playwright/test";
import { api, create, createClient, expect, test, uniq } from "./helpers";

/** Opens More Actions and reads its items. */
async function openMenu(within: Page | Locator) {
  await within.getByRole("button", { name: "More Actions", exact: true }).click();
  const menu = within.getByRole("menu");
  await expect(menu).toBeVisible();
  const items = (await menu.getByRole("menuitem").allInnerTexts()).map((t) => t.trim());
  return { menu, items };
}

test("a project's More Actions: FreshBooks' items and order, and Delete until it is deleted", async ({
  page,
}) => {
  const project = await create(page, "projects", { title: uniq("Menu project") });
  const url = `/projects/${project.sourceId}`;

  await page.goto(url);
  await expect(
    page.getByRole("main").getByRole("button", { name: "Edit", exact: true }),
  ).toBeVisible();
  const active = await openMenu(page);
  expect(active.items).toEqual(["Generate Invoice", "Duplicate", "Archive", "Delete"]);
  await active.menu.getByRole("menuitem", { name: "Archive" }).click();
  await expect(page.getByText(`Archived "${project.title}"`)).toBeVisible();

  await page.goto(url);
  const archived = await openMenu(page);
  expect(archived.items).toEqual(["Generate Invoice", "Duplicate", "Restore", "Delete"]);
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: /Services & Rates/ }).click();
  await expect(page.getByRole("button", { name: /Add or Remove Services/ })).toBeVisible();
  await (await openMenu(page)).menu.getByRole("menuitem", { name: "Delete" }).click();
  await expect(page).toHaveURL(/\/projects$/);

  await page.goto(url);
  const deleted = await openMenu(page);
  expect(deleted.items).toContain("Restore");
  expect(deleted.items).not.toContain("Delete");
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: /Services & Rates/ }).click();
  await expect(page.getByRole("button", { name: /Add or Remove Services/ })).toBeHidden();
});

test("an open expense's More Actions: Archive and Delete, also on a phone", async ({ page }) => {
  const expense = await create(page, "expenses", { vendor: uniq("Menu Cafe"), amount: 12 });

  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto(`/expenses/${expense.sourceId}`);
    const drawer = page.getByRole("dialog");
    const close = drawer.getByRole("button", { name: "Close", exact: true });
    // The close button stays beside the title, above the other buttons, and nothing leaves the screen.
    const title = await drawer.getByRole("heading").first().boundingBox();
    const save = await drawer.getByRole("button", { name: "Save Changes" }).boundingBox();
    const x = await close.boundingBox();
    expect(x!.y, `Close beside title at ${width} px`).toBeLessThan(title!.y + title!.height);
    expect(x!.x, `Close on right at ${width} px`).toBeGreaterThanOrEqual(width / 2);
    expect(x!.y + x!.height, `Close at ${width} px`).toBeLessThanOrEqual(save!.y);
    expect(save!.x + save!.width, `Save Changes at ${width} px`).toBeLessThanOrEqual(width);
    const { menu, items } = await openMenu(drawer);
    expect(items).toEqual(["Archive", "Delete"]);
    const box = await menu.boundingBox();
    expect(box!.x, `the menu at ${width} px`).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width, `the menu at ${width} px`).toBeLessThanOrEqual(width);
    // Escape closes the menu and leaves the expense open.
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(close).toBeVisible();
  }

  const { menu } = await openMenu(page.getByRole("dialog"));
  await menu.getByRole("menuitem", { name: "Delete" }).click();
  await expect(page.getByText("Expense deleted")).toBeVisible();
});

test("a deleted invoice or estimate opens without an error", async ({ page }) => {
  const client = await createClient(page);
  const refused: string[] = [];
  page.on("response", (r) => {
    if (r.status() >= 400) refused.push(`${r.status()} ${new URL(r.url()).pathname}`);
  });
  for (const kind of ["invoices", "estimates"]) {
    const doc = await create(page, kind, {
      clientSourceId: client.sourceId,
      lines: [{ name: "Work", qty: 1, unitCost: 100 }],
    });
    await api(page, "DELETE", `/api/resources/${kind}/${doc.sourceId}`);
    await page.goto(`/${kind}/${doc.sourceId}`);
    const restore = page.getByRole("button", { name: "Restore", exact: true });
    await expect(restore).toBeVisible();
    await page.waitForLoadState("networkidle");
    // Restored again: the deleted lists are counted by other tests.
    await restore.click();
    await expect(restore).toBeHidden();
    expect(refused).toEqual([]);
  }
});
