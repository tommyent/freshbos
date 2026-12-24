import AxeBuilder from "@axe-core/playwright";
import type { Page, TestInfo } from "@playwright/test";
import { expectNoSeriousViolations } from "./axe-helpers";
import { api, create, createClient, createInvoice, expect, test, today, uniq } from "./helpers";

const TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const FAILING_IMPACTS = new Set(["serious", "critical"]);

async function expectDarkA11yClean(page: Page, label: string, testInfo: TestInfo) {
  await page.waitForLoadState("networkidle").catch(() => {});
  const results = await new AxeBuilder({ page }).withTags(TAGS).analyze();
  const describe = (v: (typeof results.violations)[number]) =>
    `${v.impact} ${v.id}: ${v.help}\n${v.nodes
      .slice(0, 5)
      .map((n) => `    ${n.target.join(" ")}  ${n.failureSummary?.split("\n").join(" ") ?? ""}`)
      .join("\n")}`;
  const failing = results.violations.filter((v) => FAILING_IMPACTS.has(v.impact ?? ""));
  const other = results.violations.filter((v) => !FAILING_IMPACTS.has(v.impact ?? ""));
  if (other.length) {
    await testInfo.attach(`axe dark ${label} (moderate)`, {
      body: other.map(describe).join("\n"),
      contentType: "text/plain",
    });
  }
  expect.soft(failing.map(describe), `dark mode ${label} (${page.url()})`).toEqual([]);
}

test("dark theme follows system preference, persists manual overrides, keeps paper sheets light, and passes WCAG 2.2 AA", async ({
  page,
}, testInfo) => {
  test.setTimeout(180_000);
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 450);

  await page.emulateMedia({ colorScheme: "dark" });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();

  const systemMeta = await page.locator('meta[name="color-scheme"]').getAttribute("content");
  expect(systemMeta).toBe("light dark");

  const darkBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(darkBg).toBe("rgb(17, 19, 22)");

  await page.emulateMedia({ colorScheme: "light" });
  const lightBg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  expect(lightBg).toBe("rgb(250, 251, 252)");

  const accountBtn = page.getByRole("button", { name: /account menu/i });
  await accountBtn.click();
  await page.getByRole("radio", { name: "Dark" }).click();

  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
  expect(await page.evaluate(() => localStorage.getItem("color-scheme"))).toBe("dark");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(17, 19, 22)",
  );

  await page.reload();
  await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(17, 19, 22)",
  );

  const pages = [
    "/",
    "/invoices",
    `/invoices/${invoice.sourceId}`,
    `/invoices/${invoice.sourceId}/edit`,
    "/estimates",
    "/clients",
    "/payments",
    "/expenses",
    "/projects",
    "/time-tracking",
    "/accounting",
    "/reports",
    "/reports/profit-loss",
    "/bills",
    "/vendors",
    "/banking",
    "/items",
    "/team-members",
    "/settings",
    "/settings/business",
    "/settings/payments",
  ];

  for (const path of pages) {
    await page.goto(path);
    await expect(page.getByRole("heading", { level: 1 }).first(), path).toBeVisible();
    await expectDarkA11yClean(page, path, testInfo);
  }

  await page.goto("/reports/profit-loss");
  await page.getByRole("button", { name: "Report Settings" }).click();
  await expect(page.getByRole("dialog", { name: "Report Settings" })).toBeVisible();
  await expectDarkA11yClean(page, "Report Settings panel", testInfo);

  await page.goto(`/invoices/${invoice.sourceId}`);
  const paperBg = await page
    .locator(".ui-paper-sheet")
    .first()
    .evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(paperBg).toBe("rgb(255, 255, 255)");

  await page.getByRole("button", { name: /account menu/i }).click();
  await expectDarkA11yClean(page, "account menu", testInfo);
  await page.getByRole("button", { name: /your account/i }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await expectDarkA11yClean(page, "your account modal", testInfo);
  await page.getByRole("button", { name: /close/i }).first().click();

  await page.getByRole("button", { name: /account menu/i }).click();
  await page.getByRole("radio", { name: "System" }).click();
  expect(await page.evaluate(() => localStorage.getItem("color-scheme"))).toBeNull();
  expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe(
    "light dark",
  );
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
    "rgb(250, 251, 252)",
  );
});

