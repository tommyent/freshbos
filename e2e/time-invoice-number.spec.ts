import { api, create, createClient, expect, test, today, uniq } from "./helpers";

// An invoice's id isn't its number (a FreshBooks import keeps FreshBooks' ids).
test("All shows a billed entry's invoice number, and the link opens the invoice", async ({
  page,
}) => {
  const client = await createClient(page);
  const note = uniq("Billed work");
  const entry = await create(page, "timeEntries", {
    clientSourceId: client.sourceId,
    note,
    duration: 3600,
    billable: true,
    isLogged: true,
    startedAt: `${today()}T12:00:00`,
  });
  const invoice = (
    await api(
      page,
      "POST",
      `/api/resources/timeEntries/${entry.sourceId}/actions/generate_invoice`,
      { rate: 100 },
    )
  ).data;
  expect(invoice.invoiceNumber).not.toBe(invoice.sourceId);

  const row = page.getByRole("row").filter({ hasText: note });
  const link = row.getByRole("button", { name: `#${invoice.invoiceNumber}`, exact: true });
  const showEntry = async () => {
    await page.goto("/time-tracking");
    await page.getByRole("tab", { name: "All" }).click();
    await page.getByPlaceholder("Search note, client, or project").fill(note);
  };

  await showEntry();
  await link.press("Enter");
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));

  // With the pointer on the row, its Edit and Delete buttons show: they must not cover the link.
  await showEntry();
  await row.hover();
  await link.click();
  await expect(page).toHaveURL(new RegExp(`/invoices/${invoice.sourceId}$`));
});
