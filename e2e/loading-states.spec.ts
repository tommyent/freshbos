import { readFileSync } from "node:fs";
import type { Locator, Page, Route } from "@playwright/test";
import { api, create, expect, test, uniq } from "./helpers";

/**
 * "Nothing here" is only said once the answer is in: while a list loads, or after it failed to, the
 * page says that instead.
 */

type Answer = { status?: number; json: unknown };
const FAILED: Answer = { status: 500, json: { error: "Unavailable" } };
const EMPTY: Answer = { json: { data: [] } };

/** Holds the page's GETs of `path` until answer() is called, then gives them all that answer. */
async function holdGet(page: Page, path: string) {
  let current: Answer | null = null;
  const held: Route[] = [];
  await page.route(
    (url) => url.pathname === path,
    async (route) => {
      if (route.request().method() !== "GET") await route.fallback();
      else if (current) await route.fulfill(current);
      else held.push(route);
    },
  );
  return {
    answer: async (next: Answer) => {
      current = next;
      for (const route of held.splice(0)) await route.fulfill(next);
    },
    hold: () => {
      current = null;
    },
    /** How many requests are waiting for an answer. */
    waiting: () => held.length,
  };
}

/** Loading, then failed with Retry, then (retried) really empty: `empty` shows only in the last. */
async function expectThreeStates(
  area: Locator,
  gate: Awaited<ReturnType<typeof holdGet>>,
  { failed, empty, answer = EMPTY }: { failed: string; empty: string; answer?: Answer },
) {
  await expect(area.getByText("Loading…")).toBeVisible();
  await expect(area.getByText(empty)).toHaveCount(0);

  await gate.answer(FAILED);
  await expect(area.getByText(failed)).toBeVisible();
  await expect(area.getByText(empty)).toHaveCount(0);

  await gate.answer(answer);
  await area.getByRole("button", { name: "Retry" }).click();
  await expect(area.getByText(empty)).toBeVisible();
  await expect(area.getByText(failed)).toHaveCount(0);
  await expect(area.getByText("Loading…")).toHaveCount(0);
}

const SERVICES = "/api/resources/services";

test.describe("services checklist", () => {
  const states = {
    failed: "Couldn't load services.",
    empty: "No services yet. Add them under Items & Services.",
  };

  test("Settings → Time Tracking", async ({ page }) => {
    const services = await holdGet(page, SERVICES);
    await page.goto("/settings/time-tracking");
    const list = page.getByRole("group", { name: "Default services for new projects" });
    await expectThreeStates(list, services, states);
  });

  test("New Project and Edit Project", async ({ page }) => {
    const project = await create(page, "projects", {
      title: uniq("Loading services"),
      projectType: "hourly_rate",
    });
    for (const path of ["/projects/new", `/projects/${project.sourceId}/edit`]) {
      const services = await holdGet(page, SERVICES);
      await page.goto(path);
      await expectThreeStates(page.getByRole("group", { name: "Services" }), services, states);
      await page.unrouteAll();
    }
  });
});

