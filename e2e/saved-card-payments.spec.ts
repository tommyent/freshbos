import type { Browser, Page } from "@playwright/test";
import { expectNoSeriousViolations } from "./axe-helpers";
import { api, createClient, createInvoice, expect, test, today } from "./helpers";
import { clientFromOwnAddress } from "./client-helpers";
import {
  enableStripe,
  invoiceRow,
  MOCK_STRIPE,
  mockControl,
  mockState,
  NO_MOCK_STRIPE,
  onlyPayment,
  signInToPortal,
} from "./stripe-helpers";

/**
 * A client's saved card, against the mock Stripe (e2e/stripe-helpers.ts): staff Charge Card with it
 * (and the refusal when what's due changed after the dialog opened), the client paying one invoice
 * or several with it in the client portal, refunds, and a charge left processing that Check with
 * Stripe settles.
 */
test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);

/**
 * A new client who saves a card in the client portal (Add a payment method: Checkout in setup mode).
 * Returns the client and their portal page, still signed in.
 */
async function clientWithSavedCard(page: Page, browser: Browser) {
  await enableStripe(page);
  const client = await createClient(page);
  const portal = await clientFromOwnAddress(browser);
  await signInToPortal(portal.page, client.email);
  const main = portal.page.getByRole("main");
  await expect(main).toContainText(client.organization);
  await main.getByRole("button", { name: "Add a payment method" }).click();
  await expect(portal.page.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
  await portal.page.getByRole("button", { name: "Save card" }).click();
  await expect(portal.page).toHaveURL(/\/portal/);
  await expect(main).toContainText(/ending 4242/i);
  await expect
    .poll(async () => (await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data)
    .toMatchObject({ kind: "card", last4: "4242" });
  return { client, portal };
}

async function openChargeCard(page: Page, invoiceSourceId: string) {
  await page.goto(`/invoices/${invoiceSourceId}`);
  await page.getByRole("button", { name: "More Actions" }).first().click();
  await page.getByRole("menuitem", { name: "Charge Card" }).click();
  const dialog = page.getByRole("dialog", { name: "Charge Card" });
  await expect(dialog).toContainText("4242");
  return dialog;
}

const intentsFor = async (page: Page, invoiceSourceId: string) =>
  (await mockState(page)).paymentIntents.filter(
    (pi) => pi.metadata.invoice_source_id === invoiceSourceId,
  );

test("Charge Card refuses an amount that is no longer due, and charges what's due now", async ({
  page,
  browser,
}, testInfo) => {
  const { client, portal } = await clientWithSavedCard(page, browser);
  await portal.context.close();
  const invoice = await createInvoice(page, client.sourceId, 60);

  const dialog = await openChargeCard(page, invoice.sourceId);
  await expect(dialog).toContainText("Amount ($60.00 due)");
  await expect(dialog.getByRole("radio", { name: /card on file/ })).toBeChecked();
  await expectNoSeriousViolations(page, "Charge Card dialog", testInfo, '[role="dialog"]');

  // While the dialog is open, $20.00 is paid another way.
  await api(page, "POST", "/api/resources/payments", {
    invoiceSourceId: invoice.sourceId,
    amount: 20,
    date: today(),
    type: "Check",
  });
  // The button still says $60.00: the server refuses it rather than charge whatever is due now (#829).
  await dialog.getByRole("button", { name: "Charge $60.00" }).click();
  await expect(dialog).toContainText(
    "This invoice has 40.00 USD due now. Check the amount and try again.",
  );
  await expect(dialog).toContainText("Amount ($40.00 due)");
  expect(await intentsFor(page, invoice.sourceId)).toHaveLength(0);
  expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("40.00");

  // What's due now is charged once.
  await dialog.getByRole("button", { name: "Charge $40.00" }).click();
  await expect(dialog).toBeHidden();
  await expect
    .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
    .toBe("paid");
  const charges = await intentsFor(page, invoice.sourceId);
  expect(charges.map((pi) => [pi.amount, pi.status])).toEqual([[4000, "succeeded"]]);
});

test("a client whose page shows an older amount isn't charged the new one", async ({
  page,
  browser,
}) => {
  const { client, portal } = await clientWithSavedCard(page, browser);
  const invoice = await createInvoice(page, client.sourceId, 100);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  await portal.page.goto(url);
  const main = portal.page.getByRole("main");
  const pay = portal.page.getByRole("button", { name: "Pay $100.00" });
  const payWithCard = portal.page.getByRole("button", { name: "Pay with Visa ending 4242" });
  await expect(pay).toBeVisible();

  const raise = (unitCost: number) =>
    api(page, "PUT", `/api/resources/invoices/${invoice.sourceId}`, {
      lines: [{ name: "Website review", qty: 1, unitCost }],
    });
  await raise(124);
  await payWithCard.click();
  const changed = "The amount due has changed. Check the new amount before you pay.";
  await expect(main).toContainText(changed);
  await expect(portal.page.getByRole("button", { name: "Pay $124.00" })).toBeVisible();
  // Paying on Stripe's page is refused the same way.
  await raise(130);
  await portal.page.getByRole("button", { name: "Pay $124.00" }).click();
  await expect(portal.page.getByRole("button", { name: "Pay $130.00" })).toBeVisible();
  await expect(main).toContainText(changed);
  expect(await intentsFor(page, invoice.sourceId)).toHaveLength(0);

  // In the client's account the invoice stays selected, at the new amount.
  await portal.page.goto("/portal");
  await main.getByRole("checkbox", { name: `Select invoice ${invoice.invoiceNumber}` }).check();
  await expect(main.getByRole("button", { name: "Pay $130.00" })).toBeVisible();
  await raise(140);
  await payWithCard.click();
  await expect(main).toContainText(changed);
  await expect(main.getByRole("button", { name: "Pay $140.00" })).toBeEnabled();
  expect(await intentsFor(page, invoice.sourceId)).toHaveLength(0);

  await payWithCard.click();
  await expect(main).toContainText("Thank you! $140.00 was paid with Visa ending 4242.");
  expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("140.00");
  await portal.context.close();
});

test("the client pays one invoice, then two together, with their saved card in the client portal; refunds part, then the rest", async ({
  page,
  browser,
}) => {
  const { client, portal } = await clientWithSavedCard(page, browser);
  const one = await createInvoice(page, client.sourceId, 80);
  const two = await createInvoice(page, client.sourceId, 45);
  const three = await createInvoice(page, client.sourceId, 30.5);

  const main = portal.page.getByRole("main");
  await portal.page.reload();
  const select = (n: string) => main.getByRole("checkbox", { name: `Select invoice ${n}` });
  const payWithCard = main.getByRole("button", { name: "Pay with Visa ending 4242" });

  // One invoice.
  await select(one.invoiceNumber).check();
  await payWithCard.click();
  await expect(main).toContainText("Thank you! $80.00 was paid with Visa ending 4242.");
  await expect.poll(async () => (await invoiceRow(page, one.sourceId)).paymentStatus).toBe("paid");
  expect((await onlyPayment(page, one.sourceId)).amount).toBe("80.00");

  // Two together: one charge for both, a payment on each.
  await select(two.invoiceNumber).check();
  await select(three.invoiceNumber).check();
  await expect(main).toContainText("Invoices selected: 2");
  await payWithCard.click();
  await expect(main).toContainText("Thank you! $75.50 was paid with Visa ending 4242.");
  for (const [inv, amount] of [
    [two, "45.00"],
    [three, "30.50"],
  ] as const) {
    await expect
      .poll(async () => (await invoiceRow(page, inv.sourceId)).paymentStatus)
      .toBe("paid");
    expect((await onlyPayment(page, inv.sourceId)).amount).toBe(amount);
  }
  // Two charges to the card: the first invoice's, then one for both of the others.
  const first = (await intentsFor(page, one.sourceId))[0];
  const charges = (await mockState(page)).paymentIntents.filter(
    (pi) => pi.customer === first.customer && pi.status === "succeeded",
  );
  expect(charges.map((pi) => pi.amount)).toEqual([8000, 7550]);
  await portal.context.close();

  // The owner refunds $30.00 of the first invoice's payment through Stripe, then the rest.
  await page.goto(`/invoices/${one.sourceId}`);
  await page.getByRole("button", { name: "Refund", exact: true }).first().click();
  const refund = page.getByRole("dialog", { name: "Refund Payment" });
  await expect(refund).toContainText("Charged $80.00");
  await refund.getByText("Other Amount").click();
  await refund.getByLabel("Amount (USD)").fill("30");
  await refund.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(refund).toBeHidden();
  await expect.poll(async () => (await invoiceRow(page, one.sourceId)).outstanding).toBe("30.00");
  expect((await invoiceRow(page, one.sourceId)).paymentStatus).toBe("partial");
  expect((await onlyPayment(page, one.sourceId)).amount).toBe("50.00");

  await page.getByRole("button", { name: "Refund", exact: true }).first().click();
  await expect(refund.getByText("Full Refund ($50.00)")).toBeVisible();
  await refund.getByRole("button", { name: "Refund", exact: true }).click();
  await expect(refund).toBeHidden();
  await expect.poll(async () => (await invoiceRow(page, one.sourceId)).outstanding).toBe("80.00");
  expect((await onlyPayment(page, one.sourceId)).amount).toBe("0.00");
  const [intent] = await intentsFor(page, one.sourceId);
  const refunds = (await mockState(page)).refunds.filter((r) => r.payment_intent === intent.id);
  expect(refunds.map((r) => r.amount).sort((a, b) => a - b)).toEqual([3000, 5000]);
});

test("choose a saved card on an invoice and for two together without changing the default", async ({
  page,
  browser,
}) => {
  const { client, portal } = await clientWithSavedCard(page, browser);
  const buyer = portal.page;
  const partial = { allowPartialPayments: true };
  const one = await createInvoice(page, client.sourceId, 80, partial);
  const two = await createInvoice(page, client.sourceId, 45, partial);
  const three = await createInvoice(page, client.sourceId, 30);
  await buyer.getByLabel("Make this my default").uncheck();
  await buyer.getByRole("button", { name: "Add another payment method" }).click();
  await buyer.getByRole("button", { name: "Save Mastercard" }).click();
  await expect(buyer.getByTestId("portal-saved-method")).toHaveCount(2);

  const chooseMastercard = async (amount: string) => {
    const group = buyer.getByRole("radiogroup", { name: "Saved payment methods" });
    const visa = group.getByRole("radio", { name: "Visa ending 4242" });
    await expect(visa).toBeChecked();
    await visa.press("ArrowDown");
    await expect(group.getByRole("radio", { name: "Mastercard ending 4444" })).toBeChecked();
    // Correcting a typo in the amount must not switch the card back to Visa.
    const field = buyer.getByRole("textbox", { name: /Amount to pay/ });
    await field.fill("999");
    await expect(group).toBeHidden();
    await field.fill(amount);
    await expect(group.getByRole("radio", { name: "Mastercard ending 4444" })).toBeChecked();
    const saved = buyer.getByRole("button", { name: "Pay with Mastercard ending 4444" });
    const panel = buyer.getByRole("group").filter({ has: group });
    await expect.soft(panel.getByRole("button")).toHaveText(["Pay with Mastercard ending 4444"]);
    const checkout = (await buyer.getByRole("button", { name: /^Pay \$/ }).boundingBox())!;
    const onCheckoutRow = ({ y, height }: { y: number; height: number }) =>
      y < checkout.y + checkout.height && y + height > checkout.y;
    if (onCheckoutRow((await group.boundingBox())!))
      expect(onCheckoutRow((await saved.boundingBox())!)).toBe(true);
    await saved.click();
  };
  const { url } = await api(page, "GET", `/api/invoices/${one.sourceId}/share-link`);
  await buyer.setViewportSize({ width: 1440, height: 900 });
  await buyer.goto(url);
  // On one row with the taller group, the header's own buttons keep their height.
  const height = async (name: RegExp) =>
    (await buyer.getByRole("button", { name }).boundingBox())!.height;
  await expect(buyer.getByRole("radiogroup", { name: "Saved payment methods" })).toBeVisible();
  expect(await height(/^Pay \$/)).toBe(await height(/^Pay with /));
  await buyer.setViewportSize({ width: 320, height: 800 });
  await chooseMastercard("80");
  await expect(
    buyer.getByText("Thank you! $80.00 was paid with Mastercard ending 4444."),
  ).toBeVisible();
  await buyer.setViewportSize({ width: 1440, height: 900 });
  await buyer.goto("/portal");
  await buyer.getByLabel(`Select invoice ${two.invoiceNumber}`).check();
  await buyer.getByLabel(`Select invoice ${three.invoiceNumber}`).check();
  await chooseMastercard("45");
  await expect(buyer.getByRole("main")).toContainText(
    "Thank you! $75.00 was paid with Mastercard ending 4444.",
  );
  const [first] = await intentsFor(page, one.sourceId);
  const state = await mockState(page);
  const mastercard = state.paymentMethods.find(
    (pm) => pm.customer === first.customer && pm.card?.last4 === "4444",
  );
  expect(mastercard).toBeDefined();
  expect(
    state.paymentIntents
      .filter((pi) => pi.payment_method === mastercard!.id)
      .map((pi) => pi.amount),
  ).toEqual([8000, 7500]);
  expect((await api(page, "GET", `/api/clients/${client.sourceId}/saved-card`)).data.last4).toBe(
    "4242",
  );
  await portal.context.close();
});

test("a saved-card charge left processing: Check with Stripe waits, then records it once it clears", async ({
  page,
  browser,
}) => {
  const { client, portal } = await clientWithSavedCard(page, browser);
  await portal.context.close();
  // The card the client saved: on the Stripe customer of their card-setup Checkout.
  const state = await mockState(page);
  const setup = state.checkoutSessions.find(
    (s) => s.metadata.client_source_id === client.sourceId,
  ) as { customer?: string | null } | undefined;
  const paymentMethod = state.paymentMethods.find(
    (pm) => pm.customer && pm.customer === setup?.customer,
  )!.id;
  // The card's charges stay "processing" at Stripe, like a bank debit, until the mock clears them.
  await mockControl(page, "processing", { payment_method: paymentMethod });
  try {
    const invoice = await createInvoice(page, client.sourceId, 95);
    const dialog = await openChargeCard(page, invoice.sourceId);
    await dialog.getByRole("button", { name: "Charge $95.00" }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(/\$95\.00 from .*4242 is processing/).first()).toBeVisible();
    expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("95.00");

    // Charge Card now says it's being charged, and won't charge it again.
    const again = await openChargeCard(page, invoice.sourceId);
    await expect(again.getByRole("status")).toContainText("is being charged for this invoice");
    await expect(again.getByRole("button", { name: "Charge $95.00" })).toBeDisabled();
    await again.getByRole("button", { name: "Check with Stripe" }).click();
    await expect(
      page
        .getByText("Stripe is still processing it (a bank debit clears in a few business days).")
        .first(),
    ).toBeVisible();
    expect((await invoiceRow(page, invoice.sourceId)).outstanding).toBe("95.00");

    // It clears at Stripe, but its webhook never arrives: Check with Stripe records it.
    const [intent] = await intentsFor(page, invoice.sourceId);
    expect(intent.status).toBe("processing");
    await mockControl(page, `payment_intents/${intent.id}/succeed`, { webhook: false });
    await again.getByRole("button", { name: "Check with Stripe" }).click();
    await expect(page.getByText("It went through: the payment is recorded.").first()).toBeVisible();
    await expect
      .poll(async () => (await invoiceRow(page, invoice.sourceId)).paymentStatus)
      .toBe("paid");
    expect((await onlyPayment(page, invoice.sourceId)).amount).toBe("95.00");
    await expect(again.getByText("is being charged for this invoice")).toHaveCount(0);
  } finally {
    await mockControl(page, "processing", { payment_method: paymentMethod, processing: false });
  }
});

for (const source of ["portal", "invoice", "installment"]) {
  test(`pending saved payment blocks other actions on the ${source} until Checkout or failure`, async ({
    page,
    browser,
  }) => {
    const { client, portal } = await clientWithSavedCard(page, browser);
    const invoice = await createInvoice(
      page,
      client.sourceId,
      80,
      source === "installment"
        ? {
            paymentSchedule: {
              mode: "percent",
              installments: [
                { dueDate: today(1), value: "25" },
                { dueDate: today(30), value: "75" },
              ],
            },
          }
        : { depositPercent: 25 },
    );
    const buyer = portal.page;
    if (source === "portal") {
      await buyer.reload();
      await buyer
        .getByRole("checkbox", { name: `Select invoice ${invoice.invoiceNumber}` })
        .check();
    } else {
      const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
      await buyer.goto(url);
    }
    let attempts = 0;
    let checkouts = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await buyer.route("**/api/portal/pay-saved", async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      attempts++;
      await gate;
      if (attempts === 1) return route.fulfill({ status: 500, json: { error: "Unavailable" } });
      await route.fulfill({
        json: { data: { status: "requires_authentication", amount: "80.00" } },
      });
    });
    await buyer.route("**/api/**/checkout", (route) => {
      checkouts++;
      return route.fulfill({ json: { url: "#checkout-held" } });
    });
    const saved = buyer.getByRole("button", { name: "Pay with Visa ending 4242" });
    await expect(saved).toBeVisible();
    await expect(buyer.getByRole("radiogroup", { name: "Saved payment methods" })).toHaveCount(0);
    const ordinary = buyer.getByRole("button", { name: "Pay $80.00", exact: true });
    await saved.evaluate(
      (button, other) => {
        (button as HTMLButtonElement).click();
        (other as HTMLButtonElement).click();
      },
      await ordinary.elementHandle(),
    );
    await expect.poll(() => attempts).toBe(1);
    await expect(ordinary).toBeDisabled();
    if (source !== "portal") {
      const name = source === "invoice" ? /Pay deposit/ : /Pay installment/;
      await expect(buyer.getByRole("button", { name })).toBeDisabled();
      await expect(buyer.getByRole("button", { name: /Pay in full/ })).toBeDisabled();
    }
    expect(checkouts).toBe(0);
    release();
    await expect(ordinary).toBeEnabled();
    await saved.click();
    await expect(buyer).toHaveURL(/#checkout-held$/);
    await expect(saved).toBeDisabled();
    expect(attempts).toBe(2);
    expect(checkouts).toBe(1);
    await buyer.evaluate(() =>
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })),
    );
    await expect(ordinary).toBeEnabled();
    await expect(saved).toBeEnabled();
    await ordinary.click();
    await expect.poll(() => checkouts).toBe(2);
    await portal.context.close();
  });
}
