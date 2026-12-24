import type { Locator, Page, Route } from "@playwright/test";
import { api, createClient, createInvoice, expect, pickClient, test, uniq } from "./helpers";

/** Holds the first `method` request to `path` until the returned function answers it. */
async function holdSave(page: Page, method: string, path: string) {
  let held!: (route: Route) => void;
  const waiting = new Promise<Route>((done) => (held = done));
  let first = true;
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (!first || route.request().method() !== method) return route.fallback();
      first = false;
      held(route);
    },
  );
  return waiting;
}

/**
 * Clicks into the field and types, as a person would: Playwright's fill() waits for the lock. A
 * space typed while the form is locked lands on the page and scrolls it (smoothly), so the field is
 * brought back into view and the click waits for it to stay put: aimed mid-scroll, it hits another.
 */
async function typeInto(page: Page, field: Locator, text: string) {
  let box = null;
  for (;;) {
    await field.scrollIntoViewIfNeeded();
    await page.evaluate(
      () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
    );
    const now = (await field.boundingBox())!;
    if (box && now.x === box.x && now.y === box.y) break;
    box = now;
  }
  await page.mouse.click(box.x + box.width - 12, box.y + box.height / 2);
  await page.keyboard.type(text);
}

function stayOnPage(page: Page) {
  const questions: string[] = [];
  page.removeAllListeners("dialog");
  page.on("dialog", (dialog) => {
    questions.push(dialog.type() === "beforeunload" ? dialog.type() : dialog.message());
    void dialog.dismiss();
  });
  return questions;
}

test("a new invoice takes no typing during Save and asks before leaving until it succeeds", async ({
  page,
}) => {
  const client = await createClient(page);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  const item = page.getByPlaceholder("Item name").first();
  await item.fill("Consulting");
  const saving = holdSave(page, "POST", "/api/resources/invoices");
  const save = page.getByRole("button", { name: "Save", exact: true });
  await save.press("Enter");
  const route = await saving;
  await typeInto(page, item, "late");
  expect(await item.inputValue()).toBe("Consulting");

  const questions = stayOnPage(page);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => questions.length).toBe(1);
  expect(questions[0]).toContain("haven't been saved");
  await route.continue();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  expect(questions).toHaveLength(1);
  const { data } = await api(page, "GET", `/api/resources/invoices/${page.url().split("/").pop()}`);
  expect(data.lines[0].name).toBe("Consulting");
});

test("a conflicting invoice edit keeps the text and the leave warning", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100, { status: "draft" });
  const path = `/api/resources/invoices/${invoice.sourceId}`;
  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  // The first input can arrive without a pointer or key press.
  const item = page.getByPlaceholder("Item name").first();
  await item.fill("Design");
  await api(page, "PUT", path, { notes: "Another tab" });
  const save = page.getByRole("button", { name: "Save", exact: true });
  await save.click();
  await expect(page.getByText(/This invoice was changed somewhere else/).first()).toBeVisible();
  await expect(save).toBeFocused();
  await expect(item).toHaveValue("Design");
  const questions = stayOnPage(page);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => questions[0]).toContain("haven't been saved");
  expect((await api(page, "GET", path)).data.notes).toBe("Another tab");
});

test("Send To locks an estimate until the draft save fails, then gives focus back", async ({
  page,
}) => {
  const client = await createClient(page);
  await page.goto("/estimates/new");
  await pickClient(page, client.organization);
  const item = page.getByPlaceholder("Item name").first();
  await item.fill("Consulting");
  const saving = holdSave(page, "POST", "/api/resources/estimates");
  const send = page.getByRole("button", { name: "Send To..." });
  await send.click();
  const route = await saving;
  await typeInto(page, item, "late");
  expect(await item.inputValue()).toBe("Consulting");
  await route.fulfill({ status: 500, json: { error: "Not now" } });
  await expect(send).toBeFocused();
  await item.click();
  await item.press("End");
  await item.pressSequentially(" hours");
  await expect(item).toHaveValue("Consulting hours");
});

