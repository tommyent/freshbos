/**
 * Arabic, Hebrew, Devanagari and Thai in PDFs (#848): the letters are shaped (HarfBuzz), lines run in
 * the right order, wrap and fit, and copy out as they were typed. Other documents don't change.
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { clients, estimates, invoices } from "../db/schema";
import { overlappingTextBoxes, pdfTextBoxes } from "./pdf-test-text";
import {
  embeddedFont,
  embeddedGlyphWidth,
  EmbeddedFontUse,
  loadShapedFonts,
  parseTrueType,
  setDocumentCjkFonts,
  setPdfFontSource,
  shapedFonts,
} from "./services/pdf-font";
import {
  generateAgreementPdfBuffer,
  generateClientStatementPdfBuffer,
  generateEstimatePdfBuffer,
  generateInvoicePdfBuffer,
  generateReportPdfBuffer,
  pdfWithFonts,
} from "./services/pdf-service";
import { configurePdfShaper, layOutLine } from "./services/pdf-shaper";
import { createTestApp, TEST_BUSINESS, TEST_OWNER } from "./test-utils";

let t: ReturnType<typeof createTestApp> | undefined;
/** The font files read, and how often the shaper was started. */
let read: string[] = [];
let started = 0;

const fontFromDisk = async (path: string) =>
  new Uint8Array(await readFile(new URL(`../../public${path}`, import.meta.url)));

beforeEach(() => {
  read = [];
  started = 0;
  setPdfFontSource(async (path) => {
    read.push(path);
    return fontFromDisk(path);
  });
  configurePdfShaper(async () => {
    started += 1;
    const wasm = createRequire(import.meta.url).resolve("harfbuzzjs/dist/harfbuzz.wasm");
    return new WebAssembly.Module(await readFile(wasm));
  });
});
afterEach(() => {
  t?.close();
  t = undefined;
  setPdfFontSource(null);
  configurePdfShaper(null);
  setDocumentCjkFonts([]);
  vi.restoreAllMocks();
});

async function setup(organization: string, names: string[], notes = "") {
  t = createTestApp();
  expect(
    (await t.request("POST", "/api/setup", { business: TEST_BUSINESS, owner: TEST_OWNER })).status,
  ).toBe(200);
  const lines = names.map((name) => ({ name, qty: 1, unit_cost: "10.00", amount: "10.00" }));
  const doc = {
    clientSourceId: "c1",
    status: "sent",
    currencyCode: "USD",
    amount: "10.00",
    createDate: "2026-03-05",
    notes,
    rawJson: { lines },
  };
  t.db.insert(clients).values({ sourceId: "c1", organization, rawJson: {} }).run();
  t.db
    .insert(invoices)
    .values({ ...doc, sourceId: "i1", invoiceNumber: "1042", outstanding: "10.00" })
    .run();
  t.db
    .insert(estimates)
    .values({ ...doc, sourceId: "e1", estimateNumber: "7" })
    .run();
  return t.db;
}

async function invoicePdf(organization: string, names: string[], notes = ""): Promise<Buffer> {
  const db = await setup(organization, names, notes);
  return (await pdfWithFonts(() => generateInvoicePdfBuffer(db, "i1")))!;
}

/** The text of each line as it is drawn, from left to right. */
const drawn = (pdf: Uint8Array) => pdfTextBoxes(pdf).map((box) => box.text);
/** What a reader that reverses right-to-left text copies out of a line that has nothing else. */
const reversed = (text: string) => Array.from(text).reverse().join("");
/** The text and language each Span gives a screen reader. */
function spoken(pdf: Buffer): Array<{ text: string; lang?: string }> {
  const spans = pdf
    .toString("latin1")
    .matchAll(/\/S \/Span(?: \/Lang \((\w+)\))? \/ActualText <FEFF([0-9A-F]+)>/g);
  return Array.from(spans, ([, lang, hex]) => ({
    text: String.fromCharCode(...hex.match(/.{4}/g)!.map((h) => Number.parseInt(h, 16))),
    ...(lang ? { lang } : {}),
  }));
}

