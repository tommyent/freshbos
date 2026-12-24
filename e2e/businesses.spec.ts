import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { clientBrowser, MOCK_STRIPE, NO_MOCK_STRIPE } from "./stripe-helpers";
import { expect, OWNER, test, uniq } from "./helpers";
import {
  apiIn,
  createBusiness,
  expectNoSeriousViolations,
  firstName,
  linkIn,
  myBusinesses,
  newLogin,
  openSwitcher,
  primaryBusinessId,
  switchTo,
  switcher,
  waitForEmail,
} from "./business-helpers";

/**
 * Several businesses on one install (docs/multiple-businesses.md, #290): creating one, switching,
 * each tab's own business, invitations for an existing login, roles per business, and keeping each
 * business's books, tokens and backups to itself. Each test signs in people of its own (invited
 * into business #1 by the setup owner), so no other spec's business cookie or menu changes.
 */

test("an owner creates a business from the switcher; a contractor-only login can't", async ({
  page,
  browser,
}, testInfo) => {
  const owner = await newLogin(page, browser, { role: "owner" });
  const { id: home, name: homeName } = owner.home;
  await owner.page.goto("/");
  await expect(switcher(owner.page)).toContainText(homeName);
  await expect(switcher(owner.page)).toContainText("Owner");

  let menu = await openSwitcher(owner.page);
  // The switcher and its menu (the open menu covers the nav links under it, which axe would count).
  await expectNoSeriousViolations(owner.page, "business menu", testInfo, "aside .card[role=menu]");
  await expectNoSeriousViolations(owner.page, "business switcher", testInfo, "button.biz-switcher");
  await menu.getByRole("menuitem", { name: "Create a business" }).click();
  const dialog = owner.page.getByRole("dialog", { name: "Create a business" });
  await expect(dialog).toBeVisible();
  await expectNoSeriousViolations(owner.page, "create-business dialog", testInfo);
  // Nothing to create without a name.
  await expect(dialog.getByRole("button", { name: "Create business" })).toBeDisabled();
  const name = uniq("Beta Studio");
  await dialog.getByLabel("Business name").fill(name);
  await dialog.getByRole("button", { name: "Create business" }).click();

  // The tab opens the new business, where they're its owner.
  await expect(switcher(owner.page)).toContainText(name);
  await expect(switcher(owner.page)).toContainText("Owner");
  const { data } = await myBusinesses(owner.page);
  const created = data.find((b) => b.name === name);
  expect(created).toMatchObject({ status: "active", roleLabel: "Owner", current: true });
  expect(created!.businessId).toMatch(/^biz_[a-f0-9]{10}$/);
  expect(created!.businessId).not.toBe(home);
  // Its own, empty books.
  const clients = await apiIn(owner.page, created!.businessId, "GET", "/api/resources/clients");
  expect(clients.data).toEqual([]);

  // The menu lists the first business too, with the role there.
  menu = await openSwitcher(owner.page);
  await expect(menu.getByRole("menuitem").filter({ hasText: homeName })).toContainText("Owner");

  // Someone who is only a contractor anywhere has no Create a business, and the API refuses.
  const contractor = await newLogin(page, browser, { role: "contractor" });
  menu = await openSwitcher(contractor.page);
  await expect(menu.getByRole("menuitem", { name: "My Account" })).toBeVisible();
  await expect(menu.getByRole("menuitem", { name: "Create a business" })).toHaveCount(0);
  expect((await myBusinesses(contractor.page)).canCreate).toBe(false);
  const refused = await contractor.page.request.post("/api/businesses", {
    data: { name: uniq("Sneaky Co"), country: "US", currency: "USD", timezone: "UTC" },
    headers: { Origin: new URL(contractor.page.url()).origin },
    failOnStatusCode: false,
  });
  expect(refused.status()).toBe(403);
  expect((await myBusinesses(contractor.page)).data).toHaveLength(1);

  await owner.context.close();
  await contractor.context.close();
});

