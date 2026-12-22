import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fontkit from "@pdf-lib/fontkit";
import { withLetterMap } from "../src/fontmap.js";

test("a font gets exactly the letters it's given, and still draws them", () => {
  const data = new Uint8Array(readFileSync("node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf"));
  const before = fontkit.create(data);
  const [a, t] = ["a", "t"].map((c) => before.glyphForCodePoint(c.codePointAt(0)));

  const after = fontkit.create(withLetterMap(data, [["t".codePointAt(0), t.id], ["b".codePointAt(0), a.id]]));

  assert.deepEqual(after.characterSet, [98, 116]);
  assert.equal(after.glyphForCodePoint(98).id, a.id);
  assert.equal(after.glyphForCodePoint(116).path.toSVG(), t.path.toSVG());
});
