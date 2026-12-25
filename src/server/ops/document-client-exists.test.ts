/**
 * An invoice, estimate or credit must be for one of the business's clients (#1397): a made-up
 * `clientSourceId` was saved as given and left the record on no real client. Projects already
 * refused this; a record already on a client keeps it.
 */
import { afterEach, describe, expect, it } from "vite-plus/test";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "../test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

async function setup() {
  t = createTestApp();
  await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER });
  const app = t;
  const client = async (organization: string) =>
    (await app.request("POST", "/api/resources/clients", { organization })).json.data
      .sourceId as string;
  return { app, acme: await client("Acme Inc."), globex: await client("Globex Corp.") };
}

const LINES = [{ name: "Work", qty: 1, unitCost: 100 }];
const CASES = [
  ["invoices", "invoice"],
  ["estimates", "estimate"],
  ["creditNotes", "credit"],
] as const;

describe("a document's client must exist", () => {
  for (const [resource, noun] of CASES) {
    it(`refuses a new ${noun} for a client that doesn't exist`, async () => {
      const { app, acme } = await setup();
      for (const body of [
        { clientSourceId: "999999" },
        { customerid: 999999 },
        { clientid: "999999" },
        { [noun === "credit" ? "credit_note" : noun]: { clientSourceId: "999999" } },
      ]) {
        const res = await app.request("POST", `/api/resources/${resource}`, {
          ...body,
          lines: LINES,
        });
        expect(res.status, JSON.stringify(body)).toBe(400);
        expect(res.json.error).toBe(`Choose one of your clients for this ${noun}`);
      }
      const list = await app.request("GET", `/api/resources/${resource}`);
      expect(list.json.data).toHaveLength(0);
      const ok = await app.request("POST", `/api/resources/${resource}`, {
        clientSourceId: acme,
        lines: LINES,
      });
      expect(ok.status, JSON.stringify(ok.json)).toBe(201);
    });

    it(`refuses moving a ${noun} to a client that doesn't exist, and keeps its client`, async () => {
      const { app, acme } = await setup();
      const id = (
        await app.request("POST", `/api/resources/${resource}`, {
          clientSourceId: acme,
          lines: LINES,
        })
      ).json.data.sourceId as string;
      const moved = await app.request("PUT", `/api/resources/${resource}/${id}`, {
        clientSourceId: "999999",
      });
      expect(moved.status).toBe(400);
      expect(moved.json.error).toBe(`Choose one of your clients for this ${noun}`);
      const saved = (await app.request("GET", `/api/resources/${resource}/${id}`)).json.data;
      expect(saved.clientSourceId).toBe(acme);
      // Saving with the client it already has is fine.
      const same = await app.request("PUT", `/api/resources/${resource}/${id}`, {
        clientSourceId: acme,
        notes: "Thanks",
      });
      expect(same.status, JSON.stringify(same.json)).toBe(200);
    });
  }

  it("still moves an invoice or estimate to another real client", async () => {
    const { app, acme, globex } = await setup();
    for (const resource of ["invoices", "estimates"]) {
      const id = (
        await app.request("POST", `/api/resources/${resource}`, {
          clientSourceId: acme,
          lines: LINES,
        })
      ).json.data.sourceId as string;
      const moved = await app.request("PUT", `/api/resources/${resource}/${id}`, {
        clientSourceId: globex,
      });
      expect(moved.status, JSON.stringify(moved.json)).toBe(200);
      expect(moved.json.data.clientSourceId).toBe(globex);
    }
  });
});
