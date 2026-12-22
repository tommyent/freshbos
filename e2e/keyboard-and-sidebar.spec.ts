import type { Page } from "@playwright/test";
import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

const sidebarLink = (page: Page, name: string) =>
  page.locator(".sidebar").getByRole("link", { name, exact: true });
/** A section's arrow: its label is "Expand Invoices" or "Collapse Invoices". */
const sectionArrow = (page: Page, name: string) =>
  page.locator(".sidebar").getByRole("button", { name: new RegExp(`^(Expand|Collapse) ${name}$`) });

/** The sidebar lights the page you are on, and nothing above it that is another page. */
test("the sidebar lights only the page that is open", async ({ page }) => {
  const lit = () => page.locator("aside .nav-item.active, .sidebar .nav-item.active");
  const current = () => page.locator('.sidebar [aria-current="page"], aside [aria-current="page"]');

  await page.goto("/banking/reconcile");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  // The parent group stays lit with its open child, as in the rest of the menu.
  await expect(lit()).toHaveText(["Accounting", "Bank Reconciliation"]);
  await expect(current()).toHaveText(["Bank Reconciliation"]);

  await page.goto("/settings/mcp");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  await expect(lit()).toHaveText(["AI Assistants"]);

  await page.goto("/invoices");
  await expect(lit()).toHaveText(["Invoices"]);
  await expect(current()).toHaveText(["Invoices"]);
});

test("an open sidebar section has no box around it", async ({ page }) => {
  await page.goto("/payments");
  await sectionArrow(page, "Invoices").click();
  await expect(sidebarLink(page, "Retainers")).toBeVisible();
  await page.mouse.move(800, 400);
  const shaded = () =>
    page
      .locator(".sidebar .nav-group, .sidebar .nav-item")
      .evaluateAll((all) =>
        all
          .filter((el) => getComputedStyle(el).backgroundColor !== "rgba(0, 0, 0, 0)")
          .map((el) => el.textContent),
      );
  await expect.poll(shaded).toEqual(["Payments"]);
});

test("a sidebar section's arrow points down when it is closed and up when it is open", async ({
  page,
}) => {
  await page.goto("/payments");
  const arrow = sectionArrow(page, "Invoices");
  // Where the tip is on the screen, seen from the middle between the two ends.
  const points = () =>
    arrow.locator("path").evaluate((el) => {
      const path = el as SVGPathElement;
      const at = (part: number) =>
        path
          .getPointAtLength(part * path.getTotalLength())
          .matrixTransform(path.getScreenCTM() ?? undefined);
      const [start, tip, end] = [at(0), at(0.5), at(1)];
      const x = tip.x - (start.x + end.x) / 2;
      const y = tip.y - (start.y + end.y) / 2;
      if (Math.abs(x) > Math.abs(y)) return x > 0 ? "right" : "left";
      return y > 0 ? "down" : "up";
    });
  await expect.poll(points).toBe("down");
  await arrow.click();
  await expect.poll(points).toBe("up");
});

test("the arrow also closes the sidebar section you are in, until you come back to it", async ({
  page,
}) => {
  const invoices = sectionArrow(page, "Invoices");
  const isOpen = (open: boolean) => expect(invoices).toHaveAttribute("aria-expanded", String(open));

  await page.goto("/invoices");
  await sidebarLink(page, "Retainers").click();
  await expect(page).toHaveURL(/\/retainers$/);
  await invoices.click();
  await isOpen(false);
  await expect(sidebarLink(page, "Retainers")).toBeHidden();
  // It stays closed on the section's other pages, and after leaving.
  await page.goBack();
  await expect(page).toHaveURL(/\/invoices$/);
  await isOpen(false);
  await sidebarLink(page, "Payments").click();
  await expect(page).toHaveURL(/\/payments$/);
  await isOpen(false);
  // Going to its page opens it, also when the arrow closed it from another section.
  await invoices.click();
  await isOpen(true);
  await invoices.click();
  await isOpen(false);
  await sidebarLink(page, "Invoices").click();
  await isOpen(true);
  // Not opened by its arrow, it closes when you leave; opened by its arrow, it stays open.
  await sidebarLink(page, "Payments").click();
  await isOpen(false);
  await invoices.click();
  await sidebarLink(page, "Clients").click();
  await expect(page).toHaveURL(/\/clients$/);
  await isOpen(true);
});