test("each tab keeps its own business: a save in one never lands in the other", async ({
  page,
  browser,
}) => {
  // Business #1 is the one a tab opens with no business of its own (#860).
  const owner = await newLogin(page, browser, { role: "owner", businessId: "primary" });
  const primary = await primaryBusinessId(owner.page);
  const primaryName = owner.home.name;
  const betaName = uniq("Beta Studio");
  const beta = await createBusiness(owner.page, betaName, owner.home.id);

  const tabA = owner.page;
  await tabA.goto("/");
  await expect(switcher(tabA)).toContainText(primaryName);

  // A second tab switches to Beta.
  const tabB = await owner.context.newPage();
  await tabB.goto("/");
  await expect(switcher(tabB)).toContainText(primaryName);
  await switchTo(tabB, betaName);

  // The first tab still shows business #1, after a reload too.
  await tabA.reload();
  await expect(switcher(tabA)).toContainText(primaryName);

  // A client saved in each tab lands in that tab's business only.
  const saveClient = async (tab: typeof tabA, name: string) => {
    await tab.goto("/clients/new");
    await tab.getByLabel("First Name").fill("Jane");
    await tab.getByLabel("Last Name").fill("Client");
    await tab.getByLabel("Company / Organization Name").fill(name);
    await tab.getByRole("button", { name: "Save Client" }).click();
    await expect(tab).toHaveURL(/\/clients\/\d+$/);
    await expect(tab.getByRole("heading", { name, level: 1 })).toBeVisible();
  };
  const inA = uniq("Alpha Client");
  const inB = uniq("Beta Client");
  await saveClient(tabA, inA);
  await saveClient(tabB, inB);
  await expect(switcher(tabA)).toContainText(primaryName);
  await expect(switcher(tabB)).toContainText(betaName);

  const names = async (businessId: string, search: string) =>
    (
      await apiIn<{ data: Array<{ organization: string }> }>(
        owner.page,
        businessId,
        "GET",
        `/api/resources/clients?search=${encodeURIComponent(search)}`,
      )
    ).data
      .map((c) => c.organization)
      // The search matches any of its words: keep exact names only.
      .filter((name) => name === search);
  expect(await names(primary, inA)).toEqual([inA]);
  expect(await names(primary, inB)).toEqual([]);
  expect(await names(beta, inB)).toEqual([inB]);
  expect(await names(beta, inA)).toEqual([]);

  // The lists in each tab agree.
  await tabB.goto("/clients");
  await expect(tabB.getByRole("table").getByText(inB)).toBeVisible();
  await expect(tabB.getByRole("table").getByText(inA)).toHaveCount(0);

  // A new tab opens the business switched to last (Beta); a ?business= link opens its own.
  const tabC = await owner.context.newPage();
  await tabC.goto("/");
  await expect(switcher(tabC)).toContainText(betaName);
  await tabC.goto(`/clients?business=${primary}`);
  await expect(switcher(tabC)).toContainText(primaryName);
  await expect(tabC.getByRole("table").getByText(inA)).toBeVisible();

  await owner.context.close();
});

test("the timer stays with the business it was filled in", async ({ page, browser }) => {
  const owner = await newLogin(page, browser, { role: "owner", businessId: "primary" });
  const betaName = uniq("Beta Studio");
  await createBusiness(owner.page, betaName, owner.home.id);
  const tab = owner.page;
  const note = () => tab.getByLabel("Note", { exact: true });
  await tab.goto("/timer");
  const work = uniq("Alpha work");
  await note().fill(work);

  await tab.goto("/");
  await switchTo(tab, betaName);
  await tab.goto("/timer");
  await expect(note()).toHaveValue("");

  await tab.goto("/");
  await switchTo(tab, owner.home.name);
  await tab.goto("/timer");
  await expect(note()).toHaveValue(work);
  await owner.context.close();
});

test("the popped-out timer shows the business it was popped out from", async ({
  page,
  browser,
}) => {
  const owner = await newLogin(page, browser, { role: "owner", businessId: "primary" });
  const betaName = uniq("Beta Studio");
  await createBusiness(owner.page, betaName, owner.home.id);
  const alpha = owner.page;
  await alpha.goto("/timer");
  const work = uniq("Alpha work");
  await alpha.getByLabel("Note", { exact: true }).fill(work);

  const openTimer = async (tab: typeof alpha) => {
    await tab.getByRole("button", { name: "Help" }).click();
    await tab.getByRole("button", { name: "Open timer" }).click();
  };
  const popOut = async (tab: typeof alpha) => {
    await openTimer(tab);
    const opened = tab.context().waitForEvent("page");
    await tab.getByRole("button", { name: "Pop out timer" }).click();
    return opened;
  };
  await alpha.goto("/");
  const win = await popOut(alpha);
  await expect(win.getByLabel("Note", { exact: true })).toHaveValue(work);

  // The same tab switches to Beta and pops out again into the same window: Beta's timer, not Alpha's.
  await switchTo(alpha, betaName);
  await openTimer(alpha);
  await alpha.getByRole("button", { name: "Pop out timer" }).click();
  await expect(win).toHaveURL(/\/timer/);
  await expect(win.getByLabel("Note", { exact: true })).toHaveValue("");
  expect(owner.context.pages()).toHaveLength(2);
  await owner.context.close();
});