test("login screen renders dark theme and passes WCAG 2.2 AA", async ({ browser }, testInfo) => {
  const context = await browser.newContext({
    colorScheme: "dark",
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  try {
    await page.goto("/login");
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    const bg = await page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    expect(bg).toBe("rgb(17, 19, 22)");
    await expectDarkA11yClean(page, "/login", testInfo);
  } finally {
    await context.close();
  }
});

test("the inline theme script carries the page's CSP nonce and runs on its own", async ({
  browser,
  request,
}) => {
  // The server sends a nonce-based CSP (src/server/document-headers.ts): the inline script in the
  // head that applies a saved theme before first paint must carry that page's nonce, or it's blocked.
  const res = await request.get("/login");
  const csp = res.headers()["content-security-policy"] ?? "";
  const nonce = /'nonce-([^']+)'/.exec(csp)?.[1];
  expect(nonce, `CSP: ${csp}`).toBeTruthy();
  const html = await res.text();
  const themeScript =
    /<script\b[^>]*>[^<]*localStorage\.getItem\("color-scheme"\)[^<]*<\/script>/.exec(html)?.[0];
  expect(themeScript, "the theme script is in the page").toBeTruthy();
  expect(themeScript).toContain(`nonce="${nonce}"`);

  // In the browser, with the app's own scripts blocked, the inline script alone applies a saved
  // Dark theme, and nothing on the page is refused by the CSP.
  const context = await browser.newContext({
    colorScheme: "light",
    storageState: { cookies: [], origins: [] },
  });
  const page = await context.newPage();
  try {
    await page.addInitScript(() => {
      localStorage.setItem("color-scheme", "dark");
      const w = window as unknown as { cspViolations: string[] };
      w.cspViolations = [];
      document.addEventListener("securitypolicyviolation", (e) =>
        w.cspViolations.push(`${e.violatedDirective} ${e.blockedURI}`),
      );
    });
    await page.route(/\/assets\/.*\.js(\?.*)?$/, (route) => route.abort());
    await page.goto("/login");
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("dark");
    expect(await page.locator('meta[name="color-scheme"]').getAttribute("content")).toBe("dark");
    expect(
      await page.evaluate(() => (window as unknown as { cspViolations: string[] }).cspViolations),
    ).toEqual([]);
  } finally {
    await context.close();
  }
});