test("Tab skips the links of a closed sidebar section", async ({ page }) => {
  await page.goto("/payments");
  await sectionArrow(page, "Invoices").focus();
  await page.keyboard.press("Tab");
  await expect(sidebarLink(page, "Payments")).toBeFocused();

  await page.goto("/invoices");
  await sectionArrow(page, "Invoices").focus();
  await page.keyboard.press("Enter");
  await expect(sidebarLink(page, "Retainers")).toBeHidden();
  await page.keyboard.press("Tab");
  await expect(sidebarLink(page, "Payments")).toBeFocused();
});

test("a sidebar section slides open and shut, and switches at once with reduced motion", async ({
  page,
}) => {
  await page.goto("/payments");
  await expect(sectionArrow(page, "Invoices")).toBeVisible();
  // Clicks the arrow and stops the browser's transitions 100 ms in, so no clock is involved.
  // Gives how far Expenses, further down, has moved by then and at the end.
  const click = () =>
    page.evaluate(async () => {
      const below = document.querySelector('.sidebar a[href="/expenses"]')!;
      const top = () => below.getBoundingClientRect().top;
      const from = top();
      document.querySelector<HTMLElement>('.sidebar button[aria-label$=" Invoices"]')!.click();
      await Promise.resolve();
      const moves = document.getAnimations();
      for (const move of moves) {
        move.pause();
        move.currentTime = 100;
      }
      const partway = top() - from;
      for (const move of moves) move.finish();
      return { partway, total: top() - from };
    });

  const opening = await click();
  expect(opening.total).toBeGreaterThan(20);
  expect(opening.partway).toBeGreaterThan(5);
  expect(opening.partway).toBeLessThan(opening.total - 5);
  const closing = await click();
  expect(closing.total).toBeCloseTo(-opening.total, 1);
  expect(closing.partway).toBeLessThan(-5);
  expect(closing.partway).toBeGreaterThan(closing.total + 5);

  await page.emulateMedia({ reducedMotion: "reduce" });
  const atOnce = await click();
  expect(atOnce.total).toBeCloseTo(opening.total, 1);
  expect(atOnce.partway).toBeCloseTo(atOnce.total, 1);
});

test("the business menu closes when one of its links is followed", async ({ page }) => {
  await page.goto("/");
  await page.locator(".biz-switcher").click();
  const menu = page.getByRole("menu").filter({ hasText: "My Account" });
  await menu.getByRole("menuitem", { name: "My Account" }).click();
  await expect(page).toHaveURL(/\/account$/);
  await expect(menu).toHaveCount(0);
});

test("a recent expense card opens with Enter", async ({ page }) => {
  const vendor = uniq("Keyboard Supply");
  // The cards are the four newest expenses by date: tomorrow's stays among them.
  await create(page, "expenses", { vendor, amount: 12.5, date: today(1) });
  await page.goto("/expenses");
  const card = page.locator(".ui-receipt-card").filter({ hasText: vendor });
  await card.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("an agreement template opens with Enter, and its text shows the focus", async ({ page }) => {
  const name = uniq("Keyboard template");
  await api(page, "POST", "/api/agreements/templates", {
    name,
    title: "Design agreement",
    bodyHtml: "<p>Design a logo.</p>",
  });
  await page.goto("/agreements");
  await page.getByText("Templates", { exact: true }).click();
  await page.getByRole("row").filter({ hasText: name }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Edit template" });
  await expect(dialog).toBeVisible();
  // The box around the text gets the ring the other fields have.
  const editor = dialog.locator(".ui-rich-editor");
  const outline = () => editor.locator("..").evaluate((el) => getComputedStyle(el).outlineStyle);
  expect(await outline()).toBe("none");
  await editor.focus();
  expect(await outline()).toBe("solid");
});

test("a project's invoice opens with Enter", async ({ page }) => {
  const client = await createClient(page);
  const project = await create(page, "projects", {
    title: uniq("Keyboard project"),
    clientSourceId: client.sourceId,
  });
  const invoice = await createInvoice(page, client.sourceId, 120, {
    projectSourceId: project.sourceId,
  });
  await page.goto(`/projects/${project.sourceId}`);
  await page.getByRole("tab", { name: "Invoices" }).click();
  await page.getByRole("row").filter({ hasText: invoice.invoiceNumber }).focus();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
});

test("the timer's header buttons are at least 24 px each way", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Help" }).click();
  await page.getByRole("button", { name: "Open timer" }).click();
  for (const name of ["Pop out timer", "Minimize", "Close timer (tracked time is kept)"]) {
    const box = await page.getByRole("button", { name, exact: true }).boundingBox();
    expect(box?.width, name).toBeGreaterThanOrEqual(24);
    expect(box?.height, name).toBeGreaterThanOrEqual(24);
  }
});