test("a new expense starts in the currency last used in that business", async ({
  page,
  browser,
}) => {
  const owner = await newLogin(page, browser, { role: "owner" });
  const p = owner.page;
  const name = uniq("Maple Studio");
  const made = await p.request.post("/api/businesses", {
    data: { name, country: "CA", currency: "CAD", timezone: "UTC" },
    headers: { Origin: new URL(p.url()).origin, "X-BosBooks-Business": owner.home.id },
  });
  expect(made.status()).toBe(201);
  const total = p.getByRole("textbox", { name: /^Total \(tax included\)/ });
  // An expense in USD, in the first business.
  await p.goto("/expenses/new");
  await p.getByRole("combobox", { name: "Merchant / Vendor *" }).fill("Paper Supply Co");
  await total.fill("10");
  await p.getByRole("button", { name: "Save Expense" }).click();
  await expect(p).toHaveURL(/\/expenses(\/\d+)?$/);

  await switchTo(p, name);
  await p.goto("/expenses/new");
  await expect(total).toHaveAccessibleName(/CAD/);
  await owner.context.close();
});

test("an existing login is invited to a second business: accept, roles per business, leave", async ({
  page,
  browser,
}) => {
  // Pat owns a business; Olivia owns Beta and invites Pat as a contractor.
  const pat = await newLogin(page, browser, { role: "owner", name: firstName("Pat") });
  const olivia = await newLogin(page, browser, { role: "owner", name: firstName("Olivia") });
  const { id: patHome, name: patHomeName } = pat.home;
  const betaName = uniq("Beta Studio");
  const beta = await createBusiness(olivia.page, betaName, olivia.home.id);
  const invited = await apiIn(olivia.page, beta, "POST", "/api/team-members", {
    firstName: "Someone",
    lastName: "Else",
    email: pat.email,
    role: "contractor",
  });
  // The answer is a new invite's: it doesn't say the address already has a login.
  expect(invited.existingAccount).toBeUndefined();

  // The invitation waits in Pat's business menu.
  await pat.page.goto("/");
  await pat.page.reload();
  let menu = await openSwitcher(pat.page);
  await expect(menu).toContainText("Invitations");
  await expect(menu).toContainText(betaName);
  // Pat's invite link was emailed, so the address is confirmed: Accept joins straight away.
  await menu.getByRole("button", { name: "Accept" }).click();
  await expect(switcher(pat.page)).toContainText(betaName);
  await expect(switcher(pat.page)).toContainText("Contractor");

  // A contractor in Beta: no settings there, in the menu or the API.
  const nav = pat.page.getByRole("navigation", { name: "Main" });
  await expect(nav.getByRole("link", { name: "Time Tracking" })).toBeVisible();
  await expect(nav.getByRole("link", { name: "Settings", exact: true })).toHaveCount(0);
  menu = await openSwitcher(pat.page);
  await expect(menu.getByRole("menuitem", { name: "Business settings" })).toHaveCount(0);
  // A contractor in Beta has no Create New Business Entities there (Pat creates from their own).
  await expect(menu.getByRole("menuitem", { name: "Create a business" })).toHaveCount(0);
  await expect(menu.getByRole("menuitem").filter({ hasText: patHomeName })).toContainText("Owner");
  await apiIn(
    pat.page,
    beta,
    "PUT",
    "/api/settings/accounting",
    { financialLockDate: "" },
    { expectStatus: 403 },
  );
  await apiIn(pat.page, beta, "GET", "/api/team-members", undefined, { expectStatus: 403 });
  // The name Olivia typed isn't used: Pat's own name shows in Beta's team.
  const team = await apiIn<{ data: Array<{ email: string; firstName: string }> }>(
    olivia.page,
    beta,
    "GET",
    "/api/team-members",
  );
  expect(team.data.find((m) => m.email === pat.email)?.firstName).toBe(pat.firstName);

  // Leave Beta from My Account: it's gone from the list, and Beta's API refuses Pat.
  await pat.page.goto("/account");
  const row = pat.page
    .locator("div")
    .filter({ hasText: betaName })
    .filter({ has: pat.page.getByRole("button", { name: "Leave" }) })
    .last();
  await row.getByRole("button", { name: "Leave" }).click();
  await expect
    // Asked in Pat's own business: the cookie may still name Beta until the tab moves off it.
    .poll(async () => (await myBusinesses(pat.page, patHome)).data.map((b) => b.name))
    .not.toContain(betaName);
  const after = await pat.page.request.get("/api/resources/clients", {
    headers: { "X-BosBooks-Business": beta },
    failOnStatusCode: false,
  });
  expect([403, 404]).toContain(after.status());
  const teamAfter = await apiIn<{ data: Array<{ email: string; status: string }> }>(
    olivia.page,
    beta,
    "GET",
    "/api/team-members",
  );
  expect(teamAfter.data.find((m) => m.email === pat.email)?.status ?? "Deleted").toBe("Deleted");

  await pat.context.close();
  await olivia.context.close();
});

