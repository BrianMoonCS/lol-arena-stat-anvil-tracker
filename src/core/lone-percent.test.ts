// Every way a value can come out without the digit before its "%" must still draw as a number:
// the output image must never show a "%" on its own ("| %", "%", "% (+5%)").
import { describe, expect, it } from "vitest";
import { STAT_CHARACTERS } from "./ocr-engine";
import { normalizeOcrText } from "./ocr-layout";
import { buildSlotRuns, describeDelta, normalizeStatInput, type StatPair, type TextRun } from "./output-format";

const COMPOUND = ["armorPenetration", "magicPenetration"];
const PERCENT = ["healAndShieldPower", "omnivamp", "tenacity", "criticalStrikeChance"];
/** Stats that are plain numbers; a misread can still come back as "%". */
const FLAT = ["attackDamage", "abilityPower", "armor", "magicResistance", "attackSpeed", "abilityHaste", "movementSpeed", "health", "anvilCount", "fortune"];

const text = (runs: TextRun[]) => runs.map((run) => run.text).join("");
const line = (id: string, pair: StatPair) => text(buildSlotRuns(id, { [id]: pair }, {}));

/** A "%" not directly after a digit: what reads on the image as a sole "%". */
const LONE_PERCENT = /(^|[^0-9])%/;

/** Every string over `alphabet` up to `maxLength` characters, "" included. */
function strings(alphabet: string[], maxLength: number): string[] {
  let level = [""];
  const all = [""];
  for (let length = 1; length <= maxLength; length += 1) {
    level = level.flatMap((prefix) => alphabet.map((char) => prefix + char));
    all.push(...level);
  }
  return all;
}

/**
 * What one OCR'd half can be: any short string of the characters Tesseract is allowed to
 * return (digits reduced to 0 and 5, which behave alike), plus the noise normalizeOcrText
 * strips. A compound read is always "<left>|<right>", each half cleaned separately.
 */
const OCR_CHARACTERS = [...new Set(STAT_CHARACTERS.replace(/[1-46-9]/g, ""))];
const HALVES = [...strings(OCR_CHARACTERS, 3), " % ", "%\n", "5 %", "%,"];
const OCR_READS = [...new Set(HALVES.flatMap((left) =>
  HALVES.map((right) => `${normalizeOcrText(left)}|${normalizeOcrText(right)}`)))];

/** Before values a misread After is compared with: real ones, and misreads of their own. */
const BEFORES = ["", "0|0%", "32|23%", "5|%", "%|%", "|%", "%"];

/** Values typed by hand or carried in a sheet: no "|" guaranteed, spaces and stray signs. */
const TYPED = [...strings(["5", "%", "|", ".", " ", "+", "-"], 3), "% | %", " | % ", "32 | %", "%%%", "+%", "-5%"];

describe("a lone % never reaches the output image", () => {
  it(`compound stats: all ${OCR_READS.length} OCR read shapes, against misread Befores too`, () => {
    for (const id of COMPOUND) {
      // The app stores what extractPanelStats returns: the read, repaired. Many reads repair to
      // the same value, so each stored value is drawn once (with one read that produced it).
      const stored = new Map<string, string>();
      for (const read of OCR_READS) {
        const after = normalizeStatInput(id, read);
        expect(after, `${id} read "${read}" is stored as`).not.toMatch(LONE_PERCENT);
        if (!stored.has(after)) stored.set(after, read);
      }
      for (const [after, read] of stored) {
        for (const before of BEFORES) {
          const drawn = line(id, { before: normalizeStatInput(id, before), after });
          expect(drawn, `${id} read "${read}" before "${before}"`).not.toMatch(LONE_PERCENT);
          expect(describeDelta(id, { before, after }), `${id} change for "${read}"`).not.toMatch(LONE_PERCENT);
        }
      }
    }
  });

  it("every stat: values typed or loaded from a sheet, unrepaired", () => {
    for (const id of [...COMPOUND, ...PERCENT, ...FLAT, "shard"]) {
      for (const after of TYPED) {
        for (const before of ["", "5%", "%", "5|%"]) {
          // buildSlotRuns gets raw values here: sheet values and vision answers skip the input repair.
          const drawn = id === "shard"
            ? text(buildSlotRuns("anvilCount", { shard: { before, after }, anvilCount: { before: "1", after: "2" } }, {}))
            : line(id, { before, after });
          expect(drawn, `${id} "${after}" before "${before}"`).not.toMatch(LONE_PERCENT);
        }
      }
    }
  });

  it("repairs the common misreads to the value the panel showed", () => {
    // The "0" of "0%" is the digit most often lost: dim, round and next to the "|".
    expect(normalizeStatInput("armorPenetration", "32|%")).toBe("32|0%");
    expect(normalizeStatInput("armorPenetration", "|%")).toBe("0|0%");
    expect(normalizeStatInput("armorPenetration", "%|%")).toBe("0|0%");
    expect(normalizeStatInput("armorPenetration", "%|23%")).toBe("0|23%");
    expect(normalizeStatInput("magicPenetration", "|")).toBe("0|0%");
    expect(normalizeStatInput("magicPenetration", "45|18%%")).toBe("45|18%");
    expect(normalizeStatInput("magicPenetration", "45%|18%")).toBe("45|18%");
    expect(normalizeStatInput("magicPenetration", "%")).toBe("0|0%");
    expect(normalizeStatInput("tenacity", "%%")).toBe("0%");
    expect(normalizeStatInput("tenacity", ".%")).toBe("0%");
    expect(normalizeStatInput("armor", "%")).toBe("");
    expect(normalizeStatInput("armorPenetration", "%5")).toBe("5");
    // Real values are left as they are.
    expect(normalizeStatInput("armorPenetration", "32|23%")).toBe("32|23%");
    expect(normalizeStatInput("armorPenetration", "32")).toBe("32");
    expect(normalizeStatInput("tenacity", "")).toBe("");
    expect(line("armorPenetration", { before: "0|0%", after: normalizeStatInput("armorPenetration", "|%") })).toBe("0");
    expect(line("armorPenetration", { before: "5|10%", after: normalizeStatInput("armorPenetration", "5|%") }))
      .toBe("5 | 0% (-10%)");
  });
});