/** `line` laid out in the regular font, and only its shaped clusters. */
async function clustersOf(line: string) {
  setDocumentCjkFonts(await loadShapedFonts(line));
  const { pieces, width } = layOutLine(
    line,
    shapedFonts(),
    (ch) => embeddedGlyphWidth(ch, false) ?? 0,
  );
  const clusters = pieces.flatMap((piece) => (typeof piece === "string" ? [] : piece.clusters));
  return { pieces, width, clusters };
}

describe("shaping", () => {
  it("joins Arabic letters, from right to left", async () => {
    const { clusters } = await clustersOf("ببب");
    expect(clusters.map((c) => c.text)).toEqual(["ب", "ب", "ب"]);
    // The same letter at the end, in the middle and at the start of the word: three shapes, none of
    // them the letter on its own.
    const alone = (await clustersOf("ب")).clusters[0];
    const shapes = [alone, ...clusters].map((c) => c.glyphs.map((g) => g.gid).join());
    expect(new Set(shapes).size).toBe(4);
    // Lam and alef are drawn as one.
    const ligature = (await clustersOf("لا")).width;
    expect(ligature).toBeLessThan((await clustersOf("ل")).width + (await clustersOf("ا")).width);
  });

  it("keeps Arabic joined up to where the font changes, and apart at a zero-width non-joiner", async () => {
    const shape = async (line: string) =>
      (await clustersOf(line)).clusters.map((c) => c.glyphs.map((g) => g.gid).join());
    const [last, first] = await shape("بب");
    const alone = (await shape("ب"))[0];
    expect(await shape("ب\u200Cب")).toEqual([alone, alone]);
    expect(await shape("بب x")).toEqual([last, first]);
  });

  it("keeps a zero-width joiner after an Arabic vowel mark when emoji are stripped", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setPdfFontSource(async (path) => (path.includes("emoji") ? null : fontFromDisk(path)));
    const pdf = await invoicePdf("Acme", ["بَ\u200Dب 🚀"]);
    expect(spoken(pdf)).toContainEqual({ text: "بَ\u200Dب", lang: "ar" });
  });

  it("draws Hebrew from right to left, with its points", async () => {
    const { clusters } = await clustersOf("שלום");
    expect(clusters.map((c) => c.text)).toEqual(["ם", "ו", "ל", "ש"]);
    const pointed = await clustersOf("שָׁלוֹם");
    // Normalized: a point can trade places with another point of the same letter.
    const copied = reversed(pointed.clusters.map((c) => c.text).join(""));
    expect(copied.normalize("NFC")).toBe("שָׁלוֹם".normalize("NFC"));
    // Points take no room.
    expect(pointed.width).toBe((await clustersOf("שלום")).width);
  });

  it("builds Devanagari syllables: conjuncts, and a vowel sign drawn before its letter", async () => {
    const [ki] = (await clustersOf("कि")).clusters;
    const [ka] = (await clustersOf("क")).clusters;
    expect(ki.text).toBe("कि");
    expect(ki.glyphs).toHaveLength(2);
    expect(ki.glyphs[1].gid).toBe(ka.glyphs[0].gid);
    expect(ki.glyphs[1].x).toBeGreaterThan(ki.glyphs[0].x);
    // क + virama + ष is one letter, not three.
    const { clusters } = await clustersOf("क्ष");
    expect(clusters).toHaveLength(1);
    expect(clusters[0].glyphs).toHaveLength(1);
  });

  it("stacks Thai vowels and tone marks over their letter", async () => {
    const { clusters, width } = await clustersOf("ที่");
    expect(clusters.map((c) => c.text)).toEqual(["ที่"]);
    expect(clusters[0].glyphs).toHaveLength(3);
    expect(width).toBe((await clustersOf("ท")).width);
    // The tone mark goes higher over a vowel than straight over the letter.
    const over = (await clustersOf("ท่")).clusters[0].glyphs[1];
    const tone = clusters[0].glyphs[2];
    expect([tone.gid, tone.y]).not.toEqual([over.gid, over.y]);
  });

  it("puts a line of mixed directions in order, with brackets facing the right way", async () => {
    const order = async (line: string) =>
      (await clustersOf(line)).pieces
        .map((p) => (typeof p === "string" ? p : p.clusters.map((c) => c.text).join("")))
        .join("");
    expect(await order("Paid by שלום (Acme) 2026")).toBe("Paid by םולש (Acme) 2026");
    expect(await order("שלום (Acme) 2026")).toBe("2026 (Acme) םולש");
    expect(await order("(שלום)")).toBe("(םולש)");
  });
});