test.describe("off-site backups", () => {
  const OFFSITE = "/api/backups/offsite";
  const NOT_SET_UP = {
    config: null,
    configured: false,
    googleOAuthConfigured: true,
    googleEncryptionReady: true,
    googleRedirectUri: "https://example.com/callback",
    minPassphraseLength: 12,
  };
  const DRIVE = {
    ...NOT_SET_UP,
    configured: true,
    config: {
      enabled: true,
      provider: "google_drive",
      endpoint: "",
      region: "auto",
      bucket: "",
      pathPrefix: "",
      accessKeyId: "",
      googleFolderName: "Example Backups",
      googleAccountEmail: "jane@example.com",
      googleConnected: true,
      googleRefreshTokenReadable: true,
      passphraseSet: true,
      secretAccessKeyReadable: true,
      passphraseReadable: true,
      schedule: "daily",
      keepCopies: 14,
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
  };
  const sectionOf = (page: Page) =>
    page.locator("section").filter({
      has: page.getByRole("heading", { name: "Off-site backups" }),
    });

  test("not set up: says so once that is known", async ({ page }) => {
    const settings = await holdGet(page, OFFSITE);
    await page.goto("/settings/backups");
    const section = sectionOf(page);
    const empty = "Off-site backups aren't set up. Nothing is copied off-site yet.";
    await expectThreeStates(section, settings, {
      failed: "Couldn't load off-site backups.",
      empty,
      answer: { json: NOT_SET_UP },
    });
    // Still the default for the first save.
    await expect(section.getByRole("checkbox", { name: "Back up automatically" })).toBeChecked();
    await section.getByRole("radio", { name: "Google Drive" }).click();
    await expect(section.getByRole("button", { name: "Connect Google Drive" })).toBeVisible();
    await expect(section.getByText(empty)).toBeVisible();
  });

  test("Google Drive: no other destination, and no Connect, before it's known", async ({
    page,
  }) => {
    await page.route("**/api/backups/offsite/list", (route) =>
      route.fulfill({ json: { backups: [] } }),
    );
    const settings = await holdGet(page, OFFSITE);
    await page.goto("/settings/backups");
    const section = sectionOf(page);
    await expect(section.getByText("Loading…")).toBeVisible();
    await expect(section.getByRole("radio")).toHaveCount(0);
    await expect(section.getByRole("button", { name: "Save off-site backups" })).toHaveCount(0);

    await settings.answer(FAILED);
    await expect(section.getByText("Couldn't load off-site backups.")).toBeVisible();
    await expect(section.getByRole("radio")).toHaveCount(0);

    await settings.answer({ json: DRIVE });
    await section.getByRole("button", { name: "Retry" }).click();
    await expect(section.getByRole("radio", { name: "Google Drive" })).toBeChecked();
    await expect(section.getByText("Connected to Google Drive")).toBeVisible();
    await expect(section.getByText("aren't set up")).toHaveCount(0);
  });

  test("Google Drive: the first save turns automatic backups on; a reconnect keeps them off", async ({
    page,
  }) => {
    await page.route("**/api/backups/offsite/list", (route) =>
      route.fulfill({ json: { backups: [] } }),
    );
    const settings = await holdGet(page, OFFSITE);
    const auto = sectionOf(page).getByRole("checkbox", { name: "Back up automatically" });
    // Connecting saves it as off (google-drive.test.ts).
    const off = { ...DRIVE.config, enabled: false };
    await settings.answer({
      json: { ...DRIVE, configured: false, config: { ...off, passphraseSet: false } },
    });
    await page.goto("/settings/backups?google=connected");
    // The empty form is checked too: wait until it's filled from the settings.
    await expect(sectionOf(page).getByRole("radio", { name: "Google Drive" })).toBeChecked();
    await expect(auto).toBeChecked();

    await settings.answer({ json: { ...DRIVE, config: off } });
    await page.goto("/settings/backups?google=connected");
    await expect(sectionOf(page).getByText("Off-site backups are off.")).toBeVisible();
    await expect(auto).not.toBeChecked();
  });
});

test.describe("AI Assistants & MCP", () => {
  const card = (page: Page, name: string) =>
    page.locator("section").filter({ has: page.getByRole("heading", { name }) });

  test("the connected apps", async ({ page }) => {
    const apps = await holdGet(page, "/api/auth/connected-apps");
    await page.goto("/settings/mcp");
    await expectThreeStates(card(page, "Connected apps"), apps, {
      failed: "Couldn't load connected apps.",
      empty: "No connected apps.",
    });
  });

  test("the tokens, and a refresh that keeps the list on screen", async ({ page }) => {
    const path = "/api/auth/tokens";
    const list = card(page, "Personal Access Tokens");
    const empty = list.getByText(/No active tokens yet/);
    const failed = list.getByText("Couldn't load tokens.");
    const tokens = await holdGet(page, path);
    await page.goto("/settings/mcp");
    await expect(page.getByRole("main").getByText("Loading…")).toBeVisible();
    await tokens.answer(FAILED);
    await expect(failed).toBeVisible();
    await expect(empty).toHaveCount(0);

    // Retry loads in the list's place, with the rest of the page still there.
    tokens.hold();
    await list.getByRole("button", { name: "Retry" }).click();
    await expect(list.getByText("Loading…")).toBeVisible();
    await tokens.answer(EMPTY);
    await expect(empty).toBeVisible();
    await expect(failed).toHaveCount(0);

    // Creating a token refreshes the list: what it showed stays until the new list is here.
    const saved = {
      id: "1",
      name: "Test client",
      tokenPrefix: "fbos_test",
      readOnly: true,
      createdAt: "2026-12-01T12:00:00.000Z",
      lastUsedAt: null,
      expiresAt: null,
    };
    await page.route(`**${path}`, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({ status: 201, json: { ok: true, token: "fbos_test", data: saved } })
        : route.fallback(),
    );
    tokens.hold();
    await list.getByLabel("Token name").fill(saved.name);
    await list.getByRole("radio", { name: /Read-only/ }).check();
    await list.getByRole("button", { name: "Create token" }).click();
    await expect.poll(tokens.waiting).toBe(1);
    await expect(empty).toBeVisible();
    await expect(list.getByText("Loading…")).toHaveCount(0);
    await tokens.answer({ json: { data: [saved] } });
    await expect(list.getByRole("button", { name: "Revoke Test client" })).toBeVisible();
  });
});

test.describe("other settings pages", () => {
  const TAXES = "/api/resources/taxes";

  test("Settings: the tax count and the settings export", async ({ page }) => {
    const taxes = await holdGet(page, TAXES);
    await page.goto("/settings");
    const card = page.getByRole("link", { name: /Tax and Financial Information/ });
    await expect(card).toContainText("USD");
    await expect(card).not.toContainText("No taxes configured");
    await page.getByRole("button", { name: /Export settings/i }).click();
    const dialog = page.getByRole("dialog", { name: "Export settings" });
    const download = dialog.getByRole("button", { name: "Download settings JSON" });
    await expect(dialog).toContainText("Sales taxes configured: loading…");
    await expect(download).toBeDisabled();

    await taxes.answer(FAILED);
    await expect(dialog).toContainText("Sales taxes configured: couldn't load.");
    await expect(download).toBeDisabled();
    await expect(card).not.toContainText("No taxes configured");

    await taxes.answer(EMPTY);
    await page.reload();
    await expect(card).toContainText("No taxes configured · USD");
    await page.getByRole("button", { name: /Export settings/i }).click();
    await expect(dialog).toContainText("Sales taxes configured: 0");
    await expect(download).toBeEnabled();
  });

  test("a member who can't read taxes or services is told so, and can still export", async ({
    page,
  }) => {
    // An admin the owner has turned these off for.
    const off = { itemsAndServices: false, invoices: false, timeTracking: false, projects: false };
    await page.route("**/api/auth/session", async (route) => {
      const response = await route.fetch();
      const session = await response.json();
      const modules = { ...session.permissions.modules, ...off };
      const permissions = { ...session.permissions, role: "admin", level: 80, modules };
      await route.fulfill({ response, json: { ...session, permissions } });
    });
    await page.goto("/settings");
    await page.getByRole("button", { name: /Export settings/i }).click();
    const dialog = page.getByRole("dialog", { name: "Export settings" });
    await expect(dialog).toContainText("left out, because you don't have access to them");
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      dialog.getByRole("button", { name: "Download settings JSON" }).click(),
    ]);
    const exported = JSON.parse(readFileSync(await download.path(), "utf-8"));
    expect(exported).toHaveProperty("settings.business");
    expect(exported).not.toHaveProperty("taxes");

    await page.goto("/settings/finance");
    await expect(page.getByText("You don't have access to taxes.")).toBeVisible();
    await page.goto("/settings/time-tracking");
    await expect(page.getByText("You don't have access to services.")).toBeVisible();
    await expect(page.getByText("Loading…")).toHaveCount(0);
  });

  test("Tax and Financial Information", async ({ page }) => {
    const taxes = await holdGet(page, TAXES);
    await page.goto("/settings/finance");
    const heading = page.getByRole("heading", { name: /^Sales Taxes/ });
    await expect(heading).toHaveText("Sales Taxes");
    await expectThreeStates(page.getByRole("main"), taxes, {
      failed: "Couldn't load taxes.",
      empty: "No taxes configured yet.",
    });
    await expect(heading).toHaveText("Sales Taxes (0)");
  });

  test("Webhooks", async ({ page }) => {
    const webhooks = await holdGet(page, "/api/integrations/webhooks");
    await page.goto("/settings/webhooks");
    await webhooks.answer(FAILED);
    const main = page.getByRole("main");
    await expect(main.getByRole("alert")).toHaveText("Unavailable");
    await expect(main.getByText("No webhooks yet.")).toHaveCount(0);

    await webhooks.answer(EMPTY);
    await page.reload();
    await expect(main.getByText("No webhooks yet.")).toBeVisible();
  });

  test("AI Categorization: suggestions to review", async ({ page }) => {
    const counts = { applied: 0, suggested: 0, accepted: 0, rejected: 0, none: 0, failed: 0 };
    await page.route("**/api/expenses/ai/status", (route) =>
      route.fulfill({
        json: { enabled: true, threshold: 85, pending: 0, counts, providers: [], problem: null },
      }),
    );
    const suggestions = await holdGet(page, "/api/expenses/ai/suggestions");
    await page.goto("/settings/ai");
    const review = page.locator("section").filter({
      has: page.getByRole("heading", { name: "Review suggestions" }),
    });
    await expectThreeStates(review, suggestions, {
      failed: "Couldn't load suggestions.",
      empty: "Nothing to review.",
      answer: { json: { items: [] } },
    });
  });
});

