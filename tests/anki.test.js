import assert from "node:assert/strict";
import test from "node:test";
import { parseOcclusionRegions, splitAnkiDeckName } from "../anki.js";

test("splits Anki deck paths from legacy and current package separators", () => {
  assert.deepEqual(splitAnkiDeckName("Pharmacology::Cardiac"), ["Pharmacology", "Cardiac"]);
  assert.deepEqual(splitAnkiDeckName("Pharmacology\u001fCardiac"), ["Pharmacology", "Cardiac"]);
});

test("groups multiple image-occlusion regions for the same cloze number", () => {
  const regions = parseOcclusionRegions(
    "{{c1::image-occlusion:rect:left=.1:top=.2:width=.3:height=.1:oi=1}}"
      + "<br>{{c1::image-occlusion:rect:left=.5:top=.2:width=.3:height=.1:oi=1}}"
      + "<br>{{c2::image-occlusion:rect:left=.1:top=.5:width=.3:height=.1:oi=1}}"
  );
  assert.equal(regions.get(1).length, 2);
  assert.equal(regions.get(1)[1].x, 0.5);
  assert.equal(regions.get(2).length, 1);
});

test("rejects image-occlusion rectangles outside the image", () => {
  assert.throws(
    () => parseOcclusionRegions("{{c1::image-occlusion:rect:left=.9:top=.2:width=.3:height=.1:oi=1}}"),
    /invalid mask region/
  );
});
