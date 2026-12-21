/**
 * Text the PDF can't draw one character at a time (#848): Arabic letters join and change shape, Hebrew
 * and Arabic run right to left, and Devanagari and Thai stack vowel signs and tone marks on a letter.
 *
 * - HarfBuzz (harfbuzzjs, MIT) turns such text into glyphs and positions, following the rules in the
 *   font's own GSUB, GPOS and GDEF tables. Freshbos calls the package's harfbuzz.wasm directly: its
 *   JavaScript entry point fetches the WASM file itself, which Workers don't allow, and would add
 *   24 KB to the Worker for a dozen calls.
 * - bidi-js (MIT) gives the order a line of mixed directions is drawn in (UAX #9).
 *
 * The WASM is instantiated, and a font handed to it, the first time a document has such text
 * (loadShapedFonts in pdf-font.ts), never at Worker startup. Other text doesn't come through here.
 */
import bidiFactory from "bidi-js";
import type { TrueTypeFont } from "./pdf-font";

export type ShapedScript = "arabic" | "hebrew" | "devanagari" | "thai";

/**
 * The characters of each script (with the Arabic punctuation and the danda, which Unicode files under
 * "common"), and HarfBuzz's number for it: the four letters of its ISO 15924 code.
 */
const SCRIPTS: Record<ShapedScript, { chars: RegExp; tag: number }> = {
  // Not U+061C, an invisible direction mark, which Unicode counts as Arabic.
  arabic: { chars: /(?!\u061C)[\p{Script=Arabic}\u0600-\u06FF]/u, tag: 0x41726162 }, // Arab
  hebrew: { chars: /\p{Script=Hebrew}/u, tag: 0x48656272 }, // Hebr
  devanagari: { chars: /[\p{Script=Devanagari}\u0964\u0965]/u, tag: 0x44657661 }, // Deva
  thai: { chars: /\p{Script=Thai}/u, tag: 0x54686169 }, // Thai
};
const SCRIPT_KEYS = Object.keys(SCRIPTS) as ShapedScript[];
const SHAPED_RE = new RegExp(SCRIPT_KEYS.map((key) => SCRIPTS[key].chars.source).join("|"), "u");
const RTL_RE = new RegExp(`${SCRIPTS.arabic.chars.source}|${SCRIPTS.hebrew.chars.source}`, "u");
/** Invisible marks that set the direction of the text around them. */
const DIRECTION_MARK_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
/** The zero-width joiner and non-joiner, which choose between the forms of the letter before them. */
const JOINER_RE = /[\u200C\u200D]/u;

export function shapedScriptOf(ch: string): ShapedScript | null {
  return SCRIPT_KEYS.find((key) => SCRIPTS[key].chars.test(ch)) ?? null;
}

/** True when `text` has characters of a script that is shaped. */
export function hasShapedText(text: string): boolean {
  return SHAPED_RE.test(text);
}

/** True when a line has to be laid out here: it has shaped text, or marks that set its direction. */
export function needsLayout(text: string): boolean {
  return SHAPED_RE.test(text) || DIRECTION_MARK_RE.test(text);
}

// ---------------------------------------------------------------------------------------------
// HarfBuzz
// ---------------------------------------------------------------------------------------------

type HarfBuzz = { memory: WebAssembly.Memory } & Record<
  | "malloc"
  | "free"
  | "hb_blob_create"
  | "hb_face_create"
  | "hb_font_create"
  | "hb_buffer_create"
  | "hb_buffer_destroy"
  | "hb_buffer_add_utf16"
  | "hb_buffer_set_direction"
  | "hb_buffer_set_script"
  | "hb_buffer_set_flags"
  | "hb_buffer_set_cluster_level"
  | "hb_buffer_guess_segment_properties"
  | "hb_buffer_get_length"
  | "hb_buffer_get_glyph_infos"
  | "hb_buffer_get_glyph_positions"
  | "hb_shape",
  (...args: number[]) => number
>;

