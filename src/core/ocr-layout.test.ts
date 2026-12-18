import { describe, expect, it } from "vitest";
import {
  getPanelValueRegions,
  normalizeOcrText,
  parseAnvilCount,
  isPlausibleStat,
  parseHealth,
  PANEL_STAT_CELLS,
} from "./ocr-layout";
import { voteCount } from "./ocr-layout";

describe("fixed stat panel layout", () => {
  it("maps the 13 visible stats while excluding Health Regen, Lifesteal, and Attack Range", () => {
    expect(PANEL_STAT_CELLS).toHaveLength(13);
    expect(PANEL_STAT_CELLS.map(({ id }) => id)).toEqual([
      "healAndShieldPower",
      "armorPenetration",
      "magicPenetration",
      "omnivamp",
      "tenacity",
      "attackDamage",
      "abilityPower",
      "armor",
      "magicResistance",
      "attackSpeed",
      "abilityHaste",
      "criticalStrikeChance",
      "movementSpeed",
    ]);
  });

  it("uses the individually annotated value boxes for the detected panel", () => {
    const regions = getPanelValueRegions(764, 1024);
    expect(regions).toHaveLength(13);
    expect(regions.find(({ id }) => id === "healAndShieldPower")).toEqual({
      id: "healAndShieldPower",
      x: 489,
      y: 12,
      width: 229,
      height: 97,
    });
    expect(regions.find(({ id }) => id === "attackDamage")).toEqual({
      id: "attackDamage",
      x: 138,
      y: 539,
      width: 267,
      height: 97,
    });
  });
});

describe("OCR value normalization", () => {
  it("preserves decimals, percentages, and compound separators", () => {
    expect(normalizeOcrText(" 1,234 | 40% ")).toBe("1234|40%");
    expect(normalizeOcrText("1.42")).toBe("1.42");
  });

  it("accepts only confident integer Anvil Counts", () => {
    expect(parseAnvilCount({ value: "16", confidence: 0.8 })).toEqual({
      value: "16",
      confidence: 0.8,
    });
    expect(parseAnvilCount({ value: "1?", confidence: 0.9 })).toBeUndefined();
    expect(parseAnvilCount({ value: "16", confidence: 0.4 })).toBeUndefined();
  });

  it("takes max health from \"current / max\" and rejects anything else", () => {
    expect(parseHealth({ value: "2870 / 3160\n", confidence: 0.5 })).toEqual({ value: "3160", confidence: 0.5 });
    expect(parseHealth({ value: "3160/3160", confidence: 0.4 })?.value).toBe("3160");
    expect(parseHealth({ value: "3160", confidence: 0.9 })).toBeUndefined();
    expect(parseHealth({ value: "3160/316", confidence: 0.9 })).toBeUndefined();
    expect(parseHealth({ value: "31/60/3160", confidence: 0.9 })).toBeUndefined();
  });
});

describe("plausible stat values", () => {
  it("accepts the shapes each stat has and rejects broken reads", () => {
    expect(isPlausibleStat("tenacity", "0%")).toBe(true);
    expect(isPlausibleStat("tenacity", "%")).toBe(false);
    expect(isPlausibleStat("tenacity", "0")).toBe(false);
    expect(isPlausibleStat("attackSpeed", "1.34")).toBe(true);
    expect(isPlausibleStat("attackSpeed", "134")).toBe(false);
    expect(isPlausibleStat("armorPenetration", "32|23%")).toBe(true);
    expect(isPlausibleStat("armorPenetration", "|0%")).toBe(false);
    expect(isPlausibleStat("armorPenetration", "58||0%")).toBe(false);
    expect(isPlausibleStat("armor", "227")).toBe(true);
    expect(isPlausibleStat("armor", "")).toBe(false);
  });
});

describe("voteCount", () => {
  const read = (value: string, confidence: number) => ({ value, confidence });

  it("takes the majority count, with its best confidence", () => {
    expect(voteCount([read("16", 0.6), read("161", 0.9), read("16", 0.8), read("x", 0.9)])).toEqual(read("16", 0.8));
  });

  it("marks a count only one read gave, against others, as doubtful", () => {
    expect(voteCount([read("16", 0.9), read("61", 0.8)]).confidence).toBe(0.5);
  });

  it("breaks a tie toward the more confident count", () => {
    // anvil31.png: two clean-ups drop the thin final "1".
    expect(voteCount([read("3", 0.8), read("3", 0.8), read("31", 0.96), read("31", 0.95)])).toEqual(read("31", 0.96));
    expect(voteCount([read("61", 0.8), read("16", 0.9)])).toEqual(read("16", 0.5));
  });

  it("counts a shard read that lost its first digit toward the full count", () => {
    // shard3.png: only the edge-dropping clean-up keeps the "2" off the crystal.
    const reads = [read("15", 0), read("215", 0.95), read("15", 0.33), read("15", 0.52)];
    expect(voteCount(reads, 4, true)).toEqual(read("215", 0.95));
    expect(voteCount(reads, 4).value).toBe("15");
  });

  it("doesn't let a less confident longer read take over", () => {
    const reads = [read("215", 0.9), read("1215", 0.3), read("215", 0.8)];
    expect(voteCount(reads, 4, true)).toEqual(read("215", 0.9));
    expect(voteCount([read("15", 0.9), read("215", 0.4), read("15", 0.8)], 4, true).value).toBe("15");
  });

  it("joins tails in steps (5 into 15 into 215)", () => {
    expect(voteCount([read("5", 0.2), read("15", 0.5), read("215", 0.9)], 4, true)).toEqual(read("215", 0.9));
  });
});