test("accepting needs a confirmed sign-in email; an invitation can be declined", async ({
  page,
  browser,
}) => {
  const olivia = await newLogin(page, browser, { role: "owner", name: firstName("Olivia") });
  const betaName = uniq("Beta Studio");
  const gammaName = uniq("Gamma Works");
  const beta = await createBusiness(olivia.page, betaName, olivia.home.id);
  const gamma = await createBusiness(olivia.page, gammaName, olivia.home.id);
  // A business that can't send email: its invite link isn't emailed, so using it doesn't confirm
  // the address. Sam joins there, with a sign-in email nobody has confirmed yet.
  const quiet = await createBusiness(olivia.page, uniq("Quiet Co"), olivia.home.id);
  await apiIn(olivia.page, quiet, "PUT", "/api/settings/emails", {
    provider: "smtp",
    smtpHost: "",
    password: olivia.password,
  });
  const sam = await newLogin(olivia.page, browser, {
    role: "employee",
    name: firstName("Sam"),
    businessId: quiet,
  });
  expect(sam.invite.emailSent).toBe(false);

  for (const business of [beta, gamma])
    await apiIn(olivia.page, business, "POST", "/api/team-members", {
      firstName: "Sam",
      lastName: "Tester",
      email: sam.email,
      role: "contractor",
    });

  await sam.page.goto("/");
  await sam.page.reload();
  const menu = await openSwitcher(sam.page);
  await expect(menu).toContainText(betaName);
  await expect(menu).toContainText(gammaName);

  // Decline Gamma: it's gone, and Gamma's team no longer lists Sam.
  const gammaRow = menu
    .locator("div")
    .filter({ hasText: gammaName })
    .filter({ has: sam.page.getByRole("button", { name: "Decline" }) })
    .last();
  await gammaRow.getByRole("button", { name: "Decline" }).click();
  await expect(menu).not.toContainText(gammaName);
  const gammaTeam = await apiIn<{ data: Array<{ email: string; status: string }> }>(
    olivia.page,
    gamma,
    "GET",
    "/api/team-members",
  );
  expect(gammaTeam.data.find((m) => m.email === sam.email)?.status ?? "Deleted").toBe("Deleted");

  // Accept Beta: first the address must be confirmed. Beta emails the link.
  const since = Date.now() - 1000;
  await menu.getByRole("button", { name: "Accept" }).click();
  await expect(menu.getByRole("alert")).toContainText("First confirm your email address");
  expect((await myBusinesses(sam.page)).data.find((b) => b.businessId === beta)?.status).toBe(
    "invited",
  );
  // (Each Accept sends a new link and voids the last one, so accept just once here.)
  const mail = await waitForEmail(
    since,
    (text) => text.includes(`Hi ${sam.firstName},`) && text.includes("/account?verify="),
  );
  await sam.page.goto(linkIn(mail, "/account?verify="));
  await expect(sam.page.getByRole("status").filter({ hasText: "confirmed" })).toContainText(
    "Your email address is confirmed",
  );

  // Now Accept (on My Account) joins Beta.
  await sam.page.getByRole("button", { name: "Accept" }).click();
  await expect(switcher(sam.page)).toContainText(betaName);
  await expect(switcher(sam.page)).toContainText("Contractor");
  expect((await myBusinesses(sam.page)).data.find((b) => b.businessId === beta)?.status).toBe(
    "active",
  );

  await sam.context.close();
  await olivia.context.close();
});