/** From hb-buffer.h, hb-common.h and hb-blob.h. */
const HB_DIRECTION_LTR = 4;
const HB_DIRECTION_RTL = 5;
const HB_BUFFER_FLAG_REMOVE_DEFAULT_IGNORABLES = 8;
const HB_BUFFER_CLUSTER_LEVEL_MONOTONE_CHARACTERS = 1;
const HB_MEMORY_MODE_WRITABLE = 2;
/** sizeof(hb_glyph_info_t) and sizeof(hb_glyph_position_t). */
const HB_GLYPH_BYTES = 20;

/** Gives the compiled harfbuzz.wasm: a module import in the Worker, the file in tests. */
export type ShaperSource = () => Promise<WebAssembly.Module>;
let shaperSource: ShaperSource | null = null;
let harfbuzz: HarfBuzz | null = null;
/** Each shaped font's hb_font_t in the WASM memory. */
let hbFonts = new WeakMap<TrueTypeFont, number>();

/** True while HarfBuzz holds `font`: an error in it ends that (see shape). */
export const canShapeWith = (font: TrueTypeFont): boolean => hbFonts.has(font);

export function configurePdfShaper(source: ShaperSource | null): void {
  shaperSource = source;
}

function instantiate(module: WebAssembly.Module): HarfBuzz {
  const unused = () => 0;
  const instance = new WebAssembly.Instance(module, {
    wasi_snapshot_preview1: { proc_exit: unused },
    env: {
      _abort_js: () => {
        throw new Error("HarfBuzz stopped");
      },
      _emscripten_runtime_keepalive_clear: unused,
      _setitimer_js: unused,
      emscripten_resize_heap: (size: number) => {
        const { memory } = instance.exports as HarfBuzz;
        try {
          memory.grow(Math.ceil(((size >>> 0) - memory.buffer.byteLength) / 0x10000));
          return 1;
        } catch {
          return 0;
        }
      },
    },
  });
  (instance.exports.__wasm_call_ctors as () => void)();
  return instance.exports as HarfBuzz;
}

function allocate(hb: HarfBuzz, bytes: number): number {
  const at = hb.malloc(bytes);
  if (!at) throw new Error("HarfBuzz is out of memory");
  return at;
}

/** Hands `font` to HarfBuzz (once), starting HarfBuzz first when this isolate hasn't. */
export async function prepareShaping(font: TrueTypeFont): Promise<void> {
  if (!harfbuzz) {
    if (!shaperSource) throw new Error("the text shaper isn't configured");
    const module = await shaperSource();
    harfbuzz ??= instantiate(module);
  }
  if (hbFonts.has(font)) return;
  const hb = harfbuzz;
  const { length } = font.bytes;
  const at = allocate(hb, length);
  new Uint8Array(hb.memory.buffer, at, length).set(font.bytes);
  const blob = hb.hb_blob_create(at, length, HB_MEMORY_MODE_WRITABLE, 0, 0);
  // A font's scale starts as its units per em, 1000: positions come out in 1/1000 em.
  hbFonts.set(font, hb.hb_font_create(hb.hb_face_create(blob, 0)));
}

/** The smallest piece of shaped text: a letter with its marks, or letters drawn as one (a ligature). */
export type ShapedCluster = {
  text: string;
  /** In 1/1000 em, like the places of its glyphs from its own origin. */
  advance: number;
  glyphs: Array<{ gid: number; x: number; y: number }>;
};

