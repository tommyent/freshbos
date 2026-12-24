import { api, create, createClient, createInvoice, expect, test } from "./helpers";

// A pasted link: one long word with nowhere to break.
const LINK = `https://example.com/files/${"0123456789abcdef".repeat(16)}?END`;

for (const kind of ["invoice", "estimate"] as const) {
  test(`a long link in a line description or the notes wraps inside the ${kind} page`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1440, height: 900 });
    const client = await createClient(page);
    const doc = await create(page, `${kind}s`, {
      clientSourceId: client.sourceId,
      lines: [{ name: "Link", description: LINK, qty: 1, unitCost: 10 }],
      notes: LINK,
    });
    await page.goto(`/${kind}s/${doc.sourceId}`);
    const desc = page.locator(".ui-paper-line-desc");
    await expect(desc).toHaveText(LINK);
    const sheet = (await page.locator(".ui-paper-sheet").boundingBox())!;
    const notes = page.locator(".ui-paper-footer-text");
    await expect(notes).toHaveText(LINK);
    for (const text of [desc, notes]) {
      // The text's own edge: a block's box stays put when its text runs out of it.
      const right = await text.evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().right;
      });
      expect(right).toBeLessThanOrEqual(sheet.x + sheet.width);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  });

  test(`Print on the ${kind} page prints the ${kind} alone, not the open menu or the page around it`, async ({
    page,
  }) => {
    const client = await createClient(page);
    const doc = await create(page, `${kind}s`, {
      clientSourceId: client.sourceId,
      lines: [{ name: "Consulting", qty: 1, unitCost: 10 }],
    });
    await page.goto(`/${kind}s/${doc.sourceId}`);
    await expect(page.getByRole("heading", { name: "Client conversation" })).toBeVisible();
    // Print runs from More Actions, so the menu is still open when the browser takes the page.
    await page.getByRole("button", { name: "More Actions" }).click();
    await expect(page.getByRole("menu")).toBeVisible();
    // A save toast on screen must not appear on paper (#1088).
    await page.evaluate(() => {
      window.dispatchEvent(
        new CustomEvent("bosbooks:toast", { detail: { msg: "Saved just now", kind: "success" } }),
      );
    });
    await expect(page.locator(".toast-wrap .toast")).toBeVisible();
    await page.emulateMedia({ media: "print" });
    await expect(page.locator(".ui-paper-sheet")).toBeVisible();
    await expect(page.locator(".toast-wrap")).toBeHidden();
    const printStyles = await page.evaluate(() => {
      const toastWrap = document.querySelector(".toast-wrap")!;
      const totals = document.querySelector(".ui-paper-totals-wrap")!;
      const sheet = document.querySelector(".ui-paper-sheet")!;
      const sheetStyle = getComputedStyle(sheet);
      return {
        toastDisplay: getComputedStyle(toastWrap).display,
        totalsBreakInside: getComputedStyle(totals).breakInside,
        sheetPaddingTop: Number.parseFloat(sheetStyle.paddingTop),
        sheetPaddingLeft: Number.parseFloat(sheetStyle.paddingLeft),
      };
    });
    expect(printStyles.toastDisplay).toBe("none");
    expect(printStyles.totalsBreakInside).toBe("avoid");
    expect(printStyles.sheetPaddingTop).toBeLessThan(48);
    expect(printStyles.sheetPaddingLeft).toBeLessThan(56);
    // The gap below the sheet on screen would print a blank last page.
    await expect(page.locator(".doc-main > :has(.ui-paper-sheet)")).toHaveCSS(
      "margin-bottom",
      "0px",
    );
    // Every text that would print is the document's own (the skip link waits above the page).
    const outside = await page.evaluate(() => {
      const sheet = document.querySelector(".ui-paper-sheet")!;
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
      const out: string[] = [];
      for (let n = walker.nextNode(); n; n = walker.nextNode()) {
        const el = n.parentElement!;
        const r = el.getBoundingClientRect();
        if (
          n.textContent!.trim() &&
          !sheet.contains(el) &&
          r.width > 1 &&
          r.height > 1 &&
          r.bottom > 0 &&
          el.checkVisibility({ visibilityProperty: true })
        )
          out.push(n.textContent!.trim());
      }
      return out;
    });
    expect(outside).toEqual([]);
  });
}

test("a printed line item starts on the page where a long description fits only in part", async ({
  page,
}) => {
  const client = await createClient(page);
  const doc = await createInvoice(page, client.sourceId, 10, {
    lines: [{ name: "Long", description: "Work\n".repeat(30), qty: 1, unitCost: 10 }],
  });
  await page.goto(`/invoices/${doc.sourceId}`);
  await expect(page.locator(".ui-paper-line-desc")).toBeVisible();
  await page.emulateMedia({ media: "print" });
  // Columns break content where pages do, and can be measured: end the first halfway down the
  // description, then between its first two lines, which stay together.
  const nameColumns = await page.locator(".doc-view").evaluate((view) => {
    const name = view.querySelector(".ui-paper-line-title")!;
    const { left, top, width } = view.getBoundingClientRect();
    const desc = view.querySelector(".ui-paper-line-desc")!.getBoundingClientRect();
    view.style.columns = `${width}px`;
    view.style.columnGap = "0";
    view.style.columnFill = "auto";
    return [15, 1.5].map((lines) => {
      view.style.height = `${desc.top - top + (desc.height / 30) * lines}px`;
      return Math.round((name.getBoundingClientRect().left - left) / width);
    });
  });
  // The item starts in the first column, but never with its name alone.
  expect(nameColumns).toEqual([0, 1]);
});