test("sending an edited invoice protects the message and a failed delivery allows another save", async ({
  page,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100, { status: "draft" });
  const path = `/api/resources/invoices/${invoice.sourceId}`;
  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  const item = page.getByPlaceholder("Item name").first();
  await item.fill("Design");
  await page.getByRole("button", { name: "Send To..." }).click();
  const dialog = page.getByRole("dialog");
  const subject = dialog.getByLabel("Subject");
  await subject.fill("Design work");
  const sending = holdSave(page, "POST", `${path}/actions/send_by_email`);
  await dialog.getByRole("button", { name: "Send Invoice" }).click();
  const route = await sending;
  await expect(dialog).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(dialog).toBeFocused();
  await typeInto(page, subject, "late");
  expect(await subject.inputValue()).toBe("Design work");
  await item.focus();
  await page.keyboard.type("more");
  expect(await item.inputValue()).toBe("Design");
  await page.keyboard.press("Escape");
  await expect(dialog).toBeVisible();
  const prompts = stayOnPage(page);
  await page.evaluate(() => window.location.reload());
  await expect.poll(() => prompts).toEqual(["beforeunload"]);
  await route.fulfill({ status: 500, json: { error: "Not now" } });
  await expect(dialog.getByRole("alert")).toContainText("Not now");
  await expect(dialog.getByRole("button", { name: "Send Invoice" })).toBeFocused();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await item.fill("Design and testing");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
  expect((await api(page, "GET", path)).data.lines[0].name).toBe("Design and testing");
});

test("an invoice waits for attachments before Save and Send", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100, { status: "draft" });
  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  const save = page.getByRole("button", { name: "Save", exact: true });
  const send = page.getByRole("button", { name: "Send To..." });
  await expect(save).toBeEnabled();
  const uploading = holdSave(page, "POST", `/api/invoices/${invoice.sourceId}/attachments`);
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Add an attachment" }).click();
  await (
    await chooser
  ).setFiles({ name: "notes.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4") });
  const route = await uploading;
  await expect(page.locator(".page-actions").getByText("Uploading…")).toBeDisabled();
  expect(await send.isDisabled()).toBe(true);
  const questions = stayOnPage(page);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect.poll(() => questions[0]).toContain("uploading");
  await route.continue();
  await expect(page.getByText("notes.pdf")).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(send).toBeEnabled();
});

test("a proposal waits for an image in its text before Save and Send", async ({ page }) => {
  const client = await createClient(page);
  await page.goto("/estimates/new?type=proposal");
  await pickClient(page, client.organization);
  await page.getByPlaceholder("Item name").first().fill("Consulting");
  await page.getByRole("textbox", { name: "Overview" }).click();
  const uploading = holdSave(page, "POST", "/api/files/upload");
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: "Insert image" }).first().click();
  await (
    await chooser
  ).setFiles({
    name: "chart.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ),
  });
  const route = await uploading;
  await expect(page.locator(".page-actions").getByText("Uploading…")).toBeDisabled();
  await expect(page.getByRole("button", { name: "Send To..." })).toBeDisabled();
  await route.continue();
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page).toHaveURL(/\/estimates\/\d+$/);
  const { data } = await api(
    page,
    "GET",
    `/api/resources/estimates/${page.url().split("/").pop()}`,
  );
  expect(JSON.stringify(data)).toContain("data-file-id");
});

test("an invoice waits for a client that is still being added", async ({ page }) => {
  const client = await createClient(page);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  await page.getByPlaceholder("Item name").first().fill("Consulting");
  await page.getByRole("button", { name: "Change Client" }).click();
  await page.getByRole("button", { name: "+ Create New Client" }).click();
  const added = uniq("Added Client");
  await page.getByPlaceholder("Business / Organization Name").fill(added);
  const adding = holdSave(page, "POST", "/api/resources/clients");
  await page.getByRole("button", { name: "Add Client", exact: true }).click();
  const route = await adding;
  const save = page.getByRole("button", { name: "Save", exact: true });
  await expect(save).toBeDisabled();
  await route.continue();
  await save.click();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  await expect(page.getByRole("main")).toContainText(added);
});

test("a tax that arrives during Save doesn't leave the invoice editor locked", async ({ page }) => {
  const client = await createClient(page);
  await page.goto("/invoices/new");
  await pickClient(page, client.organization);
  await page.getByPlaceholder("Item name").first().fill("Consulting");
  await page.getByLabel("Tax", { exact: true }).first().selectOption({ label: "+ Create Tax" });
  const dialog = page.getByRole("dialog", { name: "Create Tax" });
  await dialog.getByLabel(/name/i).first().fill(uniq("Tax"));
  await dialog
    .getByLabel(/rate|percent/i)
    .first()
    .fill("5");
  const creating = holdSave(page, "POST", "/api/resources/taxes");
  await dialog.getByRole("button", { name: "Create Tax" }).click();
  const tax = await creating;
  await dialog.getByRole("button", { name: "Cancel" }).click();
  const saving = holdSave(page, "POST", "/api/resources/invoices");
  await page.getByRole("button", { name: "Save", exact: true }).click();
  const save = await saving;
  await tax.continue();
  await expect(page.locator(".ui-paper-tax-select select").first()).not.toHaveValue("");
  const questions = stayOnPage(page);
  await save.continue();
  await expect(page).toHaveURL(/\/invoices\/\d+$/);
  expect(questions).toEqual([]);
});

