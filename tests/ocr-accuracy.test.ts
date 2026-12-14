// Runs the production OCR pipeline on the example screenshots and requires every value to
// match the hand-verified ground truth. Set OCR_REPORT=<file> to write a per-value report.
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createWorker, OEM, PSM } from "tesseract.js";
import { afterAll, beforeAll, expect, it } from "vitest";
import { STAT_CHARACTERS } from "../src/core/ocr-engine";
import {
  extractPanelStats,
  HEALTH_CHARACTERS,
  parseAnvilCount,
  parseShardCount,
  readAnvilValue,
  readHealth,
  readShardValue,
  type PixelRecognizer,
} from "../src/core/ocr-layout";
import { EXAMPLE_PAIRS, EXAMPLE_SCREENSHOTS, loadScreenshot, type Side } from "./support/fixtures";
import { encodePng } from "./support/png";

let worker: Awaited<ReturnType<typeof createWorker>>;

// Mirrors createLocalOcrWorker's settings, with Node-local language data.
beforeAll(async () => {
  worker = await createWorker("eng", OEM.LSTM_ONLY, {
    langPath: fileURLToPath(new URL("../node_modules/@tesseract.js-data/eng/4.0.0_best_int", import.meta.url)),
    gzip: true,
    cacheMethod: "none",
  });
  await worker.setParameters({
    tessedit_pageseg_mode: PSM.SINGLE_BLOCK,
    tessedit_char_whitelist: "0123456789.%|",
    preserve_interword_spaces: "1",
  });
}, 60_000);

afterAll(async () => {
  await worker?.terminate();
});

// Reads in this test are sequential, so switching the character set per call is safe.
const recognizeWith = (characters: string): PixelRecognizer => async (image) => {
  await worker.setParameters({ tessedit_char_whitelist: characters });
  const { data } = await worker.recognize(encodePng(image), {}, { text: true, blocks: true });
  return { value: data.text, confidence: data.confidence / 100 };
};
const recognize = recognizeWith(STAT_CHARACTERS);

/** Reads one screenshot as the app does and returns a report line per value, plus the misses. */
async function readScreenshot(
  file: string,
  label: string,
  truth: (typeof EXAMPLE_SCREENSHOTS)[number]["truth"],
  flagged: string[] = [],
  folder: "public" | "fixtures" = "public",
) {
  const lines: string[] = [];
  const misses: string[] = [];
  const { image, panel, anvilValue, anvilFound, shardValue, health: healthRect } = loadScreenshot(file, folder);
  const stats = await extractPanelStats(image, panel, recognize);
  // As in the app (readAnvilCount), a low-confidence Anvil detection isn't read at all.
  const anvil = anvilFound ? await readAnvilValue(image, anvilValue, recognize) : { value: "", confidence: 0 };
  const health = await readHealth(image, healthRect, recognizeWith(HEALTH_CHARACTERS))
    ?? { value: "(unparsed)", confidence: 0 };
  // With no anvil icon in the screenshot, the read must not pass as a count.
  const anvilCount = parseAnvilCount(anvil)?.value ?? "";
  const readings = [
    ...stats.map((stat) => ({ id: stat.id, ...stat, expected: truth.stats[stat.id]! })),
    { id: "anvilCount", ...anvil, value: anvilCount, raw: anvil.value, expected: truth.anvilCount },
    { id: "health", ...health, expected: truth.health },
  ];
  // Every screenshot is checked for a shard: one without the inventory must not find one.
  const shard = shardValue
    ? await readShardValue(image, shardValue, recognize)
    : { value: "", confidence: 0 };
  readings.push({ id: "shard", ...shard, value: parseShardCount(shard)?.value ?? "", expected: truth.shard ?? "" });
  for (const { id, value, confidence, expected, ...rest } of readings) {
    // A value known to be unreadable passes only if the app flags it instead of trusting it.
    const ok = flagged.includes(id) ? confidence === 0 : value === expected;
    const line = `${label} ${id.padEnd(21)} want ${expected.padEnd(7)} got ${value.padEnd(9)} ${Math.round(confidence * 100)}%${"raw" in rest ? ` (read ${rest.raw})` : ""}`;
    lines.push(ok ? line : `${line}  <-- MISS`);
    if (!ok) misses.push(line);
  }
  if (process.env.OCR_REPORT) writeFileSync(process.env.OCR_REPORT, `${lines.join("\n")}\n`, { flag: "a" });
  return misses;
}

it.each(EXAMPLE_PAIRS)("reads every visible value in the $name pair exactly", async ({ name, files, truth }) => {
  const misses: string[] = [];
  for (const side of ["before", "after"] as Side[]) {
    misses.push(...await readScreenshot(files[side], `${name} | ${side.padEnd(6)}`, truth[side]));
  }
  expect(misses).toEqual([]);
}, 120_000);

it.each(EXAMPLE_SCREENSHOTS)("reads every visible value in $file ($note) exactly", async ({ file, truth, flagged }) => {
  expect(await readScreenshot(file, file.padEnd(12), truth, flagged, "fixtures")).toEqual([]);
}, 120_000);
