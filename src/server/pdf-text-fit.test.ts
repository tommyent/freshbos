/**
 * Text fitting in the hand-written PDFs: with long French and German labels, long names and
 * 999,999,999.99 amounts, no two text runs of an invoice, estimate, proposal, statement or agreement
 * overlap, every run stays on the page, and header labels wrap at their own size instead of shrinking.
 */
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vite-plus/test";
import { businessSettings, clients, estimates, invoices } from "../db/schema";
import {
  generateAgreementPdfBuffer,
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  renderEstimatePdfHtml,
  renderInvoicePdfHtml,
} from "./services/pdf-service";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";
import { overlappingTextBoxes, pdfTextBoxes } from "./pdf-test-text";
import type { PdfTextBox } from "./pdf-test-text";
import { encodePngRgb } from "./services/document-logo";
import { parsePng } from "./services/pdf-image";
import { DOCUMENT_LANGUAGES, documentTranslator } from "../shared/document-i18n";

let t: ReturnType<typeof createTestApp> | undefined;
afterEach(() => {
  t?.close();
  t = undefined;
});

const BIG = "999999999.99";
const LONG_ORG = "Ölwerk Großhandelsgesellschaft für Industriebedarf und Anlagenbau mbH & Co. KG";

async function setup(language: string) {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  t.db
    .update(businessSettings)
    .set({
      companyName: "Acme Internationale Beratungsgesellschaft für Gestaltung und Entwicklung",
      street: "Rue de la Longue Adresse Fictive Numéro Cent Vingt-Trois, Bâtiment B",
      city: "Saint-Rémy-de-Provence",
      phone: "+33 1 23 45 67 89",
      email: "facturation.internationale@example.com",
    })
    .run();
  t.db
    .insert(clients)
    .values({
      sourceId: "c1",
      organization: LONG_ORG,
      firstName: "Jane",
      lastName: "Example-Doppelname-Mustermann",
      email: "jane@example.com",
      pStreet: "Industriestraße 1234, Gebäude Nord, Eingang Süd, Hinterhof",
      pCity: "Frankfurt am Main",
      pCountry: "DE",
      currencyCode: "EUR",
      language,
      rawJson: {},
    })
    .run();
  const line = {
    name: "Vollständige Neugestaltung der Unternehmenswebseite mit Mehrsprachigkeit und Barrierefreiheit",
    description: "Konzeption, Gestaltung, Umsetzung und Qualitätssicherung",
    qty: 1,
    unit_cost: BIG,
    amount: BIG,
  };
  t.db
    .insert(invoices)
    .values({
      sourceId: "i1",
      invoiceNumber: "RE-2026-000000001234",
      poNumber: "Bestellung-2026-ABCDEFGH-0001",
      clientSourceId: "c1",
      status: "sent",
      currencyCode: "EUR",
      amount: BIG,
      outstanding: BIG,
      createDate: "2026-09-30",
      dueDate: "2026-12-31",
      rawJson: { lines: [line] },
    })
    .run();
  for (const [sourceId, documentType] of [
    ["e1", "estimate"],
    ["e2", "proposal"],
  ]) {
    t.db
      .insert(estimates)
      .values({
        sourceId,
        estimateNumber: "AN-2026-000000001234",
        clientSourceId: "c1",
        status: "sent",
        currencyCode: "EUR",
        amount: BIG,
        createDate: "2026-09-30",
        rawJson: {
          lines: [line],
          documentType,
          dueDate: "2026-12-31",
          proposalSections: [{ title: "Überblick", content: "<p>Ein langer Absatz.</p>" }],
        },
      })
      .run();
  }
  return t;
}

function check(bytes: Uint8Array | Buffer | null, what: string): PdfTextBox[] {
  expect(bytes, what).toBeTruthy();
  const boxes = pdfTextBoxes(new Uint8Array(bytes!));
  expect(boxes.length, what).toBeGreaterThan(5);
  expect(overlappingTextBoxes(boxes), what).toEqual([]);
  for (const b of boxes) {
    expect(b.x, `${what}: ${b.text}`).toBeGreaterThanOrEqual(40);
    expect(b.x + b.width, `${what}: ${b.text}`).toBeLessThanOrEqual(572);
    expect(b.fontSize, `${what}: ${b.text}`).toBeGreaterThanOrEqual(6);
  }
  return boxes;
}

