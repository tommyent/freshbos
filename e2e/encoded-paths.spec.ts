// An address written another way (a percent-encoded letter, a trailing encoded space) reaches the same
// route in the built Worker, so it gets the same permission answer. Fictional data only.
import type { Browser, Page } from "@playwright/test";
import { clientFromOwnAddress } from "./client-helpers";
import {
  api,
  createClient,
  createInvoice,
  expect,
  simulatedEmailsSince,
  test,
  uniq,
} from "./helpers";

/** Invites a member as the owner and accepts it in a browser of their own. */
async function memberPage(owner: Page, browser: Browser, role: string, customPermissions = {}) {
  const invite = await api(owner, "POST", "/api/team-members", {
    firstName: "Casey",
    lastName: "Member",
    email: `${uniq("casey").replaceAll(/\W+/g, "-").toLowerCase()}@example.com`,
    role,
    customPermissions,
  });
  const { page, context } = await clientFromOwnAddress(browser);
  await page.goto(invite.inviteUrl);
  await api(page, "POST", "/api/auth/reset-password", {
    token: new URL(invite.inviteUrl).searchParams.get("reset"),
    password: `pw-${crypto.randomUUID()}`,
  });
  await page.goto("/");
  return { page, context };
}

/** Calls the API from the page itself, as the browser sends it. */
const statusFromPage = (page: Page, method: string, path: string, body?: unknown) =>
  page.evaluate(
    async ([m, p, b]) => {
      const res = await fetch(p!, {
        method: m!,
        headers: b ? { "Content-Type": "application/json" } : {},
        body: b,
      });
      return res.status;
    },
    [method, path, body === undefined ? undefined : JSON.stringify(body)] as const,
  );

test("an Admin without Invoices can't read or make invoices", async ({ page, browser }) => {
  const client = await createClient(page);
  await createInvoice(page, client.sourceId, 750);
  const member = await memberPage(page, browser, "admin", { modules: { invoices: false } });
  const invoice = {
    clientSourceId: client.sourceId,
    lines: [{ name: "Made without permission", qty: 1, unitCost: 5 }],
  };
  for (const name of ["invoices", "%69nvoices", "invoices%20", "%69nvoices%20"]) {
    const path = `/api/resources/${name}`;
    expect(await statusFromPage(member.page, "GET", path), path).toBe(403);
    expect(await statusFromPage(member.page, "POST", path, invoice), path).toBe(403);
  }
  await member.context.close();
  const { data } = await api(page, "GET", "/api/resources/invoices");
  const stored = data.filter((i: any) => i.clientSourceId === client.sourceId);
  expect(stored).toHaveLength(1);
});

test("a Manager can't countersign an agreement the client signed", async ({ page, browser }) => {
  const client = await createClient(page);
  const title = uniq("Services agreement");
  const { data: created } = await api(page, "POST", "/api/agreements", {
    title,
    bodyHtml: "<p>The designer builds a website.</p>",
    clientSourceId: client.sourceId,
    signers: [{ name: "Jane Client", email: client.email }],
    requiresCountersign: true,
  });
  const since = Date.now() - 1000;
  await api(page, "POST", `/api/agreements/${created.sourceId}/send`, {});
  let link: string | undefined;
  await expect
    .poll(() => {
      link = simulatedEmailsSince(since)
        .filter((text) => text.includes(`"${title}"`))
        .map((text) => /https?:\/\/\S+\/sign\/\S+/.exec(text)?.[0])
        .find(Boolean);
      return link;
    })
    .toBeTruthy();
  const signer = await clientFromOwnAddress(browser);
  await signer.page.goto(link!);
  await signer.page.getByRole("textbox", { name: "Type your full name" }).fill("Jane Client");
  await signer.page.getByRole("checkbox", { name: /legal equivalent of my handwritten/ }).check();
  await signer.page.getByRole("button", { name: "Sign", exact: true }).click();
  const status = async () =>
    (await api(page, "GET", `/api/agreements/${created.sourceId}`)).data.status;
  await expect.poll(status).toBe("awaiting_countersign");
  await signer.context.close();

  const manager = await memberPage(page, browser, "manager");
  const signature = { signature: { type: "typed", text: "Casey Member" }, consent: true };
  for (const action of ["countersign", "%63ountersign", "countersign%20"]) {
    const path = `/api/agreements/${created.sourceId}/${action}`;
    expect(await statusFromPage(manager.page, "POST", path, signature), path).toBe(403);
  }
  await manager.context.close();
  expect(await status()).toBe("awaiting_countersign");
});