test.describe("two-factor in Your account", () => {
  const status = (on: boolean): Answer => ({ json: { user: { twoFactorEnabled: on } } });
  const buttons = /^(Set up|Turn off|New backup codes)$/;

  /** Opens Your account with the status held, and gives its two-factor section. */
  async function openAccount(page: Page) {
    const session = await holdGet(page, "/api/auth/get-session");
    await page.goto("/settings");
    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByRole("button", { name: "Your account" }).click();
    const section = page.locator(".modal-body").filter({
      has: page.getByRole("heading", { name: "Two-factor authentication" }),
    });
    return { session, section };
  }

  test("says on or off, and offers to change it, only once that's known", async ({ page }) => {
    const { session, section } = await openAccount(page);
    await expect(section.getByText("Loading…")).toBeVisible();
    await expect(section.getByText(/^(On|Off)\b/)).toHaveCount(0);
    await expect(section.getByRole("button", { name: buttons })).toHaveCount(0);

    await session.answer(FAILED);
    await expect(section.getByText("Couldn't load your two-factor status.")).toBeVisible();
    await expect(section.getByText(/^(On|Off)\b/)).toHaveCount(0);
    await expect(section.getByRole("button", { name: buttons })).toHaveCount(0);

    await session.answer(status(false));
    await section.getByRole("button", { name: "Retry" }).click();
    await expect(section.getByText(/^Off\./)).toBeVisible();
    await expect(section.getByRole("button", { name: "Set up" })).toBeEnabled();
  });

  test("doesn't go back to the old status when it can't load the new one", async ({ page }) => {
    const { session, section } = await openAccount(page);
    await session.answer(status(true));
    await expect(section.getByText(/^On:/)).toBeVisible();

    await page.route("**/api/auth/two-factor/disable", (route) =>
      route.fulfill({ json: { status: true } }),
    );
    await session.answer(FAILED);
    await section.getByLabel("Password").fill("not-checked-here");
    await section.getByRole("button", { name: "Turn off" }).click();
    await expect(section.getByText("Couldn't load your two-factor status.")).toBeVisible();
    await expect(section.getByText(/^On:/)).toHaveCount(0);
  });
});

