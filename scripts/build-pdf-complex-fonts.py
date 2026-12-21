#!/usr/bin/env python3
"""
Builds the fonts the binary PDF shapes Arabic, Hebrew, Devanagari and Thai text with
(src/server/services/pdf-shaper.ts):

- public/pdf-fonts/katagami-sans-{arabic,hebrew,devanagari,thai}.ttf.gz: Katagami Sans at weight 400,
  cut down to one script a file and scaled to 1000 units per em like Noto Sans, so its glyphs can go
  into the same embedded subset font.

Unlike the CJK and emoji fonts they keep their GSUB, GPOS and GDEF tables: HarfBuzz reads from them how
letters join, which ones form a ligature and where vowel signs and tone marks go.

They are static assets, not part of the Worker bundle. The PDF renderer reads one through the ASSETS
binding only when a document has text in its script, and embeds just the glyphs it uses.

Regular only: bold text in these scripts is drawn in the regular weight, as CJK text is.

License: Katagami Sans is (c) The Katagami Project Authors, SIL Open Font License 1.1
(public/pdf-fonts/OFL-Katagami.txt; see NOTICE). Katagami Sans has no Reserved Font Name.

Needs Python 3 with fontTools (`pip install fonttools`). Run from the repo root:
    python3 scripts/build-pdf-complex-fonts.py
"""

import gzip
import hashlib
import io
import pathlib
import urllib.request

from fontTools import subset, unicodedata
from fontTools.ttLib import TTFont
from fontTools.ttLib.scaleUpem import scale_upem
from fontTools.varLib import instancer

# Kevin-Liu-01/Katagami, release v2.0, pinned: (file, commit, sha256 of the variable font).
SOURCE = (
    "fonts/sans/KatagamiSans%5Bwght%5D.ttf",
    "e3b031ddce0c394ec00e863940fc5a5ea0076c4a",
    "4f69038f6f6b562c55915108561f2e568dab2acad31794e576b715cfecac9337",
)
# File: (Unicode script, OpenType script tags kept, characters of the script that Unicode files under
# "common" or "inherited": Arabic punctuation and vowel marks, the danda, Vedic marks).
SCRIPTS = {
    "arabic": ("Arab", ["arab"], range(0x0600, 0x0700)),
    "hebrew": ("Hebr", ["hebr"], ()),
    "devanagari": ("Deva", ["dev2"], (0x0964, 0x0965, *range(0x1CD0, 0x1D00))),
    "thai": ("Thai", ["thai"], ()),
}
# The circle HarfBuzz puts under a vowel sign that has no letter.
DOTTED_CIRCLE = 0x25CC
OUT = pathlib.Path("public/pdf-fonts")


def build(data: bytes, script: str, tags: list[str], extra) -> tuple[bytes, int]:
    font = TTFont(io.BytesIO(data), recalcTimestamp=False)
    unicodes = [
        cp
        for cp in font.getBestCmap()
        if unicodedata.script(chr(cp)) == script or cp in extra or cp == DOTTED_CIRCLE
    ]
    options = subset.Options()
    options.layout_scripts = tags
    options.drop_tables += ["DSIG", "STAT", "meta", "gasp"]
    options.name_IDs = [0, 1, 2, 3, 4, 5, 6, 13, 14]
    options.hinting = False
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=unicodes)
    subsetter.subset(font)
    # After the cut: fixing the weight of a few hundred glyphs is quick, of all 15,000 it isn't.
    font = instancer.instantiateVariableFont(font, {"wght": 400})
    scale_upem(font, 1000)
    out = io.BytesIO()
    font.save(out)
    return gzip.compress(out.getvalue(), compresslevel=9, mtime=0), len(unicodes)


def main() -> None:
    path, commit, sha256 = SOURCE
    with urllib.request.urlopen(f"https://github.com/Kevin-Liu-01/Katagami/raw/{commit}/{path}") as res:
        data = res.read()
    if hashlib.sha256(data).hexdigest() != sha256:
        raise SystemExit(f"{path}: checksum mismatch")
    OUT.mkdir(parents=True, exist_ok=True)
    for name, (script, tags, extra) in SCRIPTS.items():
        target = OUT / f"katagami-sans-{name}.ttf.gz"
        built, count = build(data, script, tags, extra)
        target.write_bytes(built)
        print(f"wrote {target} ({count} characters, {len(built)} bytes)")


if __name__ == "__main__":
    main()