describe("the embedded font", () => {
  it("holds a letter and its marks as one glyph, with the marks in place", async () => {
    const { clusters } = await clustersOf("ที่");
    const font = shapedFonts().get("thai")!;
    const use = new EmbeddedFontUse(embeddedFont(false), [font]);
    expect(use.encodeShaped(font, clusters)).toBe("<0001>");
    expect(use.encodeShaped(font, clusters)).toBe("<0001>");
    const { rest } = use.objects(1);
    expect(rest[0]).toContain(`/W [1 [${clusters[0].advance}]]`);
    const file = /stream\n([\s\S]*)\nendstream$/.exec(rest[2])![1];
    const embedded = parseTrueType(
      Uint8Array.from(file, (ch) => ch.charCodeAt(0)),
      "embedded",
    );
    const at = embedded.tables.get("glyf")!.offset + embedded.loca[1];
    const view = new DataView(embedded.bytes.buffer, embedded.bytes.byteOffset + at);
    expect(view.getInt16(0)).toBe(-1); // a composite glyph
    const offsets = clusters[0].glyphs.map((_, i) => [
      view.getInt16(14 + i * 8),
      view.getInt16(16 + i * 8),
    ]);
    expect(offsets).toEqual(clusters[0].glyphs.map(({ x, y }) => [x, y]));
  });
});

