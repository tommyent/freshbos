import type { Page } from "@playwright/test";
import { enableStripe, MOCK_STRIPE, NO_MOCK_STRIPE, payOnline } from "./stripe-helpers";
import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

async function invoiceRow(page: Page, id: string) {
  return (await api(page, "GET", `/api/resources/invoices/${id}`)).data;
}

test("record a partial payment, then the rest", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 500);

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add a Payment" });
  await expect(dialog.getByLabel("Payment Amount (USD)")).toHaveValue("500.00");
  await dialog.getByLabel("Payment Amount (USD)").fill("200");
  await dialog.getByLabel("Notes / Reference").fill("Check 1001");
  await dialog.getByRole("button", { name: "Add Payment" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("300.00");
  expect((await invoiceRow(page, invoice.sourceId)).paymentStatus).toBe("partial");
  await expect(page.getByRole("main")).toContainText("Check 1001");

  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  await expect(dialog.getByLabel("Payment Amount (USD)")).toHaveValue("300.00");
  await dialog.getByRole("button", { name: "Add Payment" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("0.00");
  const paid = await invoiceRow(page, invoice.sourceId);
  expect(paid.paymentStatus).toBe("paid");
  await expect(page.getByRole("main")).toContainText(/paid/i);
});

test("a double click on Add Payment records one payment", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 500);
  const isCreate = (r: { method(): string; url(): string }) =>
    r.method() === "POST" && r.url().endsWith("/api/resources/payments");
  let sent = 0;
  let done = 0;
  page.on("request", (r) => {
    if (isCreate(r)) sent++;
  });
  page.on("requestfinished", (r) => {
    if (isCreate(r)) done++;
  });

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add a Payment" });
  await dialog.getByLabel("Payment Amount (USD)").fill("100");
  await dialog.getByRole("button", { name: "Add Payment" }).dblclick();
  await expect(dialog).toBeHidden();
  await expect.poll(() => done > 0 && done === sent).toBe(true);
  expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("400.00");
});

test("an overpayment becomes credit, and the credit is refunded", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 100);

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Add a Payment" }).first().click();
  const dialog = page.getByRole("dialog", { name: "Add a Payment" });
  await dialog.getByLabel("Payment Amount (USD)").fill("130");
  await dialog.getByRole("button", { name: "Add Payment" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("0.00");

  // The extra 30.00 is the client's credit; refund 12.50 of it.
  await page.goto(`/clients/${client.sourceId}`);
  await page.getByText("Credits", { exact: true }).first().click();
  const credits = page.getByRole("main");
  await expect(credits).toContainText("$30.00");
  await credits.getByRole("button", { name: "Refund", exact: true }).first().click();
  const refund = page.getByRole("dialog", { name: /^Refund Overpayment/ });
  await expect(refund.getByLabel("Refund Amount (USD)")).toHaveValue("30.00");
  await refund.getByLabel("Refund Amount (USD)").fill("12.50");
  await refund.getByLabel("Note").fill("Cheque 42");
  await refund.getByRole("button", { name: "Record Refund" }).click();
  await expect(refund).toBeHidden();
  const row = credits.getByRole("row").filter({ hasText: "Overpayment" });
  await expect(row).toContainText("$12.50");
  await expect(row).toContainText("$17.50");
});

test("credit note applied to an invoice", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 80);

  await page.goto(`/clients/${client.sourceId}`);
  await page.getByText("Credits", { exact: true }).first().click();
  await page.getByRole("button", { name: "+ New Credit" }).click();
  const newCredit = page.getByRole("dialog", { name: /^New Credit for / });
  await newCredit.getByLabel("Credit Type").selectOption("Credit Note");
  await newCredit.getByLabel("Amount", { exact: true }).fill("50");
  await newCredit.getByRole("button", { name: "Save Credit" }).click();
  await expect(newCredit).toBeHidden();
  await expect(page.getByRole("main")).toContainText("$50.00");

  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.getByRole("button", { name: "Apply Credit" }).click();
  const apply = page.getByRole("dialog", { name: /^Apply Credit to Invoice / });
  await apply
    .getByRole("button", { name: /^Apply/ })
    .last()
    .click();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).outstanding)
    .toBe("30.00");
});