test("a record from one business isn't found in another; downloads and print carry the tab's business", async ({
  page,
  browser,
}) => {
  const owner = await newLogin(page, browser, { role: "owner" });
  const { id: home, name: homeName } = owner.home;
  const betaName = uniq("Beta Studio");
  const beta = await createBusiness(owner.page, betaName, owner.home.id);

  // An invoice in their first business, opened in Beta, which has no invoices yet: not found, on
  // the page and in the API.
  const client = await apiIn(owner.page, home, "POST", "/api/resources/clients", {
    organization: uniq("Home Client"),
    firstName: "Jane",
    lastName: "Client",
    email: "home-client@example.com",
  });
  const invoiceA = (
    await apiIn(owner.page, home, "POST", "/api/resources/invoices", {
      clientSourceId: client.data.sourceId,
      status: "sent",
      lines: [{ name: "Consulting", qty: 1, unitCost: 111 }],
    })
  ).data;
  const tabB = owner.page;
  await tabB.goto("/");
  await switchTo(tabB, betaName);
  await tabB.goto(`/invoices/${invoiceA.sourceId}`);
  await expect(tabB.getByRole("heading", { name: "Invoice not found" })).toBeVisible();
  await expect(tabB.getByRole("main")).not.toContainText("$111.00");
  await apiIn(owner.page, beta, "GET", `/api/resources/invoices/${invoiceA.sourceId}`, undefined, {
    expectStatus: 404,
  });

  // Beta's own invoice.
  const clientB = await apiIn(owner.page, beta, "POST", "/api/resources/clients", {
    organization: uniq("Beta Client"),
    firstName: "Jane",
    lastName: "Client",
    email: "beta-client@example.com",
  });
  const invoiceB = (
    await apiIn(owner.page, beta, "POST", "/api/resources/invoices", {
      clientSourceId: clientB.data.sourceId,
      status: "sent",
      lines: [{ name: "Consulting", qty: 1, unitCost: 432.1 }],
    })
  ).data;

  // Another tab switches to the first business, so the cookie (the business switched to last)
  // names it, where invoice ids are the same as Beta's.
  const tabA = await owner.context.newPage();
  await tabA.goto("/");
  await switchTo(tabA, homeName);

  // Beta's tab still opens Beta's invoice, and its PDF download names Beta.
  await tabB.goto(`/invoices/${invoiceB.sourceId}`);
  await expect(switcher(tabB)).toContainText(betaName);
  await expect(tabB.getByRole("main")).toContainText("$432.10");
  await tabB.getByRole("button", { name: "More Actions" }).first().click();
  const downloading = tabB.waitForEvent("download");
  await tabB.getByRole("menuitem", { name: "Download PDF" }).click();
  const download = await downloading;
  expect(new URL(download.url()).searchParams.get("business")).toBe(beta);
  expect(await download.failure()).toBeNull();
  expect(
    readFileSync(await download.path())
      .subarray(0, 5)
      .toString(),
  ).toBe("%PDF-");

  // Print from the list opens a window that names Beta too.
  await tabB.goto("/invoices");
  await expect(tabB.getByRole("table")).toContainText("$432.10");
  await tabB.getByRole("checkbox", { name: "Select row 1", exact: true }).check();
  const printing = tabB.waitForEvent("popup");
  await tabB.getByRole("button", { name: "Bulk Actions" }).click();
  await tabB.getByRole("menuitem", { name: "Print" }).click();
  const popup = await printing;
  expect(new URL(popup.url()).searchParams.get("business")).toBe(beta);
  expect(new URL(popup.url()).pathname).toBe(`/api/invoices/${invoiceB.sourceId}/pdf`);
  await popup.close();

  await owner.context.close();
});

