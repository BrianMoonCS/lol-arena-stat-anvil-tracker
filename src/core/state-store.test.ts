import { describe, expect, it } from "vitest";
import { moveItem } from "./state-store";

describe("moveItem", () => {
  const list = ["1", "2", "3", "4"];

  it("moves an item before another, in either direction", () => {
    expect(moveItem(list, 0, 2)).toEqual(["2", "1", "3", "4"]);
    expect(moveItem(list, 3, 0)).toEqual(["4", "1", "2", "3"]);
    expect(moveItem(list, 2, 1)).toEqual(["1", "3", "2", "4"]);
  });

  it("moves an item to the end", () => {
    expect(moveItem(list, 0, 4)).toEqual(["2", "3", "4", "1"]);
  });

  it("leaves the list as it was when dropped on itself or just after itself", () => {
    expect(moveItem(list, 1, 1)).toEqual(list);
    expect(moveItem(list, 1, 2)).toEqual(list);
  });

  it("ignores an index outside the list and doesn't change the input", () => {
    expect(moveItem(list, 7, 0)).toEqual(list);
    expect(list).toEqual(["1", "2", "3", "4"]);
  });
});