test("a client form takes no typing while it saves, and is as it was when the save fails", async ({
  page,
}) => {
  const client = await createClient(page);
  const path = `/api/resources/clients/${client.sourceId}`;
  await page.goto(`/clients/${client.sourceId}/edit`);
  const name = page.getByLabel("Company / Organization Name");
  const renamed = uniq("Renamed Co");
  await name.fill(renamed);

  const failing = holdSave(page, "PUT", path);
  const save = page.getByRole("button", { name: "Save Client" });
  await save.click();
  const route = await failing;
  await typeInto(page, name, " typed too late");
  await expect(name).toHaveValue(renamed);
  await route.fulfill({ status: 500, json: { error: "Not now" } });

  // Still there, editable, and the keyboard is where it was.
  await expect(save).toBeFocused();
  await expect(name).toHaveValue(renamed);
  await typeInto(page, name, " Ltd");
  await expect(name).toHaveValue(`${renamed} Ltd`);
  await save.click();
  await expect(page).toHaveURL(new RegExp(`/clients/${client.sourceId}$`));
  expect((await api(page, "GET", path)).data.organization).toBe(`${renamed} Ltd`);
});

test("business details take no typing while saving from an invoice", async ({ page }) => {
  await page.goto("/invoices/new");
  await page.getByRole("button", { name: "Edit business details" }).click();
  const dialog = page.getByRole("dialog", { name: "Edit Business Details" });
  const street = dialog.getByLabel("Street Address Line 1");
  await street.fill("10 Example Street");
  const saving = holdSave(page, "PUT", "/api/settings/business");
  await dialog.getByRole("button", { name: "Save Business" }).click();
  const route = await saving;
  await typeInto(page, street, "late");
  const value = await street.inputValue();
  await route.fulfill({ status: 500, json: { error: "Not now" } });
  expect(value).toBe("10 Example Street");
  await expect(dialog.getByRole("alert")).toContainText("Not now");
  await typeInto(page, street, " West");
  await expect(street).toHaveValue("10 Example Street West");
});

test("Settings takes no typing until the saved values are back in the form", async ({ page }) => {
  await page.goto("/settings/business");
  const phone = page.getByLabel(/phone/i).first();
  await expect(phone).toBeEditable();
  const number = `555-${String(Date.now()).slice(-4)}`;
  await phone.fill(number);

  const saving = await Promise.all([
    holdSave(page, "PUT", "/api/settings/business"),
    page.getByRole("button", { name: "Save Changes" }).click(),
  ]).then(([route]) => route);
  // The save is answered, but the settings it reloads are slow.
  const reloading = holdSave(page, "GET", "/api/settings");
  await saving.continue();
  const reload = await reloading;
  await typeInto(page, phone, "9");
  await expect(phone).toHaveValue(number);
  await reload.continue();

  await expect(page.getByRole("button", { name: "Save Changes" })).toBeEnabled();
  await expect(phone).toHaveValue(number);
  await typeInto(page, phone, "9");
  await expect(phone).toHaveValue(`${number}9`);
});

test("a client's comment box takes no typing while the comment is sent", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const context = await browser.newContext({ storageState: undefined });
  const shared = await context.newPage();
  await shared.goto(new URL(url).pathname);
  const comments = shared.getByRole("region", { name: "Comments" });
  const box = comments.getByRole("textbox");
  await box.fill("Is the deposit included?");
  let route!: Route;
  const posted = new Promise<void>((done) => {
    void shared.route("**/api/**", (r) => {
      if (r.request().method() !== "POST") return r.fallback();
      route = r;
      done();
    });
  });
  const post = comments.getByRole("button", { name: "Send comment" });
  await post.click();
  await posted;
  await typeInto(shared, box, " Thanks!");
  await expect(box).toHaveValue("Is the deposit included?");
  await route.fulfill({ status: 500, json: { error: "Not now" } });

  await expect(comments.getByRole("alert")).toBeVisible();
  await expect(post).toBeFocused();
  await typeInto(shared, box, " Thanks!");
  await expect(box).toHaveValue("Is the deposit included? Thanks!");
  await context.close();
});