test("API tokens and the MCP address belong to one business", async ({ page, browser }) => {
  const owner = await newLogin(page, browser, { role: "owner" });
  const home = owner.home.id;
  const beta = await createBusiness(owner.page, uniq("Beta Studio"), owner.home.id);
  const base = new URL(owner.page.url()).origin;

  // Beta's AI Assistants page shows Beta's MCP address; a token made there is listed there only.
  const tabB = owner.page;
  await tabB.goto(`/settings/mcp?business=${beta}`);
  await expect(tabB.getByRole("heading", { name: "AI Assistants & MCP" })).toBeVisible();
  await expect(tabB.getByRole("main")).toContainText(`/api/mcp/${beta}`);
  const tokenName = uniq("Beta token");
  await tabB.getByLabel("Token name").fill(tokenName);
  // Safer defaults (#1080): expiry defaults to 90 days, and Create token waits for an explicit access level.
  await expect(tabB.getByLabel("Expires in")).toHaveValue("90");
  await expect(tabB.getByRole("button", { name: "Create token" })).toBeDisabled();
  await tabB.getByRole("radio", { name: /Read-only/ }).check();
  await tabB.getByRole("button", { name: "Create token" }).click();
  await expect(tabB.getByText(`Copy your new token for "${tokenName}"`)).toBeVisible();
  await expect(tabB.getByRole("button", { name: `Revoke ${tokenName}` })).toBeVisible();

  const tabA = await owner.context.newPage();
  await tabA.goto(`/settings/mcp?business=${home}`);
  await expect(tabA.getByRole("heading", { name: "AI Assistants & MCP" })).toBeVisible();
  await expect(tabA.getByRole("main")).toContainText(`/api/mcp/${home}`);
  await expect(tabA.getByRole("main")).not.toContainText(`/api/mcp/${beta}`);
  await expect(tabA.getByRole("main")).toContainText("Personal Access Tokens");
  await expect(tabA.getByRole("button", { name: `Revoke ${tokenName}` })).toHaveCount(0);

  const inA = await apiIn<{ data: Array<{ name: string }>; mcpPath?: string }>(
    owner.page,
    home,
    "GET",
    "/api/auth/tokens",
  );
  expect(inA.data.map((t) => t.name)).not.toContain(tokenName);
  const inB = await apiIn<{ data: Array<{ name: string }>; mcpPath?: string; mcpUrl?: string }>(
    owner.page,
    beta,
    "GET",
    "/api/auth/tokens",
  );
  expect(inB.data.map((t) => t.name)).toContain(tokenName);
  expect(`${inB.mcpUrl ?? ""}${inB.mcpPath ?? ""}`).toContain(`/api/mcp/${beta}`);
  // No connected apps in a new business.
  expect((await apiIn(owner.page, beta, "GET", "/api/auth/connected-apps")).data).toEqual([]);

  // A token made in Beta works in Beta only.
  const made = await apiIn<{ token: string }>(owner.page, beta, "POST", "/api/auth/tokens", {
    name: uniq("Script"),
    readOnly: true,
  });
  const anon = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const bearer = { Authorization: `Bearer ${made.token}` };
  const there = await anon.request.get(`${base}/api/resources/clients`, {
    headers: { ...bearer, "X-BosBooks-Business": beta },
  });
  expect(there.status()).toBe(200);
  const elsewhere = await anon.request.get(`${base}/api/resources/clients`, {
    headers: { ...bearer, "X-BosBooks-Business": home },
    failOnStatusCode: false,
  });
  expect([401, 403]).toContain(elsewhere.status());
  await anon.close();

  await owner.context.close();
});

test("signing out and changing the password stop push notifications in every business", async ({
  page,
  browser,
}) => {
  const jane = await newLogin(page, browser, { role: "owner" });
  const home = jane.home.id;
  const beta = await createBusiness(jane.page, uniq("Beta Studio"), home);
  const base64Url = (bytes: ArrayBuffer | Uint8Array) =>
    Buffer.from(bytes as Uint8Array).toString("base64url");
  const pair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
    "deriveBits",
  ]);
  const keys = {
    p256dh: base64Url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
    auth: base64Url(crypto.getRandomValues(new Uint8Array(16))),
  };
  // A made-up device: nothing is ever sent to it.
  const device = (name: string) =>
    `https://fcm.googleapis.com/fcm/send/${uniq(name).replace(" ", "-")}`;
  const subscribe = async (endpoint: string) => {
    for (const id of [home, beta])
      await apiIn(jane.page, id, "POST", "/api/auth/push", { endpoint, keys });
  };
  const devices = async (id: string) =>
    (await apiIn(jane.page, id, "GET", "/api/auth/push")).subscriptions.length as number;
  const laptop = device("laptop");
  await subscribe(laptop);
  await subscribe(device("phone"));
  expect([await devices(home), await devices(beta)]).toEqual([2, 2]);

  // Signing out is one browser's: the other device keeps its notifications.
  await apiIn(jane.page, home, "POST", "/api/auth/logout", { pushEndpoint: laptop });
  await apiIn(jane.page, home, "POST", "/api/auth/login", {
    identifier: jane.email,
    password: jane.password,
  });
  expect([await devices(home), await devices(beta)]).toEqual([1, 1]);

  await apiIn(jane.page, home, "POST", "/api/auth/change-password", {
    currentPassword: jane.password,
    newPassword: `${jane.password}-new`,
  });
  expect([await devices(home), await devices(beta)]).toEqual([0, 0]);
  await jane.context.close();
});

test("a token that can't be created says why next to the form", async ({ page }) => {
  await page.goto("/settings/mcp");
  await page.getByLabel("Token name").fill("Example client");
  await page.getByRole("radio", { name: /Read-only/ }).check();
  await page.getByLabel("Expires in").selectOption("custom");
  await page.getByLabel("Custom expiry (days)").fill("0");
  await page.getByRole("button", { name: "Create token" }).click();
  await expect(page.getByRole("alert")).toHaveText(
    "Enter a custom expiry between 1 and 3650 days.",
  );
  // The form is at the bottom of a long page, so a message at the top isn't seen.
  await expect(page.getByRole("alert")).toBeInViewport({ ratio: 1 });
});