test("public invoice page follows dark mode with the invoice itself on white paper", async ({
  page,
  browser,
}, testInfo) => {
  const client = await createClient(page);
  const invoice = await createInvoice(page, client.sourceId, 120);
  const { url } = await api(page, "GET", `/api/invoices/${invoice.sourceId}/share-link`);
  const context = await browser.newContext({
    colorScheme: "dark",
    storageState: { cookies: [], origins: [] },
  });
  const clientPage = await context.newPage();
  try {
    await clientPage.goto(url);
    const paper = clientPage.locator(".ui-paper-sheet").first();
    await expect(paper).toBeVisible();
    expect(await paper.evaluate((el) => getComputedStyle(el).backgroundColor)).toBe(
      "rgb(255, 255, 255)",
    );
    expect(await clientPage.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(
      "rgb(17, 19, 22)",
    );
    await expectDarkA11yClean(clientPage, "public invoice", testInfo);
    // Printed, it's all light again.
    await clientPage.emulateMedia({ media: "print" });
    expect(
      await clientPage.evaluate(() => getComputedStyle(document.documentElement).colorScheme),
    ).toBe("light");
  } finally {
    await context.close();
  }
});

for (const scheme of ["light", "dark"] as const) {
  test(`${scheme} theme: links in a sentence stand out, and green text can be read`, async ({
    page,
  }) => {
    await page.emulateMedia({ colorScheme: scheme });
    for (const [path, name] of [
      ["/settings/import", "Read the import guide"],
      ["/settings/import", "FreshBooks developer page"],
      ["/settings/backups", "How to set it up and restore"],
      ["/settings/webhooks", "Webhooks guide"],
    ]) {
      await page.goto(path);
      const link = page.getByRole("main").getByRole("link", { name }).first();
      await expect(link).toBeVisible();
      const [color, around] = await link.evaluate((a) => [
        getComputedStyle(a).color,
        getComputedStyle(a.parentElement!).color,
      ]);
      expect.soft(color, `${name} has a color of its own`).not.toBe(around);
    }

    // The note under a stored receipt, on light green.
    const { sourceId } = await create(page, "expenses", {
      vendor: uniq("Harbor Print Shop"),
      amount: 48.6,
      date: today(),
    });
    await page.goto(`/expenses/${sourceId}`);
    const dialog = page.getByRole("dialog");
    await dialog.locator('input[type="file"]').setInputFiles({
      name: "receipt.png",
      mimeType: "image/png",
      buffer: await page.screenshot(),
    });
    await expect(dialog.getByText("Verified Local Receipt Binary")).toBeVisible();
    // axe skips this box, so the contrast is measured here (WCAG's formula).
    const ratios = await dialog
      .getByText("Verified Local Receipt Binary")
      .locator("xpath=..")
      .evaluate((note) => {
        const ctx = document
          .createElement("canvas")
          .getContext("2d", { willReadFrequently: true })!;
        const paint = (color: string, alpha = 1) => {
          ctx.globalAlpha = alpha;
          ctx.fillStyle = color;
          ctx.fillRect(0, 0, 1, 1);
        };
        const luminance = () => {
          const [r, g, b] = [...ctx.getImageData(0, 0, 1, 1).data].map((v) =>
            v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4,
          );
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        return [...note.children].map((line) => {
          const style = getComputedStyle(line);
          paint(getComputedStyle(document.body).backgroundColor);
          paint(getComputedStyle(note).backgroundColor);
          const back = luminance();
          paint(style.color, Number(style.opacity));
          const text = luminance();
          return (Math.max(back, text) + 0.05) / (Math.min(back, text) + 0.05);
        });
      });
    expect(ratios).toHaveLength(3);
    expect(Math.min(...ratios), `contrast ${ratios.join(", ")}`).toBeGreaterThanOrEqual(4.5);
  });
}

test("every section of an editor's settings sidebar is readable in dark mode", async ({
  page,
}, testInfo) => {
  const invoice = await createInvoice(page, (await createClient(page)).sourceId, 450, {
    createDate: today(-120),
    dueDate: today(-90),
  });
  await page.emulateMedia({ colorScheme: "dark" });
  const panel = page.locator(".ui-settings-panel");
  const open = (title: string) => panel.locator(".ui-settings-item", { hasText: title }).click();
  const check = (label: string) =>
    expectNoSeriousViolations(page, label, testInfo, ".ui-settings-panel");

  await page.goto(`/invoices/${invoice.sourceId}/edit`);
  // The style section starts open.
  await expect(panel.getByText("Template Style")).toBeVisible();
  await check("invoice: Customize Invoice Style");
  await open("Currency");
  await check("invoice: Currency");
  await open("Payment Reminders");
  await panel.getByText("Reminder 1", { exact: true }).click();
  // A text box outside a Field: room above its text, and it can't be dragged wider than the panel.
  const message = panel.getByLabel("Reminder 1: personal message");
  await expect(message).toHaveCSS("padding-top", "10px");
  await expect(message).toHaveCSS("resize", "vertical");
  await check("invoice: Payment Reminders");

  // A late fee whose date has passed also shows its warning.
  await open("Late Fees");
  await panel.getByText("Charge a late fee").click();
  await panel.getByLabel("Late fee %", { exact: true }).fill("5");
  await expect(panel.getByRole("alert")).toContainText("has already passed");
  await check("invoice: Late Fees");

  await page.goto("/estimates/new");
  await open("Currency");
  await check("estimate: Currency");
});
