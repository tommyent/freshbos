// PayPal's access token is cached for the whole isolate, which two businesses of one install can
// share (src/server/module-state.test.ts). It belongs to the secret that earned it: credentials with
// another secret sign in themselves. A fake PayPal, no network. Fictional data only.
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { clearPayPalTokens } from "../paypal";
import { createTypedResource } from "../repositories/resources";
import { getOrCreatePublicToken } from "../services/auth-store";
import { createSecondBusiness, createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

type App = ReturnType<typeof createTestApp>;
const apps: App[] = [];
afterEach(() => {
  for (const a of apps.splice(0).reverse()) a.close();
  vi.unstubAllGlobals();
  clearPayPalTokens();
});

const RIGHT = `Basic ${btoa("shared-client-id:right-secret")}`;

/** PayPal: gives a token only for the right secret, and makes orders for that token. */
function fakePayPal() {
  const signIns: string[] = [];
  let orders = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string | URL, init?: RequestInit) => {
      const { pathname } = new URL(String(url));
      const auth = new Headers(init?.headers).get("Authorization") ?? "";
      if (pathname === "/v1/oauth2/token") {
        signIns.push(auth === RIGHT ? "right" : "wrong");
        return auth === RIGHT
          ? Response.json({ access_token: "token-of-the-right-secret", expires_in: 32400 })
          : Response.json(
              { error: "invalid_client", error_description: "Client Authentication failed" },
              { status: 401 },
            );
      }
      if (pathname === "/v2/checkout/orders" && auth === "Bearer token-of-the-right-secret") {
        const unit = JSON.parse(String(init?.body)).purchase_units[0];
        orders += 1;
        const id = `ORDER${orders}`;
        return Response.json(
          {
            id,
            status: "PAYER_ACTION_REQUIRED",
            links: [{ rel: "payer-action", href: `https://www.sandbox.paypal.com/x?token=${id}` }],
            purchase_units: [{ custom_id: unit.custom_id, amount: unit.amount }],
          },
          { status: 201 },
        );
      }
      return Response.json({ message: "Unexpected request" }, { status: 400 });
    }),
  );
  return { signIns, orders: () => orders };
}

async function saveSecret(t: App, secret: string) {
  const res = await t.request("PUT", "/api/settings/payments", {
    password: TEST_OWNER.password,
    paypal: true,
    paypalClientId: "shared-client-id",
    paypalClientSecret: secret,
    paypalWebhookId: "WH-1",
    paypalSandbox: true,
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
}

/** A client opens a new invoice's page and presses Pay with PayPal: whether they can pay. */
async function canPay(t: App) {
  const id = (row: unknown) => String((row as Record<string, unknown>).sourceId);
  const client = id(createTypedResource(t.db, "clients", { organization: "Globex Ltd." }));
  const invoice = id(
    createTypedResource(t.db, "invoices", {
      clientSourceId: client,
      status: "sent",
      createDate: "2027-01-01",
      dueDate: "2027-01-31",
      lines: [{ name: "Consulting", qty: 1, unitCost: "100.00" }],
    }),
  );
  const token = getOrCreatePublicToken(t.sqlite, "invoice", invoice);
  return (await t.request("POST", `/api/public/invoices/${token}/paypal`, {})).status === 200;
}

async function start(t: App, email = TEST_OWNER.email) {
  apps.push(t);
  const res = await t.request("POST", "/api/setup", {
    business: TEST_BUSINESS,
    owner: { ...TEST_OWNER, email },
  });
  expect(res.status, JSON.stringify(res.json)).toBe(200);
  return t;
}

describe("PayPal's cached access token", () => {
  it("is used again while the credentials stay the same", async () => {
    const paypal = fakePayPal();
    const t = await start(createTestApp());
    await saveSecret(t, "right-secret");
    expect([await canPay(t), await canPay(t)]).toEqual([true, true]);
    expect(paypal.signIns).toEqual(["right"]);
  });

  it("isn't given to a second business that has the same client ID and a wrong secret", async () => {
    const paypal = fakePayPal();
    const a = await start(createTestApp());
    const b = await start(createSecondBusiness(a), "sam@example.com");
    await saveSecret(a, "right-secret");
    await saveSecret(b, "wrong-secret");
    expect([await canPay(a), await canPay(b)]).toEqual([true, false]);
    expect(paypal.signIns).toEqual(["right", "wrong"]);
    expect(paypal.orders()).toBe(1);
  });

  it("isn't used after the same business saves another secret", async () => {
    const paypal = fakePayPal();
    const t = await start(createTestApp());
    await saveSecret(t, "right-secret");
    expect(await canPay(t)).toBe(true);
    await saveSecret(t, "mistyped-secret");
    expect(await canPay(t)).toBe(false);
    expect(paypal.signIns).toEqual(["right", "wrong"]);
  });
});
