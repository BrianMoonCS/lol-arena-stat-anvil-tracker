// Runs a real screenshot through the app's panel reader with Tesseract's answers replaced by
// misreads, then builds the output lines from what was stored, as the app does. However the
// "x | y%" values are misread, the output must never show a "%" without its number.
import { expect, it } from "vitest";
import { extractPanelStats, PANEL_STAT_CELLS, COMPOUND_STATS, type RecognizedText } from "../src/core/ocr-layout";
import { buildSlotRuns, normalizeStatInput } from "../src/core/output-format";
import { loadScreenshot } from "./support/fixtures";

/** What Tesseract can return for one half of "x | y%" (its whitelist is "0123456789.%|"). */
const HALF_READS = ["", "%", "|", "|%", "%|", "%%", ".", ".%", "0", "0%", "%0", "0.%", "00%", "32", "23%", " % "];

const LONE_PERCENT = /(^|[^0-9])%/;

it("never draws a lone % from any misread of the flat | percent stats", async () => {
  // after.png shows the whole panel, so every stat is read (a collapsed one skips the top rows).
  const { image, panel } = loadScreenshot("after.png");
  for (const left of HALF_READS) {
    for (const right of HALF_READS) {
      // extractPanelStats reads cells in PANEL_STAT_CELLS order; a compound cell is read as
      // two images, left half then right. Answer each call from this script.
      const script: string[] = PANEL_STAT_CELLS.flatMap(({ id }) =>
        COMPOUND_STATS.has(id) ? [left, right] : [right]);
      const recognize = async (): Promise<RecognizedText> => ({ value: script.shift() ?? "", confidence: 0.9 });
      const stats = await extractPanelStats(image, panel, recognize);
      expect(script, "every scripted read was used").toEqual([]);

      for (const stat of stats) {
        const label = `${stat.id} read "${left}" | "${right}" stored "${stat.value}"`;
        expect(stat.value, label).not.toMatch(LONE_PERCENT);
        for (const before of ["", "0|0%", "32|23%", "%"]) {
          const values = { [stat.id]: { before: normalizeStatInput(stat.id, before), after: stat.value } };
          const drawn = buildSlotRuns(stat.id, values, {}).map((run) => run.text).join("");
          expect(drawn, `${label} before "${before}" drawn "${drawn}"`).not.toMatch(LONE_PERCENT);
        }
      }
    }
  }
}, 120_000);
