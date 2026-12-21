import { expect, test } from "./helpers";

const BUG_PREFIX = "https://github.com/wesbos/freshbos/issues/new?template=bug_report.yml";
const IDEA_URL = "https://github.com/wesbos/freshbos/issues/new?template=feature_request.yml";

test("feedback dialog opens from sidebar, Help menu, and error screen with safe links, copy, Escape, and focus return", async ({
  page,
  context,
}) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/invoices");
  await expect(page.locator(".sidebar")).toBeVisible();

  // 1. Open from sidebar Feedback button
  const sidebarBtn = page.locator("button.sidebar-feedback");
  await sidebarBtn.click();
  const dialog = page.getByRole("dialog", { name: "Send feedback" });
  await expect(dialog).toBeVisible();

  const brokenLink = dialog.getByRole("link", { name: "Something's broken" });
  const ideaLink = dialog.getByRole("link", { name: "I have an idea" });
  await expect(brokenLink).toHaveAttribute("target", "_blank");
  await expect(ideaLink).toHaveAttribute("href", IDEA_URL);
  await expect(ideaLink).toHaveAttribute("target", "_blank");

  const bugHref = (await brokenLink.getAttribute("href")) ?? "";
  expect(bugHref.startsWith(BUG_PREFIX)).toBe(true);
  const bugUrl = new URL(bugHref);
  expect(bugUrl.searchParams.get("version")).toBeTruthy();
  const detailsParam = bugUrl.searchParams.get("details") ?? "";
  expect(detailsParam).toContain("Page: /invoices");
  expect(detailsParam).not.toContain("localhost");
  expect(detailsParam).not.toContain("?");
  expect(detailsParam).not.toContain("#");

  // Copy details writes the same text (including Version)
  await dialog.getByRole("button", { name: "Copy details" }).click();
  await expect(dialog.getByRole("button", { name: "Copied" })).toBeVisible();
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("Page: /invoices");
  expect(copied).toContain(`Version: ${bugUrl.searchParams.get("version")}`);
  expect(copied).toContain("Browser:");
  expect(copied).toContain("Window:");

  // Escape closes and returns focus to sidebar Feedback button
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(sidebarBtn).toBeFocused();

  // 2. Open from Help menu (stays mounted after menu closes) and focus returns to Help button
  const helpBtn = page.getByRole("button", { name: "Help" });
  await helpBtn.click();
  await page.getByRole("button", { name: "Send feedback / report a bug" }).click();
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(helpBtn).toBeFocused();

  // 3. Open from error screen (triggered by malformed /api/invoices/list payload)
  await page.route("**/api/invoices/list?*", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ data: { rows: "bad-payload-not-array", total: 1 } }),
    });
  });
  await page.goto("/invoices");
  const reportBtn = page.getByRole("button", { name: "Report a problem" });
  await expect(reportBtn).toBeVisible();
  await reportBtn.click();
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Error");
  // Not inside the screen's alert, which would read the whole dialog out again.
  await expect(page.getByRole("alert").getByRole("dialog")).toHaveCount(0);
  const errHref =
    (await dialog.getByRole("link", { name: "Something's broken" }).getAttribute("href")) ?? "";
  expect(new URL(errHref).searchParams.get("details") ?? "").toContain("Error:");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(reportBtn).toBeFocused();
});

for (const path of ["/time-tracking", "/team-members"]) {
  test(`the dialog from Share Feedback on ${path} looks like the sidebar's`, async ({ page }) => {
    await page.goto(path);
    const dialog = page.getByRole("dialog", { name: "Send feedback" });
    const looks = () =>
      dialog.locator("a, button").evaluateAll((els) =>
        els.map((el) => {
          const s = getComputedStyle(el);
          return [el.textContent, s.textDecorationLine, s.padding, s.borderTopWidth, s.fontSize];
        }),
      );
    await page.locator("button.sidebar-feedback").click();
    await expect(dialog).toBeVisible();
    const expected = await looks();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();

    await page.getByRole("button", { name: "Share Feedback" }).click();
    await expect(dialog).toBeVisible();
    expect(await looks()).toEqual(expected);
  });
}

test("copying without clipboard access still copies and keeps focus in the dialog", async ({
  page,
}) => {
  await page.goto("/invoices");
  await page.locator("button.sidebar-feedback").click();
  const dialog = page.getByRole("dialog", { name: "Send feedback" });
  await page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
  });
  await dialog.getByRole("button", { name: "Copy details" }).click();
  await expect(dialog.getByRole("status")).toHaveText("Details copied.");
  await expect(dialog.getByRole("button", { name: /^(Copied|Copy details)$/ })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});