describe("documents", () => {
  const MIXED = "Invoice 1042 for شركة الأمل paid";

  it("prints a mixed line, and all four scripts, on every kind of PDF", async () => {
    const names = [MIXED, "עיצוב אתר", "हिन्दी डिज़ाइन", "ออกแบบเว็บไซต์"];
    const db = await setup(MIXED, names);
    const render = async (draw: () => Buffer | null) => (await pdfWithFonts(draw))!;
    const line = `Invoice 1042 for ${reversed("شركة الأمل")} paid`;
    const all = [line, reversed("עיצוב אתר"), "हिन्दी डिज़ाइन", "ออกแบบเว็บไซต์"];
    const html = names.map((name) => `<p>${name}</p>`).join("");
    const pdfs: Array<[string, Buffer, string[]]> = [
      ["invoice", await render(() => generateInvoicePdfBuffer(db, "i1")), all],
      ["estimate", await render(() => generateEstimatePdfBuffer(db, "e1")), all],
      ["statement", await render(() => generateClientStatementPdfBuffer(db, "c1")), [line]],
      [
        "report",
        await render(() =>
          generateReportPdfBuffer(db, {
            title: "Items",
            currency: "USD",
            period: { start: "2026-01-01", end: "2026-12-31" },
            columns: [{ key: "total", label: "Total", num: true }],
            rows: names.map((label) => ({ label, cells: [10] })),
          }),
        ),
        all,
      ],
      [
        "agreement",
        await render(() =>
          generateAgreementPdfBuffer(db, {
            sourceId: "a1",
            number: "AGR-0001",
            title: MIXED,
            contentHtml: html,
            contentHash: "a".repeat(64),
            language: "en",
            clientName: "Client Co",
            effectiveDate: "2026-03-05",
            signers: [],
            countersign: null,
            events: [],
          }),
        ),
        all,
      ],
    ];
    for (const [kind, pdf, lines] of pdfs) {
      const text = drawn(pdf);
      for (const want of lines) expect(text, kind).toContain(want);
      expect(text.join("\n"), kind).not.toMatch(/[?\uFFFD]/);
      expect(spoken(pdf), kind).toContainEqual({ text: MIXED });
      expect(overlappingTextBoxes(pdfTextBoxes(pdf)), kind).toEqual([]);
    }
    // Each font is read once, and HarfBuzz started at most once.
    expect(new Set(read).size).toBe(read.length);
    expect(started).toBeLessThan(2);
  });

  it("copies out as it was typed, marks included, and tells screen readers the order and language", async () => {
    const names = ["شكرًا لكم", "שָׁלוֹם", "हिन्दी क्षत्रिय कि", "ที่นี่ น้ำ"];
    const pdf = await invoicePdf("Acme", names);
    const text = drawn(pdf);
    const copied = text.map((line) => reversed(line).normalize("NFC"));
    expect(copied).toContain(names[0].normalize("NFC"));
    expect(copied).toContain(names[1].normalize("NFC"));
    // Left to right, nothing is reordered: the text is copied as it is drawn.
    expect(text).toContain(names[2]);
    expect(text).toContain(names[3]);
    expect(spoken(pdf)).toEqual([
      { text: names[0], lang: "ar" },
      { text: names[1], lang: "he" },
    ]);
  });

  it("wraps long text to its column, in the paragraph's direction, and Thai between words", async () => {
    const arabic =
      "نشكركم على تعاملكم معنا. يرجى تحويل المبلغ خلال ثلاثين يومًا من تاريخ الفاتورة رقم 1042 إلى حساب Acme Studio، ولا تترددوا في التواصل معنا لأي استفسار (في أي وقت).";
    const thai = "การออกแบบและพัฒนาเว็บไซต์สำหรับลูกค้าของบริษัทตัวอย่างในเดือนธันวาคมและการดูแลระบบตลอดทั้งปี";
    const pdf = await invoicePdf("Acme", [thai, arabic, "x"], arabic);
    const boxes = pdfTextBoxes(pdf);
    const thaiLines = boxes.filter((box) => /\p{Script=Thai}/u.test(box.text));
    expect(thaiLines.length).toBeGreaterThan(1);
    expect(thaiLines.map((box) => box.text).join("")).toBe(thai);
    const words = Array.from(
      new Intl.Segmenter("th", { granularity: "word" }).segment(thai),
      (s) => s.index,
    );
    let at = 0;
    for (const box of thaiLines) {
      expect(words).toContain(at);
      at += box.text.length;
    }
    // The description column ends at 330pt or so; the notes at the right margin.
    const rate = boxes.find((box) => box.text === "RATE")!;
    const total = boxes.find((box) => box.text === "TERMS" || box.text === "NOTES")!;
    for (const box of boxes) {
      if (!/[\p{Script=Arabic}\p{Script=Thai}]/u.test(box.text)) continue;
      expect(box.x + box.width).toBeLessThan(box.y > total.y ? rate.x : 612 - 47);
    }
    expect(overlappingTextBoxes(boxes)).toEqual([]);
    // Nothing is lost, and every line belongs to a right-to-left paragraph: the last one's full stop
    // is on the left, though the line starts with it only in drawing order.
    const spans = spoken(pdf);
    expect(spans.map((span) => span.text).join(" ")).toBe(`${arabic} ${arabic}`);
    expect(spans.every((span) => span.lang === "ar")).toBe(true);
    expect(boxes.filter((box) => /^\.\(/.test(box.text))).toHaveLength(2);
  });

  it("prints ? for a character no font has, with one warning for the document", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const pdf = await invoicePdf("شركة", ["Design தமிழ்", "தமிழ்"]);
    // Three letters; their vowel signs go with them.
    expect(drawn(pdf).filter((text) => text.includes("?"))).toEqual(["Design ???", "???"]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0][0])).toContain("U+0BA4");
  });

  it("prints one ? for each letter of a word without a font, and none for its marks", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    setPdfFontSource(async () => null);
    const pdf = await invoicePdf("שָׁלוֹם", ["ที่", "€\u061C"]);
    expect(drawn(pdf).filter((text) => /[?€]/.test(text))).toEqual(["????", "?", "€"]);
  });

  it.each([
    ["the font can't be loaded", async () => null],
    ["HarfBuzz can't be started", fontFromDisk],
  ])("prints ? when %s, instead of dropping the text", async (_what, source) => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await setup("Acme", ["Paid by שרה"]);
    // As in a new isolate, with no shaper configured.
    vi.resetModules();
    const fonts = await import("./services/pdf-font");
    const service = await import("./services/pdf-service");
    fonts.setPdfFontSource(source);
    const pdf = await service.pdfWithFonts(() => service.generateInvoicePdfBuffer(db, "i1"));
    expect(drawn(pdf!)).toContain("Paid by ???");
  });

  it("starts HarfBuzz again for the next PDF after an error in it", async () => {
    const db = await setup("Acme", ["شركة الأمل"]);
    vi.resetModules();
    const fonts = await import("./services/pdf-font");
    const shaper = await import("./services/pdf-shaper");
    const service = await import("./services/pdf-service");
    fonts.setPdfFontSource(fontFromDisk);
    const wasm = createRequire(import.meta.url).resolve("harfbuzzjs/dist/harfbuzz.wasm");
    shaper.configurePdfShaper(async () => new WebAssembly.Module(await readFile(wasm)));
    // The first one started fails when it shapes; the next is a real one.
    const { Instance } = WebAssembly;
    const hb_shape = () => {
      throw new WebAssembly.RuntimeError("unreachable");
    };
    vi.spyOn(WebAssembly, "Instance").mockImplementationOnce(
      class {
        exports: WebAssembly.Exports;
        constructor(module: WebAssembly.Module, imports?: WebAssembly.Imports) {
          this.exports = { ...new Instance(module, imports).exports, hb_shape };
        }
      },
    );
    const pdf = () => service.pdfWithFonts(() => service.generateInvoicePdfBuffer(db, "i1"));
    await expect(pdf()).rejects.toThrow("unreachable");
    expect(drawn((await pdf())!)).toContain(reversed("شركة الأمل"));
  });

  it("cuts a long document number on a statement between graphemes", async () => {
    const db = await setup("Acme", ["x"]);
    db.update(invoices)
      .set({ invoiceNumber: `${"x".repeat(30)}ที่abc` })
      .run();
    const pdf = (await pdfWithFonts(() => generateClientStatementPdfBuffer(db, "c1")))!;
    expect(drawn(pdf)).toContain(`Invoice #${"x".repeat(30)}ที่`);
  });

  it.each([
    ["\u200Fشركة", "ش"],
    ["ที่ทำงาน", "ที่"],
    ["🚀 Rocket", "🚀"],
  ])("starts the monogram of %s with the whole first letter", async (name, first) => {
    const db = await setup("Acme", ["x"]);
    expect((await t!.request("PUT", "/api/settings/business", { name })).status).toBe(200);
    const pdf = (await pdfWithFonts(() => generateInvoicePdfBuffer(db, "i1")))!;
    const monogram = pdfTextBoxes(pdf).find((box) => box.fontSize === 20 && box.x < 100);
    expect(monogram?.text).toBe(first);
  });
});