test("a new credit on the client's page counts as money received only as a prepayment", async ({
  page,
}) => {
  const client = await createClient(page);
  const received = async () =>
    (
      await api(
        page,
        "GET",
        `/api/reports/payments-collected?start=${today()}&end=${today()}&currency=USD&clients=${client.sourceId}`,
      )
    ).summaryCards[0].value;
  const dialog = page.getByRole("dialog", { name: /^New Credit for / });
  const open = async () => {
    await page.goto(`/clients/${client.sourceId}`);
    await page.getByText("Credits", { exact: true }).first().click();
    await page.getByRole("button", { name: "+ New Credit" }).click();
  };

  await open();
  await dialog.getByLabel("Amount", { exact: true }).fill("135");
  await dialog.getByRole("button", { name: "Save Credit" }).click();
  await expect(dialog.getByLabel("Credit Type")).toBeFocused();
  await dialog.getByLabel("Credit Type").selectOption("Credit Note");
  await dialog.getByLabel("Description / Notes").fill("Goodwill for late delivery");
  await dialog.getByRole("button", { name: "Save Credit" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("main")).toContainText("$135.00");
  expect(await received()).toBe(0);

  await open();
  await dialog.getByLabel("Credit Type").selectOption("Prepayment");
  await dialog.getByLabel("Amount", { exact: true }).fill("50");
  await dialog.getByRole("button", { name: "Save Credit" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("main")).toContainText("$185.00");
  expect(await received()).toBe(50);
});

test("editing a credit note shows a saved tax missing from Settings", async ({ page }) => {
  const client = await createClient(page);
  await create(page, "creditNotes", {
    clientSourceId: client.sourceId,
    lines: [{ name: "Service", qty: 1, unitCost: 40, taxName1: "Old Tax", taxPercent1: 5 }],
  });
  await page.goto("/payments");
  await page.getByRole("tab", { name: /^Credit Notes/ }).click();
  const row = page.getByRole("row", { name: client.organization });
  await row.hover();
  await row.getByTitle("Edit", { exact: true }).first().click();
  await expect(page.getByLabel("Line 1 tax", { exact: true })).toHaveValue("Old Tax:5");
});

test("Print in the credit note preview prints the credit note alone, and all of it", async ({
  page,
}) => {
  const client = await createClient(page);
  await create(page, "creditNotes", {
    clientSourceId: client.sourceId,
    // Longer than the window, so the dialog scrolls on screen.
    lines: Array.from({ length: 40 }, (_, i) => ({ name: `Refund ${i + 1}`, qty: 1, unitCost: 1 })),
  });
  await page.goto("/payments");
  await page.getByRole("tab", { name: /^Credit Notes/ }).click();
  await page.getByRole("row", { name: client.organization }).click();
  const sheet = page.getByRole("dialog", { name: /^Credit Note #/ }).locator(".ui-paper-sheet");
  await expect(sheet).toContainText("Refund 40");
  const onScreen = (await sheet.boundingBox())!;

  await page.emulateMedia({ media: "print" });
  await expect(sheet).toBeVisible();
  const printed = await sheet.evaluate((el) => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const outside: string[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const parent = n.parentElement!;
      const r = parent.getBoundingClientRect();
      // The skip link waits above the page.
      if (
        n.textContent!.trim() &&
        !el.contains(parent) &&
        r.width > 1 &&
        r.height > 1 &&
        r.bottom > 0 &&
        parent.checkVisibility({ visibilityProperty: true })
      )
        outside.push(n.textContent!.trim());
    }
    return {
      outside,
      sheetBottom: Math.floor(el.getBoundingClientRect().bottom + window.scrollY),
      pageHeight: document.documentElement.scrollHeight,
    };
  });
  expect(printed.outside).toEqual([]);
  // In a fixed or scrolling dialog the page would end before the sheet does, and cut it off.
  expect(printed.sheetBottom).toBeLessThanOrEqual(printed.pageHeight);
  expect((await sheet.boundingBox())!.width).toBeGreaterThanOrEqual(onScreen.width);
});

test("processing fees as expenses: the date can be cleared and typed again", async ({ page }) => {
  await page.goto("/settings/payment-options");
  const toggle = page.getByRole("switch", { name: /processing fee of each online payment/ });
  await toggle.click();
  const from = page.getByRole("textbox", { name: "For payments from" });
  await from.fill("");
  await page.getByRole("button", { name: "Save", exact: false }).first().click();
  await expect(page.getByText("Choose the first payment date").first()).toBeVisible();
  await from.fill("01/01/2020");
  await from.blur();
  await page.getByRole("button", { name: "Save", exact: false }).first().click();
  await expect(page.getByText(/Payment Options saved/).first()).toBeVisible();
  await page.reload();
  await expect(from).toHaveValue("01/01/2020");

  await toggle.click();
  await page.getByRole("button", { name: "Save", exact: false }).first().click();
  await expect(from).toBeHidden();
});

test("keyboard refund retries a failed load and explains a blank amount", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 125);
  await payOnline(page, browser, invoice.sourceId, "$125.00");
  await page.goto(`/invoices/${invoice.sourceId}`);
  await page.route(
    "**/api/payments/*/refund",
    (route) => route.fulfill({ status: 500, json: { error: "Unavailable" } }),
    { times: 1 },
  );
  await page.getByRole("button", { name: "Refund", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Refund Payment" });
  await dialog.getByRole("button", { name: "Retry" }).press("Enter");
  const group = dialog.getByRole("group", { name: "Refund" });
  await expect(group).toBeVisible();
  await expect(dialog).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "Refund", exact: true }).first().click();
  await group.getByRole("radio", { name: /Full Refund/ }).press("ArrowRight");
  await expect(group.getByRole("radio", { name: "Other Amount" })).toBeChecked();
  const amount = dialog.getByLabel("Amount (USD)");
  const submit = dialog.getByRole("button", { name: "Refund", exact: true });
  await amount.clear();
  await expect(amount).toHaveAccessibleDescription(/greater than zero/);
  await expect(submit).toBeDisabled();
  await amount.fill("25");
  await expect(amount).not.toHaveAttribute("aria-invalid", "true");
  await expect(submit).toBeEnabled();
});

test("the refund form says when its amounts may be old, and why a refund was refused", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  await enableStripe(page);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 125);
  await payOnline(page, browser, invoice.sourceId, "$125.00");
  await page.goto(`/invoices/${invoice.sourceId}`);
  const inProgress = "A refund of this payment is already in progress. Refresh to see it.";
  let warning: string | null = "Stripe: Stripe is unavailable";
  await page.route("**/api/payments/*/refund", async (route) => {
    if (route.request().method() === "POST")
      return route.fulfill({
        status: 409,
        json: { ok: false, error: inProgress, code: "refund_in_progress", uncertain: true },
      });
    const response = await route.fetch();
    return route.fulfill({ response, json: { ...(await response.json()), warning } });
  });
  await page.getByRole("button", { name: "Refund", exact: true }).first().click();
  const dialog = page.getByRole("dialog", { name: "Refund Payment" });
  const notice = dialog.getByRole("alert");
  await expect(notice).toContainText("These amounts may be out of date");
  await expect(notice).toContainText("Stripe is unavailable");

  // Refused: the server's own reason, and the amounts read again.
  warning = null;
  await dialog.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(page.locator(".toast-wrap")).toContainText(inProgress);
  await expect(dialog.getByText("Full Refund ($125.00)")).toBeVisible();
  await expect(notice).toBeHidden();
});