test("Backups work on the business you're in; BACKUP_TOKEN exports the business it names", async ({
  page,
  browser,
}) => {
  const owner = await newLogin(page, browser, { role: "owner" });
  const home = owner.home.id;
  const betaName = uniq("Beta Studio");
  const beta = await createBusiness(owner.page, betaName, owner.home.id);
  const org = uniq("Beta Backup Client");
  await apiIn(owner.page, beta, "POST", "/api/resources/clients", {
    organization: org,
    firstName: "Jane",
    lastName: "Client",
    email: "backup-client@example.com",
  });

  await owner.page.goto(`/settings/backups?business=${beta}`);
  await expect(owner.page.getByRole("heading", { name: "Backups", level: 1 })).toBeVisible();
  await expect(switcher(owner.page)).toContainText(betaName);
  const main = owner.page.getByRole("main");
  await expect(main).toContainText("a copy of this business's books");
  await expect(main).toContainText("anyone who also belongs to another business keeps their");

  const token = process.env.E2E_BACKUP_TOKEN;
  test.skip(!token, "The server under test has no BACKUP_TOKEN (set E2E_BACKUP_TOKEN)");
  const anon = await browser.newContext({ storageState: { cookies: [], origins: [] } });
  const base = new URL(owner.page.url()).origin;
  const exportRows = async (businessId: string) => {
    const rows: unknown[] = [];
    let after = 0;
    for (;;) {
      const res = await anon.request.post(`${base}/api/admin/export`, {
        data: { table: "clients", afterRowid: after, limit: 2000 },
        headers: { Authorization: `Bearer ${token}`, "X-BosBooks-Business": businessId },
      });
      expect(res.status()).toBe(200);
      const page = (await res.json()) as { rows: unknown[]; nextAfterRowid: number | null };
      rows.push(...page.rows);
      if (!page.nextAfterRowid) return JSON.stringify(rows);
      after = page.nextAfterRowid;
    }
  };
  expect(await exportRows(beta)).toContain(org);
  expect(await exportRows(home)).not.toContain(org);
  // The token reads the export only: no other admin op, and no books.
  const listed = await anon.request.get(`${base}/api/admin/export`, {
    headers: { Authorization: `Bearer ${token}`, "X-BosBooks-Business": beta },
  });
  expect(listed.status()).toBe(200);
  expect(JSON.stringify(await listed.json())).toContain('"clients"');
  const books = await anon.request.get(`${base}/api/resources/clients`, {
    headers: { Authorization: `Bearer ${token}`, "X-BosBooks-Business": beta },
    failOnStatusCode: false,
  });
  expect(books.status()).toBe(401);
  await anon.close();

  await owner.context.close();
});

test("checkout links keep their business through both Stripe returns", async ({
  page,
  browser,
}) => {
  test.skip(!MOCK_STRIPE, NO_MOCK_STRIPE);
  const primary = await primaryBusinessId(page);
  const beta = await createBusiness(page, uniq("Studio"));
  const secret = "whsec_beta_test";
  await apiIn(page, beta, "PUT", "/api/settings/payments", {
    // Gateway keys are the owner's to change, with their password.
    password: OWNER.password,
    stripe: true,
    stripeSecretKey: "sk_test_beta",
    stripeWebhookSecret: secret,
  });
  const slug = `consultation-${beta}`;
  const links = "/api/resources/checkoutLinks";
  const { data: link } = await apiIn(page, beta, "POST", links, {
    name: "Consultation",
    amount: "60.00",
    currencyCode: "USD",
    urlSlug: slug,
    active: true,
  });
  const { url } = await apiIn(page, beta, "GET", `/api/checkout-links/${link.sourceId}/share-link`);
  await page.goto(`/payments/checkout-links?business=${beta}`);
  const direct = `${new URL(page.url()).origin}/checkout/${slug}?business=${beta}`;
  await expect(page.locator("main code").filter({ hasText: slug }).first()).toHaveText(direct);
  await page.getByText("Consultation", { exact: true }).first().click();
  await expect(page.getByRole("dialog").locator("input[readonly]")).toHaveValue(direct);
  expect(new URL(url).searchParams.get("business")).toBe(beta);
  const buyer = await clientBrowser(browser);
  const p = buyer.page;
  for (const destination of [direct, url]) {
    await p.goto(destination);
    await expect(p.getByRole("heading", { name: "Consultation" })).toBeVisible();
    await p.getByLabel("Full name").fill("Jane Client");
    await p.getByLabel("Email").fill("buyer@example.com");
    await p.getByRole("button", { name: /Continue to payment/ }).click();
    await expect(p.getByRole("heading", { name: "Mock Stripe Checkout" })).toBeVisible();
    if (destination === direct) await p.getByRole("link", { name: "Cancel" }).click();
    else await p.getByRole("button", { name: "Pay", exact: true }).click();
    await expect(
      p.getByText(destination === direct ? /Checkout was cancelled/ : /payment was submitted/),
    ).toBeVisible();
    expect(new URL(p.url()).searchParams.get("business")).toBe(beta);
  }
  // The mock delivers to the primary endpoint. Deliver the same event to the second business too.
  const { events } = await (await page.request.get(`${MOCK_STRIPE}/__mock/state`)).json();
  const event = events.find(
    (e: { data: { object: { metadata?: Record<string, string> } } }) =>
      e.data.object.metadata?.checkout_link_source_id === link.sourceId,
  );
  const ts = Math.floor(Date.now() / 1000);
  const signature = createHmac("sha256", secret)
    .update(`${ts}.${JSON.stringify(event)}`)
    .digest("hex");
  const result = await page.request.post(`/api/webhooks/stripe/${beta}`, {
    data: event,
    headers: { "Stripe-Signature": `t=${ts},v1=${signature}` },
  });
  expect(result.status()).toBe(200);
  const { data } = await apiIn(page, beta, "GET", `${links}/${link.sourceId}`);
  expect(data).toMatchObject({ paymentsCount: 1, totalCollected: "60.00" });

  const homeSlug = `workshop-${primary}-${beta}`;
  await apiIn(page, primary, "POST", links, {
    name: "Workshop",
    amount: "25.00",
    currencyCode: "USD",
    urlSlug: homeSlug,
    active: true,
  });
  await p.goto(`/c/${homeSlug}`);
  await expect(p.getByRole("heading", { name: "Workshop" })).toBeVisible();
  await buyer.context.close();
});

