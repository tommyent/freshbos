import { createClient, createInvoice, expect, test } from "./helpers";

/** The green main button is as tall as the outlined buttons beside it. */
test("the buttons in a page's header are the same height", async ({ page }) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 400);
  // [page, the green button, one beside it]
  const headers: Array<[string, string, string]> = [
    ["/invoices", "New Invoice", "More Actions"],
    ["/invoices/new", "Send To...", "Cancel"],
    [`/invoices/${invoice.sourceId}`, "Edit", "Send..."],
    ["/settings/time-tracking", "Save Changes", "Cancel"],
  ];
  for (const [path, main, other] of headers) {
    await page.goto(path);
    const heightOf = async (name: string) => {
      const button = page.locator("main .btn", { hasText: name }).first();
      await expect(button, `${name} on ${path}`).toBeVisible();
      return (await button.boundingBox())?.height;
    };
    expect(await heightOf(main), `${main} beside ${other} on ${path}`).toBe(await heightOf(other));
  }
});