test("an other income entry's tax follows a new amount, unless it was typed by hand", async ({
  page,
}) => {
  const tax = uniq("Sales Tax");
  await create(page, "taxes", { name: tax, amount: "10" });
  for (const [recorded, saved] of [
    ["10.00", "20.00"],
    ["7.25", "7.25"],
  ]) {
    const source = uniq("Example Shop");
    const entry = await create(page, "otherIncomes", {
      sourceName: source,
      amount: "110.00",
      currencyCode: "USD",
      date: today(),
      taxes: [{ name: tax, percent: "10", amount: recorded }],
    });
    await page.goto("/payments");
    await page.getByRole("tab", { name: "Other Income" }).click();
    const row = page.getByRole("row", { name: new RegExp(source) });
    await row.hover();
    await row.getByRole("button", { name: "Edit" }).click();
    const form = page.locator(".card", { hasText: "Edit Other Income" }).last();
    await form.getByRole("textbox", { name: "Amount (USD)", exact: true }).fill("220");
    await form.getByRole("button", { name: "Save", exact: true }).click();
    await expect(form).toBeHidden();
    const { data } = await api(page, "GET", `/api/resources/otherIncomes/${entry.sourceId}`);
    expect(data.amount).toBe("220.00");
    expect(data.taxesJson[0].amount).toBe(saved);
  }
});

test("every Payments list opens sorted by date, newest first (#1382)", async ({ page }) => {
  const main = page.getByRole("main");
  const sortedBy = (name: string) =>
    expect(main.getByRole("columnheader", { name })).toHaveAttribute("aria-sort", "descending");

  const invoiceList = page.waitForRequest(
    (r) =>
      r.url().includes("/api/payments/list") &&
      r.url().includes("sort=") &&
      !r.url().includes("checkout=1"),
  );
  await page.goto("/payments");
  const invoiceUrl = new URL((await invoiceList).url());
  await sortedBy("Payment Date");
  expect(invoiceUrl.searchParams.get("sort")).toBe("date");
  expect(invoiceUrl.searchParams.get("dir")).toBe("desc");

  const checkoutList = page.waitForRequest(
    (r) =>
      r.url().includes("/api/payments/list") &&
      r.url().includes("sort=") &&
      r.url().includes("checkout=1"),
  );
  await page.getByRole("tab", { name: "Checkout Link Payments" }).click();
  const checkoutUrl = new URL((await checkoutList).url());
  await sortedBy("Payment Date");
  expect(checkoutUrl.searchParams.get("sort")).toBe("date");
  expect(checkoutUrl.searchParams.get("dir")).toBe("desc");

  const otherList = page.waitForRequest(
    (r) => r.url().includes("/api/other-income/list") && r.url().includes("sort="),
  );
  await page.getByRole("tab", { name: "Other Income" }).click();
  const otherUrl = new URL((await otherList).url());
  await sortedBy("Date");
  expect(otherUrl.searchParams.get("sort")).toBe("date");
  expect(otherUrl.searchParams.get("dir")).toBe("desc");

  const creditList = page.waitForRequest(
    (r) => r.url().includes("/api/credit-notes/list") && r.url().includes("sort="),
  );
  await page.getByRole("tab", { name: /^Credit Notes/ }).click();
  const creditUrl = new URL((await creditList).url());
  await sortedBy("Issued Date / Type");
  expect(creditUrl.searchParams.get("sort")).toBe("date_type");
  expect(creditUrl.searchParams.get("dir")).toBe("desc");
});