test("a portal sign-in keeps its business through cleanup, sign-out and expired agreement links", async ({
  page,
  browser,
}) => {
  const beta = await createBusiness(page, uniq("Studio"));
  const email = `buyer-${beta}@example.com`;
  await apiIn(page, beta, "PUT", "/api/settings/emails", {
    provider: "cloudflare",
    password: OWNER.password,
  });
  const { data: client } = await apiIn(page, beta, "POST", "/api/resources/clients", {
    organization: "Studio Client",
    email,
  });
  const { data: project } = await apiIn(page, beta, "POST", "/api/resources/projects", {
    title: "Brand refresh",
    clientSourceId: client.sourceId,
    clientAccess: true,
  });
  const buyer = await clientBrowser(browser);
  const p = buyer.page;
  const portal = `/portal?business=${beta}`;
  await p.goto(portal);
  await p.getByLabel("Email").fill(email);
  const since = Date.now() - 1000;
  await p.getByRole("button", { name: "Email me a sign-in link" }).click();
  const link = linkIn(
    await waitForEmail(since, (text) => text.includes(portal + "#token=")),
    portal,
  );
  const invite = new URL(link);
  invite.searchParams.set("project", project.sourceId);
  await p.goto(invite.href);
  await p.getByRole("button", { name: "Continue" }).click();
  await expect(p.getByRole("heading", { name: "Brand refresh" })).toBeVisible();
  await expect(p).toHaveURL(portal);
  await p.goto(portal + "&card=add");
  await expect(p.getByRole("main")).toContainText("Studio Client");
  await expect(p).toHaveURL(portal);
  // An image in an agreement's text loads from the business, not business #1.
  const { data: image } = await apiIn(page, beta, "POST", "/api/files/upload", {
    filename: "map.png",
    base64:
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    entityType: "estimate",
    relation: "inline-image",
  });
  const { data: agreement } = await apiIn(page, beta, "POST", "/api/agreements", {
    title: "Services agreement",
    bodyHtml: `<p>The site map:</p><img data-file-id="${image.sourceId}" alt="Site map">`,
    clientSourceId: client.sourceId,
    signers: [{ name: "Jane Client", email }],
  });
  await apiIn(page, beta, "POST", `/api/agreements/${agreement.sourceId}/send`, {});
  await p.goto(`/portal/agreements/${agreement.sourceId}?business=${beta}`);
  await expect(p.getByRole("img", { name: "Site map" })).toHaveJSProperty("naturalWidth", 1);
  await p.goto(portal);
  await p.getByRole("button", { name: "Sign out" }).click();
  await expect(p.getByLabel("Email")).toBeVisible();
  await expect(p).toHaveURL(portal);
  await p.goto(`/portal/agreements/expired?business=${beta}`);
  await expect(p).toHaveURL(portal);
  await buyer.context.close();
});