describe("documents without these scripts", () => {
  it("keep the same bytes, and never read the fonts or start the shaper", async () => {
    const sha = (pdf: Buffer) => createHash("sha256").update(pdf).digest("hex").slice(0, 16);
    const hashes: Record<string, string> = {};
    const samples: Record<string, [string, string[], string]> = {
      latin: ["Café Zürich", ["Design – phase 1", "Hosting"], "Thank you!\nDue in 30 days."],
      greek: ["Ακμή Α.Ε.", ["Σχεδιασμός ιστοσελίδας"], "Ευχαριστούμε"],
      cyrillic: ["ООО «Акме»", ["Разработка сайта"], "Спасибо"],
      cjk: ["Acme 株式会社", ["Design 設計", "Web 设计", "웹 디자인"], ""],
      emoji: ["Acme 🚀 Launch", ["Maple 🍁 Studio 👩🏽‍💻 ✅ 🇬🇷 © 2026"], ""],
    };
    for (const [name, [organization, names, notes]] of Object.entries(samples)) {
      hashes[name] = sha(await invoicePdf(organization, names, notes));
      t!.close();
      t = undefined;
    }
    // From before the shaper was added. A change to the invoice's layout changes them too: run the
    // test with -u then.
    expect(hashes).toMatchInlineSnapshot(`
      {
        "cjk": "8744ae21ba198772",
        "cyrillic": "6e3d60f607d65709",
        "emoji": "fa3c8e5d1e041c31",
        "greek": "25e78c1a23e3be54",
        "latin": "97f65857a1c82457",
      }
    `);
    expect(read.filter((path) => path.includes("katagami"))).toEqual([]);
    expect(started).toBe(0);
  });
});
