import { describe, expect, it } from "vitest";
import { buildSlotRuns, describeDelta } from "./output-format";
import { addDecimal, shardFromSheet, shardToSheet, sheetPair } from "./sheet-values";

/** The drawn line for a row, from its two table fields (Shard draws in the anvil slot). */
function drawn(id: string, before: string, after: string, anvil = { before: "5", after: "5" }): string {
  const values = id === "shard"
    ? { shard: sheetPair("shard", before, after), anvilCount: anvil }
    : { [id]: sheetPair(id, before, after) };
  return buildSlotRuns(id === "shard" ? "anvilCount" : id, values, {}).map((run) => run.text).join("");
}

describe("Fortune: current value plus an increment", () => {
  it("draws the current value with the increment as its change", () => {
    expect(drawn("fortune", "4000", "2000")).toBe("4000 (+2000)");
    expect(drawn("fortune", "15,300", "500")).toBe("15300 (+500)");
  });

  it("draws just the current value when there is no increment", () => {
    expect(drawn("fortune", "4000", "")).toBe("4000");
    expect(drawn("fortune", "4000", "0")).toBe("4000");
  });

  it("treats a blank current value as 0 until the increment is added", () => {
    expect(drawn("fortune", "", "250")).toBe("0 (+250)");
  });

  it("describes the increment in the review table", () => {
    expect(describeDelta("fortune", sheetPair("fortune", "4000", "2000"))).toBe("(+2000)");
  });
});

describe("Shard: the game's count, drawn 100 less", () => {
  it("converts both ways", () => {
    expect(shardToSheet("215")).toBe("115");
    expect(shardToSheet("215%")).toBe("115");
    expect(shardFromSheet("115%")).toBe("215");
    expect(shardFromSheet("115")).toBe("215");
    expect(shardToSheet("")).toBe("");
  });

  it("draws the standing value alone when After is blank", () => {
    expect(drawn("shard", "215", "")).toBe("115% | 5");
  });

  it("draws the new value and its change when After is filled", () => {
    expect(drawn("shard", "215", "240")).toBe("140% (+25%) | 5");
    expect(drawn("shard", "215", "215")).toBe("115% | 5");
  });

  it("hides a shard of 100 (0%) or none at all", () => {
    expect(drawn("shard", "100", "")).toBe("5");
    expect(drawn("shard", "", "")).toBe("5");
  });
});

describe("Anvil Count: a standing count and an optional new one", () => {
  it("draws the standing count alone when After is blank", () => {
    expect(sheetPair("anvilCount", "13", "")).toEqual({ before: "13", after: "13" });
    expect(drawn("anvilCount", "13", "")).toBe("13");
  });

  it("draws the new count and its change when After is filled", () => {
    expect(drawn("anvilCount", "13", "16")).toBe("16 (+3)");
    expect(describeDelta("anvilCount", sheetPair("anvilCount", "13", "16"))).toBe("(+3)");
  });

  it("draws beside the shard as usual", () => {
    const values = { shard: sheetPair("shard", "215", ""), anvilCount: sheetPair("anvilCount", "13", "") };
    expect(buildSlotRuns("anvilCount", values, {}).map((run) => run.text).join("")).toBe("115% | 13");
  });
});

describe("decimal Fortune", () => {
  it("adds without floating-point noise", () => {
    expect(addDecimal(1575.6, 6453.6)).toBe(8029.2);
    expect(addDecimal(0.1, 0.2)).toBe(0.3);
    expect(addDecimal(1575.6, 100)).toBe(1675.6);
    expect(addDecimal(4000, 2000)).toBe(6000);
  });

  it("draws a decimal current value and increment cleanly", () => {
    expect(drawn("fortune", "8029.2", "6453.6")).toBe("8029.2 (+6453.6)");
    expect(sheetPair("fortune", "8029.2", "6453.6")).toEqual({ before: "1575.6", after: "8029.2" });
  });
});