test.describe("a default tax while the taxes load or after they failed to", () => {
  const TAXES = "/api/resources/taxes";

  test("a new bill keeps the vendor's", async ({ page }) => {
    const tax = uniq("Vendor Tax");
    const vendor = uniq("Bolt Supply");
    await create(page, "taxes", { name: tax, amount: "10" });
    await create(page, "billVendors", { title: vendor, defaultTax1: tax });

    const taxes = await holdGet(page, TAXES);
    await page.goto("/bills/new");
    await taxes.answer(FAILED);
    // The toast: the form has nothing else to say that the taxes failed.
    await expect(page.getByText("Unavailable").first()).toBeVisible();
    await page.getByRole("combobox", { name: /^Vendor/ }).fill(vendor);
    await expect(
      page.getByRole("combobox", { name: "Tax", exact: true }).locator("option:checked"),
    ).toHaveText(tax);

    // The tax isn't known, so neither is the total: it isn't $0.00 and $40.00.
    const lines = page.getByRole("group", { name: "Bill lines" });
    await lines.getByRole("textbox", { name: "Rate" }).fill("40");
    await expect(lines).toContainText(/Subtotal\s*\$40\.00\s*Tax\s*—\s*Total\s*—/);
    const note = lines.getByText("Couldn't load the tax rates.");
    await expect(note).toBeVisible();
    await lines.getByRole("textbox", { name: "Tax amount", exact: true }).fill("4");
    await expect(lines).toContainText(/Tax\s*\$4\.00\s*Total\s*\$44\.00/);
    await expect(note).toHaveCount(0);
  });

  test("Items & Services doesn't show a taxed service or item as untaxed", async ({ page }) => {
    const tax = await create(page, "taxes", { name: uniq("Default Tax"), amount: "10" });
    const name = uniq("Taxed");
    await create(page, "services", { name: `${name} service`, tax1: tax.sourceId });
    await create(page, "items", { name: `${name} item`, unit_cost: "10", tax1: tax.sourceId });

    const real = await api(page, "GET", TAXES);
    const taxes = await holdGet(page, TAXES);
    await page.goto("/items");
    const item = page.getByRole("row").filter({ hasText: `${name} item` });
    await expect(item.getByText("…", { exact: true })).toBeVisible();
    await taxes.answer(FAILED);
    await expect(page.getByText("Unavailable").first()).toBeVisible();
    await expect(item.getByText("…", { exact: true })).toBeVisible();

    const services = page.getByRole("tab", { name: /^Services/ });
    const service = page.getByRole("row").filter({ hasText: `${name} service` });
    await services.click();
    await expect(service.getByText("…", { exact: true })).toBeVisible();

    await taxes.answer({ json: real });
    await page.reload();
    await services.click();
    await expect(service).toContainText(`${tax.name} (10%)`);
  });
});

