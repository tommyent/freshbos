import { expect, test } from "./helpers";

/**
 * Validation errors are tied to their fields (issue #416, WCAG 3.3.1): the field is
 * `aria-invalid`, described by the message, and focus moves to the first one on submit.
 */
async function expectTiedError(field: import("@playwright/test").Locator, message: RegExp) {
  await expect(field).toHaveAttribute("aria-invalid", "true");
  await expect(field).toHaveAccessibleDescription(message);
}

test("client form: name and email errors are on their fields", async ({ page }) => {
  await page.goto("/clients/new");
  await page.getByLabel("Email Address").fill("jane@");
  await page.getByRole("button", { name: "Save Client" }).click();

  const first = page.getByLabel("First Name");
  await expectTiedError(first, /name or company name/);
  await expect(first).toBeFocused();
  await expectTiedError(page.getByLabel("Email Address"), /valid email address/);

  await first.fill("Jane");
  await page.getByLabel("Email Address").fill("jane@example.com");
  await page.getByRole("button", { name: "Save Client" }).click();
  await expect(page).toHaveURL(/\/clients\/\d+$/);
});

test("invoice editor: saving without a client points at the client picker", async ({ page }) => {
  await page.goto("/invoices/new");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const picker = page.getByRole("button", { name: "Add a Client", exact: true });
  await expectTiedError(picker, /Select or add a client/);
  await expect(picker).toBeFocused();
  await expect(page).toHaveURL(/\/invoices\/new$/);
});

test("expense form: the amount error is on the amount field", async ({ page }) => {
  await page.goto("/expenses/new");
  await page.getByLabel("Merchant / Vendor").fill("Acme Inc.");
  await page.getByRole("button", { name: /^Save/ }).first().click();
  const amount = page.getByLabel(/Subtotal \/ Amount|Total \(tax included\)/);
  await expectTiedError(amount, /amount/i);
  await expect(amount).toBeFocused();
});

test("sign-in: a failed sign-in marks both fields and focuses the first", async ({ browser }) => {
  const context = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const page = await context.newPage();
  await page.goto("/login");
  await page.getByLabel("Email or username").fill("nobody@example.com");
  await page.getByLabel("Password").fill("not-the-password");
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  const identifier = page.getByLabel("Email or username");
  await expect(identifier).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByLabel("Password")).toHaveAttribute("aria-invalid", "true");
  await expect(identifier).toBeFocused();
  await context.close();
});

test("a field error is announced once: on its field, not again in a toast", async ({ page }) => {
  await page.goto("/clients/new");
  await page.getByRole("button", { name: "Save Client" }).click();
  await expect(page.getByLabel("First Name")).toBeFocused();
  await expect(page.getByRole("alert").filter({ hasText: /name or company name/ })).toHaveCount(1);
  await expect(page.locator(".toast")).toHaveCount(0);
});

test("invoice editor: a refused Rate key says why, on the field", async ({ page }) => {
  await page.goto("/invoices/new");
  const rate = page.getByRole("textbox", { name: "Rate" }).first();
  await rate.click();
  await rate.pressSequentially("-abc");
  await expect(rate).toHaveAttribute("aria-invalid", "true");
  await expect(rate).toHaveAccessibleDescription(/negative|digits|number/i);
  await expect(page.locator(".decimal-refused")).toBeVisible();
});

test("expense form: the amount stays invalid on a second save", async ({ page }) => {
  await page.goto("/expenses/new");
  await page.getByLabel("Merchant / Vendor").fill("Acme Inc.");
  const amount = page.getByLabel(/Subtotal \/ Amount|Total \(tax included\)/);
  await amount.click();
  await amount.pressSequentially("abc");
  const save = page.getByRole("button", { name: /^Save/ }).first();
  await save.click();
  await expectTiedError(amount, /amount/i);
  await save.click();
  await expectTiedError(amount, /amount/i);
  await expect(amount).toBeFocused();
});

test("expenses Advanced Search: every filter has a label", async ({ page }) => {
  await page.goto("/expenses");
  await page.getByRole("button", { name: "Advanced Search" }).click();
  for (const name of ["Category", "Client", "Receipt Attachment", "Billable"]) {
    await expect(page.getByRole("combobox", { name, exact: true })).toBeVisible();
  }
});

test("field errors clear as soon as the field is corrected (#1086)", async ({ page }) => {
  // Items form (useFieldError): typing a valid name clears the error before the next Save.
  await page.goto("/items/new");
  await page.getByRole("button", { name: /^Save/ }).click();
  const itemName = page.getByLabel("Name");
  await expectTiedError(itemName, /Enter an item name/);
  await itemName.fill("Design Hours");
  await expect(itemName).not.toHaveAttribute("aria-invalid", "true");
  await expect(page.getByRole("alert").filter({ hasText: /Enter an item name/ })).toHaveCount(0);

  // Client form: correcting one field clears its error while leaving other invalid fields flagged.
  await page.goto("/clients/new");
  await page.getByLabel("Email Address").fill("jane@");
  await page.getByRole("button", { name: "Save Client" }).click();
  const first = page.getByLabel("First Name");
  const email = page.getByLabel("Email Address");
  await expectTiedError(first, /name or company name/);
  await expectTiedError(email, /valid email address/);
  await first.fill("Jane");
  await expect(first).not.toHaveAttribute("aria-invalid", "true");
  await expectTiedError(email, /valid email address/);
  await email.fill("jane@example.com");
  await expect(email).not.toHaveAttribute("aria-invalid", "true");
});

test("new vendor form refuses malformed email and clears the error once fixed (#1091)", async ({
  page,
}) => {
  await page.goto("/vendors/new");
  await page.getByLabel("Vendor Name").fill("Acme Paper Co.");
  const email = page.getByLabel("Email");
  await email.fill("not-an-email");
  await page.getByRole("button", { name: /^Save/ }).click();
  await expectTiedError(email, /Enter a valid email address, like jane@example\.com\./);
  await expect(page).toHaveURL(/\/vendors\/new$/);

  await email.fill("billing@example.com");
  await expect(email).not.toHaveAttribute("aria-invalid", "true");
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page).toHaveURL(/\/vendors$/);
});

test("Export Invoices: a date range the wrong way round is refused in red", async ({ page }) => {
  await page.goto("/invoices");
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menuitem", { name: "Export Invoices" }).click();
  const dialog = page.getByRole("dialog", { name: "Export Invoices" });
  await dialog.getByLabel("Date Range").click();
  await page.getByRole("option", { name: "Custom" }).click();
  const to = dialog.getByRole("textbox", { name: "To" });
  await to.fill("2020-01-01");
  await to.press("Tab");
  const error = dialog.getByText("The start date must be on or before the end date.");
  await expect(error).toHaveCSS("color", "rgb(161, 38, 27)"); // --danger-text
  await expect(error).toHaveRole("alert");
});