/** The clusters of text.slice(start, end), from left to right. */
function shape(
  text: string,
  start: number,
  end: number,
  font: TrueTypeFont,
  script: ShapedScript,
  rtl: boolean,
): ShapedCluster[] {
  try {
    const hb = harfbuzz!;
    const chars = allocate(hb, text.length * 2);
    const buffer = hb.hb_buffer_create();
    const units = new Uint16Array(hb.memory.buffer, chars, text.length);
    for (let i = 0; i < text.length; i++) units[i] = text.charCodeAt(i);
    // The whole line, so a letter joins one in the next run.
    hb.hb_buffer_add_utf16(buffer, chars, text.length, start, end - start);
    hb.hb_buffer_set_direction(buffer, rtl ? HB_DIRECTION_RTL : HB_DIRECTION_LTR);
    hb.hb_buffer_set_script(buffer, SCRIPTS[script].tag);
    hb.hb_buffer_guess_segment_properties(buffer); // the language, the only one still unset
    hb.hb_buffer_set_flags(buffer, HB_BUFFER_FLAG_REMOVE_DEFAULT_IGNORABLES);
    // Right to left, a mark is a cluster of its own: PDF readers copy such a run by reversing it
    // character by character, which would put a mark that shares a glyph before its letter.
    if (rtl) hb.hb_buffer_set_cluster_level(buffer, HB_BUFFER_CLUSTER_LEVEL_MONOTONE_CHARACTERS);
    hb.hb_shape(hbFonts.get(font)!, buffer, 0, 0);

    const count = hb.hb_buffer_get_length(buffer);
    const infos = hb.hb_buffer_get_glyph_infos(buffer, 0);
    const positions = hb.hb_buffer_get_glyph_positions(buffer, 0);
    const view = new DataView(hb.memory.buffer);
    // By where their text starts. A cluster's glyphs are neighbours.
    const clusters = new Map<number, ShapedCluster>();
    for (let i = 0; i < count; i++) {
      const info = infos + i * HB_GLYPH_BYTES;
      const position = positions + i * HB_GLYPH_BYTES;
      const from = view.getUint32(info + 8, true);
      const cluster = clusters.get(from) ?? { text: "", advance: 0, glyphs: [] };
      clusters.set(from, cluster);
      cluster.glyphs.push({
        gid: view.getUint32(info, true),
        x: cluster.advance + view.getInt32(position + 8, true),
        y: view.getInt32(position + 12, true),
      });
      cluster.advance += view.getInt32(position, true);
    }
    const starts = [...clusters.keys()].sort((a, b) => a - b);
    for (const [i, from] of starts.entries())
      clusters.get(from)!.text = text.slice(from, starts[i + 1] ?? end);
    hb.hb_buffer_destroy(buffer);
    hb.free(chars);
    return [...clusters.values()];
  } catch (err) {
    // Its memory can't be trusted after an error: drop all of it, so the next PDF starts HarfBuzz again.
    harfbuzz = null;
    hbFonts = new WeakMap();
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Lines
// ---------------------------------------------------------------------------------------------

let bidiInstance: ReturnType<typeof bidiFactory> | null = null;
const bidi = () => (bidiInstance ??= bidiFactory());

/** Text of a line in one font: shaped, or drawn a character at a time. */
export type LinePiece = { font: TrueTypeFont; clusters: ShapedCluster[] } | string;

/**
 * One line as pieces from left to right, and its width in 1/1000 em. `fonts` are the shaped fonts of
 * the document, and `charWidth` the width of a character that isn't shaped.
 */
export function layOutLine(
  line: string,
  fonts: ReadonlyMap<ShapedScript, TrueTypeFont>,
  charWidth: (ch: string) => number,
): { pieces: LinePiece[]; width: number } {
  const text = line.replaceAll(/[\n\r\t]/g, " ");
  const levels =
    RTL_RE.test(text) || DIRECTION_MARK_RE.test(text)
      ? bidi().getEmbeddingLevels(text).levels
      : null;

  type Part = { start: number; end: number; level: number; script: ShapedScript | null };
  const parts: Part[] = [];
  let at = 0;
  for (const ch of text) {
    const start = at;
    at += ch.length;
    const last = parts.at(-1);
    const has = (key: ShapedScript | null) =>
      key !== null && Boolean(fonts.get(key)?.cmap.has(ch.codePointAt(0)!));
    let script = shapedScriptOf(ch);
    if (!has(script)) {
      const before = last?.end === start ? last.script : null;
      script = JOINER_RE.test(ch) || (/\p{M}/u.test(ch) && has(before)) ? before : null;
    }
    // Joiners and direction marks have done their work by now: they are never drawn themselves.
    if (!script && /\p{Default_Ignorable_Code_Point}/u.test(ch)) continue;
    const level = levels?.[start] ?? 0;
    if (last && last.end === start && last.level === level && last.script === script) last.end = at;
    else parts.push({ start, end: at, level, script });
  }

  // From reading order to the order on the line (UAX #9, rule L2).
  for (let level = Math.max(0, ...parts.map((part) => part.level)); level > 0; level--) {
    for (let i = 0; i < parts.length; i++) {
      let j = i;
      while (j < parts.length && parts[j].level >= level) j++;
      if (j > i) parts.splice(i, j - i, ...parts.slice(i, j).reverse());
      i = j;
    }
  }

  let width = 0;
  const pieces = parts.map(({ start, end, level, script }): LinePiece => {
    const rtl = level % 2 === 1;
    const font = script && fonts.get(script);
    if (script && font) {
      const clusters = shape(text, start, end, font, script, rtl);
      for (const { advance } of clusters) width += advance;
      return { font, clusters };
    }
    // Right to left, brackets face the other way.
    const mirrored = (ch: string) => bidi().getMirroredCharacter(ch) ?? ch;
    const own = text.slice(start, end);
    const chars = rtl ? Array.from(own, mirrored).reverse() : Array.from(own);
    for (const ch of chars) width += charWidth(ch);
    return chars.join("");
  });
  return { pieces, width };
}

/**
 * What a screen reader should read for a line with right-to-left text, which is drawn in another
 * order, and its language when the line itself runs right to left. Null for any other line.
 */
export function spokenLine(line: string): { text: string; lang?: string } | null {
  const [letter] = RTL_RE.exec(line) ?? [];
  if (!letter) return null;
  const text = line.replaceAll(new RegExp(DIRECTION_MARK_RE, "gu"), "");
  if (bidi().getEmbeddingLevels(line).paragraphs[0].level === 0) return { text };
  return { text, lang: shapedScriptOf(letter) === "hebrew" ? "he" : "ar" };
}

/**
 * The lines a paragraph was wrapped to, each marked so it is ordered as part of that paragraph: a line
 * on its own would take its direction from its own first letter, and punctuation at its ends from
 * nothing. The marks are invisible: the direction of the paragraph and of the letter before the line,
 * and of the letter after it. Paragraphs without right-to-left text come back as they are.
 */
export function keepParagraphDirection(lines: string[]): string[] {
  if (lines.length < 2 || !lines.some((line) => RTL_RE.test(line))) return lines;
  const marks: Record<string, string> = { L: "\u200E", R: "\u200F", AL: "\u061C" };
  const strong = lines.map((line) =>
    Array.from(line, (ch) => marks[bidi().getBidiCharTypeName(ch)]).filter(Boolean),
  );
  const paragraph = strong.flat()[0] === marks.L ? marks.L : marks.R;
  let before = "";
  return lines.map((line, i) => {
    const after = strong.slice(i + 1).find((s) => s.length > 0)?.[0] ?? "";
    const marked = `${paragraph}${before}${line}${after}`;
    before = strong[i].at(-1) ?? before;
    return marked;
  });
}

let thaiWords: Intl.Segmenter | null = null;

/**
 * `word` in pieces a line may end between. Thai puts no spaces between words, so the pieces are the
 * words the runtime's dictionary finds; anything else is one piece.
 */
export function splitThaiWords(word: string): string[] {
  if (!SCRIPTS.thai.chars.test(word)) return [word];
  thaiWords ??= new Intl.Segmenter("th", { granularity: "word" });
  const pieces: string[] = [];
  for (const { segment } of thaiWords.segment(word)) {
    const last = pieces.at(-1);
    // Only between two Thai letters: a bracket, digit or Latin letter stays with its neighbour.
    const breaks =
      last && /[\p{Script=Thai}\u200B]$/u.test(last) && /^\p{Script=Thai}/u.test(segment);
    if (last === undefined || breaks) pieces.push(segment);
    else pieces[pieces.length - 1] += segment;
  }
  return pieces;
}
