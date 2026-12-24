import type { Page } from "@playwright/test";
import { api, createClient, createInvoice, expect, test } from "./helpers";

// #1018: the invoice page's More Actions in FreshBooks' order, no payment items on a draft, and Mark
// as Paid that records the whole balance in one click.

async function menuItems(page: Page): Promise<string[]> {
  await page.getByRole("button", { name: "More Actions" }).first().click();
  const menu = page.getByRole("menu");
  await expect(menu).toBeVisible();
  const items = (await menu.locator("button").allInnerTexts()).map((t) =>
    t.replace(/\s*↗\s*$/, "").trim(),
  );
  await page.keyboard.press("Escape");
  return items;
}

const PAYMENT_ITEMS = ["Add a Payment", "Mark as Paid", "Apply Credit", "Charge Card"];

test("a draft's More Actions has no payment items, in FreshBooks' order", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 7, { status: "draft" });
  await page.goto(`/invoices/${invoice.sourceId}`);

  const items = await menuItems(page);
  for (const item of PAYMENT_ITEMS) expect(items).not.toContain(item);
  expect(items).toEqual([
    "Print",
    "Send by Email",
    "Mark as Sent",
    "Download PDF",
    "Archive",
    "Delete",
    "Get Share Link",
    "Duplicate",
    "Assign to Project",
    "View Audit Log",
    "Make Recurring",
    "Open Client Portal View",
  ]);
  // The payments card doesn't offer them either.
  await expect(page.getByRole("main").getByRole("button", { name: "Add a Payment" })).toHaveCount(
    0,
  );
  await expect(page.getByRole("main")).toContainText("Send it, or mark it as sent");
});

test("a sent invoice: FreshBooks' items, then payments, then BosBooks' extras", async ({
  page,
}) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 7);
  await page.goto(`/invoices/${invoice.sourceId}`);

  const items = await menuItems(page);
  const order = [
    "Print",
    "Send by Email",
    "Download PDF",
    "Archive",
    "Delete",
    "Get Share Link",
    "Add a Payment",
    "Mark as Paid",
    "Apply Credit",
    "Duplicate",
    "Assign to Project",
    "View Audit Log",
    "Make Recurring",
    "Open Client Portal View",
    "Mark as Bad Debt",
  ];
  expect(items.filter((i) => order.includes(i))).toEqual(order);
  expect(items).not.toContain("Mark as Sent");
});

test("Mark as Paid records the balance in one click, once", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 7);
  const isCreate = (r: { method(): string; url(): string }) =>
    r.method() === "POST" && r.url().endsWith("/api/resources/payments");
  let posted = 0;
  page.on("requestfinished", (r) => {
    if (isCreate(r)) posted++;
  });
  const questions: string[] = [];
  // The fixture accepts every confirm; note what it asked.
  page.on("dialog", (d) => questions.push(d.message()));

  const applyCredit = page.getByRole("main").getByRole("button", { name: "Apply Credit" });
  await page.goto(`/invoices/${invoice.sourceId}`);
  await expect(applyCredit).toBeVisible();
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menu").getByRole("menuitem", { name: "Mark as Paid" }).click();
  // No Add a Payment dialog: a confirm naming the amount, the date and the method.
  await expect(page.getByRole("dialog", { name: "Add a Payment" })).toHaveCount(0);
  await expect.poll(() => questions.length).toBe(1);
  expect(questions[0]).toContain("$7.00");
  expect(questions[0]).toContain("Bank Transfer");
  await expect
    .poll(async () => (await api(page, "GET", `/api/resources/invoices/${invoice.sourceId}`)).data)
    .toMatchObject({ outstanding: "0.00", paymentStatus: "paid" });
  expect(posted).toBe(1);
  const { data: payments } = await api(
    page,
    "GET",
    `/api/resources/payments?invoiceSourceId=${invoice.sourceId}`,
  );
  const mine = (
    payments as Array<{ invoiceSourceId: string; amount: string; type: string }>
  ).filter((p) => p.invoiceSourceId === invoice.sourceId);
  expect(mine).toHaveLength(1);
  expect(mine[0]).toMatchObject({ amount: "7.00", type: "Bank Transfer" });

  // Paid: Mark as Paid and Apply Credit are gone, Add a Payment stays (an overpayment becomes credit).
  await page.reload();
  const items = await menuItems(page);
  expect(items).not.toContain("Mark as Paid");
  expect(items).not.toContain("Apply Credit");
  expect(items).toContain("Add a Payment");
  await expect(applyCredit).toHaveCount(0);
});

test("the API refuses a payment on a draft", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 7, { status: "draft" });
  const res = await api(
    page,
    "POST",
    "/api/resources/payments",
    { invoiceSourceId: invoice.sourceId, amount: "7.00", type: "Check" },
    { expectStatus: 409 },
  );
  expect(res.error).toContain("Send or mark the invoice as sent first");
});
