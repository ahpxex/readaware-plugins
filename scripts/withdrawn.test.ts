import { describe, expect, test } from "bun:test";
import { withdrawnChangeProblems, withdrawnProblems } from "./withdrawn.mjs";

const registry = (withdrawn: unknown, plugins: unknown[] = []) => ({ plugins, withdrawn });
const list = (revision: unknown, ...plugins: unknown[]) => ({ revision, plugins });

describe("the withdrawn list", () => {
  test("takes whole plugins and releases up to an exact version", () => {
    expect(withdrawnProblems(registry(list(1)))).toEqual([]);
    expect(withdrawnProblems(registry(list(3, { id: "bad" }, { id: "fixed", through: "1.2.0" })))).toEqual([]);
    expect(
      withdrawnProblems(registry(list(3, { id: "fixed", through: "1.2.0" }), [{ id: "fixed", version: "1.2.1" }])),
    ).toEqual([]);
  });

  test.each([
    ["no list", undefined],
    ["a list without a revision", { plugins: [] }],
    ["revision 0", list(0)],
    ["a revision that is text", list("2")],
    ["an id that is not text", list(1, { id: ["bad"] })],
    ["an id no plugin can have", list(1, { id: "Bad" })],
    ["the same id twice", list(1, { id: "bad" }, { id: "bad" })],
    ["a range", list(1, { id: "bad", through: "^1.0.0" })],
    ["a version with a v", list(1, { id: "bad", through: "v1.0.0" })],
    ["an empty version", list(1, { id: "bad", through: null })],
    ["a misspelt field", list(1, { id: "bad", thru: "1.0.0" })],
  ])("refuses %s", (_, withdrawn) => {
    expect(withdrawnProblems(registry(withdrawn))).not.toEqual([]);
  });

  test("refuses a listing that is withdrawn at the same time", () => {
    const listed = [{ id: "bad", version: "1.2.0" }];
    expect(withdrawnProblems(registry(list(1, { id: "bad" }), listed))).toHaveLength(1);
    expect(withdrawnProblems(registry(list(1, { id: "bad", through: "1.2.0" }), listed))).toHaveLength(1);
  });

  test("a change needs a higher revision, in either direction", () => {
    const before = list(2, { id: "bad" });
    expect(withdrawnChangeProblems(undefined, before)).toEqual([]);
    expect(withdrawnChangeProblems(before, before)).toEqual([]);
    expect(withdrawnChangeProblems(before, list(3))).toEqual([]);
    expect(withdrawnChangeProblems(before, list(2))).toHaveLength(1);
    expect(withdrawnChangeProblems(before, list(2, { id: "bad", through: "1.0.0" }))).toHaveLength(1);
    expect(withdrawnChangeProblems(before, list(1, { id: "bad" }))).toHaveLength(1);
  });
});