test("a long link wraps inside the printable HTML used by row and bulk Print", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const client = await createClient(page);
  const doc = await create(page, "invoices", {
    clientSourceId: client.sourceId,
    lines: [{ name: LINK, description: LINK, qty: 1, unitCost: 10 }],
    notes: LINK,
    terms: LINK,
  });
  for (const url of [
    `/api/invoices/${doc.sourceId}/pdf?print=1`,
    `/api/invoices/print?ids=${doc.sourceId}&print=1`,
  ]) {
    await page.goto(url);
    const paper = (await page.locator(".paper").first().boundingBox())!;
    // The client's email, the line's name and description, the notes and the terms.
    const texts = page.locator(".line-name, .line-desc, .footer-text");
    await expect(texts).toHaveCount(5);
    for (let i = 0; i < 5; i++) {
      const right = await texts.nth(i).evaluate((el) => {
        const range = document.createRange();
        range.selectNodeContents(el);
        return range.getBoundingClientRect().right;
      });
      expect(right, url).toBeLessThanOrEqual(paper.x + paper.width);
    }
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
      url,
    ).toBe(true);
  }
});

test("a printed statement's narrow columns keep their words whole", async ({ page }) => {
  const client = await create(page, "clients", { organization: "Acme Client", language: "hr" });
  const invoice = await createInvoice(page, client.sourceId, 12345);
  await create(page, "payments", { invoiceSourceId: invoice.sourceId, amount: 12345 });
  // About a Letter or A4 page's width inside its margins.
  await page.setViewportSize({ width: 700, height: 900 });
  await page.goto(`/api/clients/${client.sourceId}/statement`);
  const cells = page.locator(".line-name, .line-desc");
  await expect(cells.filter({ hasText: "Primijenjeno" }).first()).toBeVisible();
  const split = await cells.evaluateAll((els) =>
    els.flatMap((el) => {
      const text = el.firstChild as Text | null;
      return [...(text?.data ?? "").matchAll(/\S+/g)]
        .filter((m) => {
          const range = document.createRange();
          range.setStart(text!, m.index);
          range.setEnd(text!, m.index + m[0].length);
          return range.getClientRects().length > 1;
        })
        .map((m) => m[0]);
    }),
  );
  expect(split).toEqual([]);
});

test("a long link in invoice terms wraps inside the client portal page", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const doc = await create(page, "invoices", {
    clientSourceId: client.sourceId,
    lines: [{ name: "Consulting", qty: 1, unitCost: 10 }],
    terms: LINK,
  });
  const { url } = await api<{ url: string }>(
    page,
    "GET",
    `/api/invoices/${doc.sourceId}/share-link`,
  );
  const context = await browser.newContext();
  try {
    const portal = await context.newPage();
    await portal.setViewportSize({ width: 1440, height: 900 });
    await portal.goto(url);
    await expect(portal.locator(".ui-paper-sheet")).toBeVisible();
    expect(
      await portal.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    ).toBe(true);
  } finally {
    await context.close();
  }
});

test("a banner uploaded in Settings shows under Modern's band, with the details beside the lines", async ({
  page,
  browser,
}) => {
  const client = await createClient(page);
  const doc = await create(page, "invoices", {
    clientSourceId: client.sourceId,
    lines: [{ name: "Consulting", qty: 1, unitCost: 10 }],
    templateStyle: "band",
    styleOverride: true,
  });
  const { url } = await api<{ url: string }>(
    page,
    "GET",
    `/api/invoices/${doc.sourceId}/share-link`,
  );
  await page.goto("/settings/brand");
  await page.getByRole("button", { name: "Modern", exact: true }).click();
  await page.getByLabel("Banner file").setInputFiles({
    name: "banner.png",
    mimeType: "image/png",
    buffer: Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
      "base64",
    ),
  });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await expect(page.getByText("Banner updated")).toBeVisible();
    const portal = await context.newPage();
    await portal.goto(url);
    const box = async (selector: string) => (await portal.locator(selector).first().boundingBox())!;
    await expect(portal.locator(".ui-paper-banner")).toBeVisible();
    const [sheet, band, banner, lines, details] = [
      await box(".ui-paper-sheet"),
      await box(".ui-paper-top"),
      await box(".ui-paper-banner"),
      await box(".ui-paper-lines-table"),
      await box(".ui-paper-meta-grid"),
    ];
    expect(banner.y).toBeCloseTo(band.y + band.height, 0);
    expect(Math.abs(banner.width - sheet.width)).toBeLessThanOrEqual(2);
    expect(lines.y).toBeGreaterThan(banner.y + banner.height);
    expect(details.x).toBeGreaterThanOrEqual(lines.x + lines.width);
  } finally {
    await context.close();
    await api(page, "PUT", "/api/settings/business", { bannerFileSourceId: "" });
  }
});
