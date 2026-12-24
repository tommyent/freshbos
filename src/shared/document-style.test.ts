import { describe, expect, it } from "vite-plus/test";
import {
  DOCUMENT_ACCENT_SWATCHES,
  documentBrandFrom,
  documentFontFrom,
  documentFontStack,
  documentStyleForUpdate,
  documentTemplateFrom,
  inkOnAccent,
  resolveDocumentStyle,
} from "./document-style";

function contrastOnWhite(hex: string): number {
  const channel = (start: number) => {
    const s = Number.parseInt(hex.slice(start, start + 2), 16) / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  const lum = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return (1 + 0.05) / (lum + 0.05);
}

describe("shared document style options", () => {
  it("offers the color documents have until one is saved", () => {
    expect(DOCUMENT_ACCENT_SWATCHES).toContain(documentBrandFrom({}).accentColor);
  });

  it("gives every ready-made accent swatch at least 4.5:1 contrast on white (#1189)", () => {
    for (const hex of DOCUMENT_ACCENT_SWATCHES) {
      expect(contrastOnWhite(hex), hex).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("keeps legacy Brand and document font values mapped identically", () => {
    expect(documentFontFrom("Modern")).toBe("sans");
    expect(documentFontFrom("Classic")).toBe("serif");
    expect(documentFontFrom("Mono")).toBe("mono");
    expect(documentFontFrom("sans")).toBe("sans");
    expect(documentFontFrom("serif")).toBe("serif");
    expect(documentFontFrom("classic")).toBe("classic");
    expect(documentFontFrom("mono")).toBe("mono");
    expect(documentFontStack("serif")).toContain("Georgia");
    expect(documentFontStack("classic")).toContain("Trebuchet MS");
    expect(documentBrandFrom({ brand: { font: "Classic" } }).font).toBe("serif");
    expect(documentBrandFrom({ brand: { font: "classic" } }).font).toBe("classic");
  });
});

describe("documentStyleForUpdate", () => {
  it("does not freeze legacy ignored defaults when only templateStyle is chosen", () => {
    const legacyRaw = {
      accentColor: "#1e293b",
      fontFamily: "sans",
      templateStyle: "modern",
      lines: [],
    };
    const next = documentStyleForUpdate(legacyRaw, {
      templateStyle: "classic",
      styleOverride: true,
    });
    expect(next.accentColor).toBeUndefined();
    expect(next.fontFamily).toBeUndefined();
    expect(next.templateStyle).toBe("classic");
    expect(next.styleOverride).toBe(true);

    const brand = {
      accentColor: "#e11d48",
      font: "mono" as const,
      template: "simple" as const,
      showLogo: true,
      showTaxNumber: true,
    };
    expect(resolveDocumentStyle(next, brand)).toMatchObject({
      accentColor: "#e11d48",
      fontFamily: "mono",
      templateStyle: "classic",
    });
  });

  it("keeps real non-default legacy overrides when adding a template override", () => {
    const legacyRaw = {
      accentColor: "#0d9488",
      fontFamily: "serif",
      templateStyle: "modern",
    };
    const next = documentStyleForUpdate(legacyRaw, {
      templateStyle: "simple",
      styleOverride: true,
    });
    expect(next).toMatchObject({
      accentColor: "#0d9488",
      fontFamily: "serif",
      templateStyle: "simple",
      styleOverride: true,
    });
  });
});

describe("templates", () => {
  it("keeps the look of documents saved as Modern before the layouts existed", () => {
    expect(documentTemplateFrom("Modern")).toBe("simple");
    expect(documentBrandFrom({ brand: { template: "Modern" } }).template).toBe("simple");
    expect(documentTemplateFrom("band")).toBe("band");
    expect(documentTemplateFrom("x")).toBeNull();
  });

  it("writes on the band in the color that reads better", () => {
    expect(inkOnAccent("#1e293b")).toBe("#ffffff");
    expect(inkOnAccent("#0075dd")).toBe("#ffffff");
    expect(inkOnAccent("#ffd54a")).toBe("#111827");
  });
});
