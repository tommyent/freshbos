import type { Locator } from "@playwright/test";
import { createClient, createInvoice, expect, test } from "./helpers";

/**
 * A chart's hover tooltip floats beside the pointer: it covers neither the pointer nor the page's
 * flow. Opened in the flow, it pushed the hovered bar from under a still pointer, closed, and
 * reopened in a loop that shook every card below.
 */
test("dashboard chart tooltips stay open beside a still pointer and move no card", async ({
  page,
}) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 400);
  await page.goto("/");
  // Every card loaded, so only a hover can move one.
  await page.waitForLoadState("networkidle");
  const card = (name: string) => page.getByRole("region", { name });
  const pl = card("Profit and Loss");
  const re = card("Revenue and Expenses");
  // [chart, what the pointer rests on, how far down it, its tooltip, the card below]
  const charts: Array<[string, Locator, number, Locator, Locator]> = [
    [
      "Outstanding Invoices",
      card("Outstanding Invoices").locator(".dash-outstanding-bar [style*='height: 100%']").first(),
      0.5,
      page.getByRole("tooltip"),
      card("Bank Connections"),
    ],
    // Near the top of the last column, where a tooltip pinned to the corner used to sit.
    [
      "Profit and Loss",
      pl.getByRole("img").locator("g").last(),
      0.1,
      pl.getByText("Net Profit:").locator(".."),
      re,
    ],
    [
      "Revenue and Expenses",
      re.locator("[data-month]").last(),
      0.5,
      re.getByText("Received:").locator(".."),
      card("Revenue Streams"),
    ],
  ];
  for (const [chart, target, down, tooltip, below] of charts) {
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox();
    const top = (await below.boundingBox())?.y;
    if (!box || top === undefined) throw new Error(`${chart} not laid out`);
    const x = box.x + box.width / 2;
    const y = box.y + box.height * down;
    await page.mouse.move(x, y);
    for (let i = 0; i < 5; i++) {
      await page.waitForTimeout(200);
      expect(await tooltip.isVisible(), `${chart} tooltip open`).toBe(true);
      expect((await below.boundingBox())?.y, `the card below ${chart} stays put`).toBe(top);
    }
    const tip = await tooltip.boundingBox();
    const covered =
      tip && x > tip.x && x < tip.x + tip.width && y > tip.y && y < tip.y + tip.height;
    expect(covered, `${chart} tooltip beside the pointer`).toBe(false);
    await page.mouse.move(0, 0);
  }
});

test("one switch turns the Profit and Loss card to cash, and its report link follows", async ({
  page,
}) => {
  await page.goto("/");
  const card = page.getByRole("region", { name: "Profit and Loss" });
  const accrual = card.getByRole("tab", { name: "Accrual" });
  const cash = card.getByRole("tab", { name: "Cash" });
  // The report link and the total both open the report on the method the card shows.
  const links = card.getByRole("link");
  await expect(accrual).toHaveAttribute("aria-selected", "true");
  await expect(card.getByText("Total Profit (Accrual)")).toBeVisible();
  await expect(card.locator("a[href*='method=accrual']")).toHaveCount(2);
  await expect(links).toHaveCount(2);

  await cash.click();
  await expect(cash).toHaveAttribute("aria-selected", "true");
  await expect(card.getByText("Total Profit (Cash)")).toBeVisible();
  await expect(card.locator("a[href*='method=cash']")).toHaveCount(2);
  await expect(links).toHaveCount(2);
});