describe("PDF text fitting", () => {
  it("keeps payment terms on the page with a Modern banner and a full billing address", async () => {
    const t = await setup("en");
    const brand = await t.request("PUT", "/api/settings/brand", { template: "band", font: "mono" });
    expect(brand.status).toBe(200);
    t.db
      .update(clients)
      .set({
        pStreet2: "Accounts Payable Department, Building West",
        pProvince: "Hessen",
        pCode: "60311",
        phone: "+49 69 555 0100",
        vatNumber: "DE123456789",
        email: "accounts.payable.department@example.com",
      })
      .run();
    const banner = await parsePng(
      await encodePngRgb({ width: 4, height: 1, rgb: new Uint8Array(12) }),
    );
    expect(banner).toBeTruthy();
    const boxes = check(generateInvoicePdfBuffer(t.db, "i1", { banner }), "Modern with banner");
    expect(boxes.find((b) => b.text === "Net 92")?.y).toBeGreaterThanOrEqual(64);
  });

  it("shows a time line's quantity to four decimals, without repricing it", async () => {
    const t = await setup("en");
    const lines = [
      { name: "A minute", qty: 0.016667, unit_cost: "150.00", amount: "2.50" },
      { name: "An hour and a half", qty: 1.5, unit_cost: "150.00", amount: "225.00" },
    ];
    t.db.update(invoices).set({ rawJson: { lines } }).run();
    t.db.update(estimates).set({ rawJson: { lines } }).run();
    for (const [what, bytes, html] of [
      ["invoice", generateInvoicePdfBuffer(t.db, "i1"), renderInvoicePdfHtml(t.db, "i1")],
      ["estimate", generateEstimatePdfBuffer(t.db, "e1"), renderEstimatePdfHtml(t.db, "e1")],
    ] as const) {
      const drawn = check(bytes, what).map((b) => b.text);
      expect(drawn, what).toEqual(expect.arrayContaining(["0.0167", "€2.50", "1.5", "€225.00"]));
      expect(html, what).toContain('<td class="num">0.0167</td>');
      expect(html, what).toContain('<td class="num">1.5</td>');
      expect(`${drawn.join(" ")} ${html}`, what).not.toContain("0.016667");
    }
  });

  for (const language of DOCUMENT_LANGUAGES) {
    it.each(["simple", "band", "classic"])(
      `keeps every text run apart and on the page (${language}, %s)`,
      async (template) => {
        const t = await setup(language);
        expect((await t.request("PUT", "/api/settings/brand", { template })).status).toBe(200);
        const invoice = check(generateInvoicePdfBuffer(t.db, "i1"), `${language} invoice`);
        check(generateEstimatePdfBuffer(t.db, "e1"), `${language} estimate`);
        const proposal = check(generateEstimatePdfBuffer(t.db, "e2"), `${language} proposal`);
        const statement = check(
          generateClientStatementPdfBuffer(t.db, "c1"),
          `${language} statement`,
        );
        check(
          generateAgreementPdfBuffer(t.db, {
            sourceId: "a1",
            number: "AGR-0001",
            title: "Rahmenvertrag über die Erbringung von Beratungs- und Entwicklungsleistungen",
            contentHtml: "<p>Die Parteien vereinbaren Folgendes.</p>",
            contentHash: "a".repeat(64),
            language,
            clientName: LONG_ORG,
            effectiveDate: "2026-10-01",
            signers: [
              {
                name: "Jane Example-Doppelname-Mustermann von und zu Beispielhausen",
                email: "jane.example-doppelname-mustermann@example.com",
                signedAt: "2026-10-02T10:11:12Z",
                type: "typed",
                text: "Jane Example-Doppelname-Mustermann von und zu Beispielhausen",
                image: null,
              },
            ],
            countersign: null,
            events: [
              {
                at: "2026-10-02T10:11:12Z",
                text: "Signed by Jane Example-Doppelname-Mustermann",
                details: "203.0.113.7 · Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)",
              },
            ],
          }),
          `${language} agreement`,
        );
        // Header labels keep their size: they wrap rather than shrink.
        for (const [what, boxes] of [
          ["invoice", invoice],
          ["proposal", proposal],
          ["statement", statement],
        ] as const) {
          // The labels at the top of the first page, up to the lines: every word of each at full size.
          const T = documentTranslator(language);
          const keys = {
            invoice: ["billedTo", "dateOfIssue", "dueDate", "paymentTermsLabel", "invoiceNumber"],
            proposal: [
              "preparedFor",
              "dateOfIssue",
              "validUntil",
              "proposalNumber",
              "proposalTotal",
            ],
            statement: [
              "statementFor",
              "statementDate",
              "totalInvoiced",
              "totalPaid",
              "balanceDue",
            ],
          } as const;
          const labels = boxes.filter((b) => b.page === 1 && b.fontSize === 8.6);
          const text = labels.map((l) => l.text).join(" ");
          // Classic shows the client's address without a label, as on the page.
          for (const key of keys[what].slice(template === "classic" ? 1 : 0))
            for (const word of T(key).split(/[\s-]+/))
              expect(text, `${what}: ${key}`).toContain(word);
        }
      },
    );
  }

  it.each([
    ["modern", false],
    ["simple", false],
    ["classic", false],
    ["band", true],
  ])("draws the labels as the %s page does (bold: %s)", async (templateStyle, bold) => {
    const t = await setup("de");
    const raw = t.db.select().from(invoices).get()!.rawJson as object;
    const style = { templateStyle, styleOverride: true };
    t.db
      .update(invoices)
      .set({ rawJson: { ...raw, ...style }, notes: "Danke!", terms: "30 Tage" })
      .run();
    const boxes = check(generateInvoicePdfBuffer(t.db, "i1"), templateStyle);
    const labels = boxes.filter((b) => b.text === "Fälligkeitsdatum");
    expect(labels).toHaveLength(1);
    expect(labels[0].bold).toBe(bold);
    // The amount at the top is larger, and regular except in Classic; the one at the bottom is bold.
    const amounts = boxes.filter((b) => b.text.includes("999.999.999,99"));
    expect(amounts.find((b) => b.fontSize > 10)?.bold).toBe(templateStyle === "classic");
    expect(amounts.at(-1)?.bold).toBe(true);
    // Notes and terms stand side by side, as on the page.
    const [notes, terms] = ["Danke!", "30 Tage"].map((s) => boxes.find((b) => b.text === s)!);
    expect(terms.y).toBe(notes.y);
    expect(terms.x).toBeGreaterThan(notes.x + (templateStyle === "band" ? 140 : 200));
  });

  it("breaks a long unbroken line description (a pasted link) inside its column, losing none of it", async () => {
    const t = await setup("en");
    const link = `https://example.com/files/${"0123456789abcdef".repeat(16)}?END`;
    const lines = [{ name: "Link", description: link, qty: 1, unit_cost: "1.00", amount: "1.00" }];
    t.db.update(invoices).set({ rawJson: { lines } }).where(eq(invoices.sourceId, "i1")).run();
    t.db.update(estimates).set({ rawJson: { lines } }).where(eq(estimates.sourceId, "e1")).run();
    for (const [what, bytes] of [
      ["invoice", generateInvoicePdfBuffer(t.db, "i1")],
      ["estimate", generateEstimatePdfBuffer(t.db, "e1")],
    ] as const) {
      const pieces = check(bytes, what).filter((b) => b.text.length > 8 && link.includes(b.text));
      expect(pieces.map((b) => b.text).join(""), what).toBe(link);
      // The description column: 278pt from x = 48.
      for (const b of pieces) expect(b.x + b.width, `${what}: ${b.text}`).toBeLessThanOrEqual(326);
    }
  });

  it("fits a payment link in the notes column without writing over the terms", async () => {
    const t = await setup("en");
    const notes = `https://example.com/pay/${"0123456789abcdef".repeat(3)}`;
    t.db.update(invoices).set({ notes, terms: "Due in 30 days" }).run();
    const boxes = check(generateInvoicePdfBuffer(t.db, "i1"), "invoice");
    expect(boxes.find((b) => b.text === notes)).toBeDefined();
  });

  it("keeps a long link in the notes or terms on the page, whether it shrinks or breaks", async () => {
    const t = await setup("en");
    // Too wide for the page at the notes' 9pt: the first fits at 6pt or more, the second doesn't.
    const notes = `https://example.com/pay/${"0123456789abcdef".repeat(6)}?NOTES`;
    const terms = `https://example.com/terms/${"fedcba9876543210".repeat(16)}?TERMS`;
    t.db.update(invoices).set({ notes, terms }).where(eq(invoices.sourceId, "i1")).run();
    t.db.update(estimates).set({ notes, terms }).where(eq(estimates.sourceId, "e1")).run();
    for (const [what, bytes] of [
      ["invoice", generateInvoicePdfBuffer(t.db, "i1")],
      ["estimate", generateEstimatePdfBuffer(t.db, "e1")],
    ] as const) {
      const drawn = check(bytes, what)
        .map((b) => b.text)
        .join("");
      expect(drawn, what).toContain(notes);
      expect(drawn, what).toContain(terms);
    }
  });

  it("keeps a mixed Unicode and CJK unbroken link inside the page when no CJK font is loaded", async () => {
    const t = await setup("en");
    const link = `https://example.com/${"café_őș_👩‍💻_株式会社_".repeat(12)}?END`;
    t.db.update(invoices).set({ notes: link }).where(eq(invoices.sourceId, "i1")).run();
    t.db.update(estimates).set({ notes: link }).where(eq(estimates.sourceId, "e1")).run();
    for (const [what, bytes] of [
      ["invoice", generateInvoicePdfBuffer(t.db, "i1")],
      ["estimate", generateEstimatePdfBuffer(t.db, "e1")],
    ] as const) {
      check(bytes, what);
    }
  });

  it("keeps bold proposal headings and agreement titles inside the page margin", async () => {
    const t = await setup("en");
    const longWord = `https://example.com/${"0123456789abcdef".repeat(16)}?END`;
    const midWord = "X".repeat(65);
    const title =
      "Phase 1: Planning, discovery and development of the replacement invoicing and scheduling system for all staff in the new office";
    t.db
      .update(estimates)
      .set({
        rawJson: {
          lines: [],
          documentType: "proposal",
          proposalSections: [{ title, content: `<h3>${longWord}</h3><h3>${midWord}</h3>` }],
        },
      })
      .where(eq(estimates.sourceId, "e2"))
      .run();
    const proposal = check(generateEstimatePdfBuffer(t.db, "e2"), "proposal");
    expect(
      proposal
        .filter((b) => b.bold)
        .map((b) => b.text)
        .join(" "),
    ).toContain(title);
    for (const b of proposal) expect(b.x + b.width, `proposal: ${b.text}`).toBeLessThanOrEqual(565);
    for (const [label, title] of [
      ["long", longWord],
      ["mid", midWord],
    ] as const) {
      const agreement = check(
        generateAgreementPdfBuffer(t.db, {
          sourceId: `a-${label}`,
          number: "AGR-1",
          title,
          contentHtml: "<p>Body.</p>",
          contentHash: "a".repeat(64),
          language: "en",
          clientName: "Acme",
          effectiveDate: "2026-10-01",
          signers: [],
          countersign: null,
          // An email address is one long word too, beside the details column.
          events: [
            {
              at: "2026-10-01T12:00:00Z",
              text: "Sent to Jane Doe <jane.featherstonehaugh-doe@accounts.example.com>",
              details:
                "IP 203.0.113.7 · Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
            },
          ],
        }),
        `agreement-${label}`,
      );
      for (const b of agreement) {
        expect(b.x + b.width, `agreement-${label}: ${b.text}`).toBeLessThanOrEqual(565);
      }
    }
  });

  it("continues a line item taller than a page on the next page, losing none of it", async () => {
    const t = await setup("en");
    const steps = Array.from({ length: 120 }, (_, i) => `Step ${i + 1}`);
    const lines = [
      { name: "Setup", description: "", qty: 1, unit_cost: "1.00", amount: "1.00" },
      { name: "Log", description: steps.join("\n"), qty: 7, unit_cost: "3.00", amount: "21.00" },
      { name: "Wrap-up", description: "", qty: 1, unit_cost: "1.00", amount: "1.00" },
    ];
    t.db.update(invoices).set({ rawJson: { lines } }).where(eq(invoices.sourceId, "i1")).run();
    t.db.update(estimates).set({ rawJson: { lines } }).where(eq(estimates.sourceId, "e1")).run();
    for (const [what, bytes] of [
      ["invoice", generateInvoicePdfBuffer(t.db, "i1")],
      ["estimate", generateEstimatePdfBuffer(t.db, "e1")],
    ] as const) {
      const boxes = check(bytes, what);
      const drawn = boxes.filter((b) => /^(Step \d+|Setup|Log|Wrap-up|€21\.00)$/.test(b.text));
      // In order, the line's own amount once, and all of it above the page's footer.
      expect(
        drawn.map((b) => b.text).filter((text) => text !== "€21.00"),
        what,
      ).toEqual(["Setup", "Log", ...steps, "Wrap-up"]);
      expect(drawn.filter((b) => b.text === "€21.00").length, what).toBe(1);
      for (const b of drawn) expect(b.y, `${what}: ${b.text}`).toBeGreaterThanOrEqual(64);
    }
  });
});
