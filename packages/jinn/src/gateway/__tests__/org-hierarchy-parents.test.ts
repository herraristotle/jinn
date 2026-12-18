import { describe, it, expect } from "vitest";
import { getPrimaryParent, getAllParents } from "../org-hierarchy.js";

describe("getPrimaryParent", () => {
  it("returns undefined for undefined input", () => {
    expect(getPrimaryParent(undefined)).toBeUndefined();
  });
  it("returns the string when given a string", () => {
    expect(getPrimaryParent("boss")).toBe("boss");
  });
  it("returns first element when given an array", () => {
    expect(getPrimaryParent(["boss", "mentor"])).toBe("boss");
  });
  it("returns undefined for empty array", () => {
    expect(getPrimaryParent([])).toBeUndefined();
  });
});

describe("getAllParents", () => {
  it("returns empty array for undefined", () => {
    expect(getAllParents(undefined)).toEqual([]);
  });
  it("wraps string in array", () => {
    expect(getAllParents("boss")).toEqual(["boss"]);
  });
  it("returns array as-is", () => {
    expect(getAllParents(["boss", "mentor"])).toEqual(["boss", "mentor"]);
  });
});