test.describe("the Service dropdown says the services are loading or didn't load", () => {
  /** Opens `path` and its form with the services held, failed and then really empty. */
  async function expectLabels(page: Page, path: string, openForm: () => Promise<void>) {
    const none = page.getByLabel("Service", { exact: true }).locator("option").first();
    const services = await holdGet(page, SERVICES);
    await page.goto(path);
    await openForm();
    await expect(none).toHaveText("Loading services…");
    await services.answer(FAILED);
    await expect(none).toHaveText("Couldn't load services");

    await services.answer(EMPTY);
    await page.goto(path);
    await openForm();
    await expect(none).toHaveText("No services yet");
  }

  test("Time Tracking", async ({ page }) => {
    await expectLabels(page, "/time-tracking", () =>
      page.getByRole("button", { name: "New Entry" }).click(),
    );
  });

  test("Projects → Log Time", async ({ page }) => {
    const project = await create(page, "projects", {
      title: uniq("Loading services"),
      projectType: "hourly_rate",
    });
    await expectLabels(page, "/projects", async () => {
      const row = page.getByRole("row").filter({ hasText: project.title });
      await row.getByRole("button", { name: "More" }).click();
      await page.getByRole("menuitem", { name: "Log Time" }).click();
    });
  });

  test("the timer", async ({ page }) => {
    await expectLabels(page, "/timer", async () => {});
  });
});
