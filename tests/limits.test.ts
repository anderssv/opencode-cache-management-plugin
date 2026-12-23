import { describe, expect, test } from "bun:test";
import { capped, formatTokens, isPattern, parseTokens, withRule } from "../core/limits";

const limits = { "*/opus-*": 300_000 };

describe("capped: a model's input limit under the configured caps", () => {
  const opus = { providerID: "github-copilot", id: "claude-opus-5.6", limit: { context: 432_000, input: 1_000_000 } };

  test("a pattern matches the model's name from any of its words, on any provider", () => {
    expect(capped(opus, limits)).toBe(300_000);
    expect(capped({ ...opus, providerID: "anthropic", id: "opus-6" }, limits)).toBe(300_000);
    expect(capped(opus, { "github-copilot/claude-*": 200_000 })).toBe(200_000);
  });

  test("not in the middle of a word, another provider or another model", () => {
    expect(capped({ ...opus, id: "octopus-1" }, limits)).toBeUndefined();
    expect(capped(opus, { "azure/opus-*": 300_000 })).toBeUndefined();
    expect(capped({ ...opus, id: "claude-sonnet-5.6" }, limits)).toBeUndefined();
  });

  test("only ever lowers the window", () => {
    expect(capped({ ...opus, limit: { context: 200_000 } }, limits)).toBeUndefined();
    expect(capped({ ...opus, limit: { context: 432_000, input: 250_000 } }, limits)).toBeUndefined();
    expect(capped({ ...opus, limit: { context: 0 } }, limits)).toBe(300_000);
  });

  test("the smallest of the matching caps", () => {
    expect(capped(opus, { "*/*": 400_000, "*/opus-*": 300_000 })).toBe(300_000);
  });

  test("a dot in a pattern is a dot", () => {
    expect(capped(opus, { "*/opus-5.6": 1000 })).toBe(1000);
    expect(capped({ ...opus, id: "claude-opus-516" }, { "*/opus-5.6": 1000 })).toBeUndefined();
  });
});

describe("a rule as typed in the app", () => {
  test("a pattern is provider/model", () => {
    expect(isPattern("*/claude-opus-*")).toBe(true);
    expect(isPattern("opus")).toBe(false);
    expect(isPattern("*/a b")).toBe(false);
  });

  test("tokens as 300000, 300k or 1M; nothing else", () => {
    expect(parseTokens(" 300k ")).toBe(300_000);
    expect(parseTokens("1M")).toBe(1_000_000);
    expect(parseTokens("400000")).toBe(400_000);
    expect(parseTokens("lots")).toBeUndefined();
    expect(parseTokens("0")).toBeUndefined();
    expect(formatTokens(300_000)).toBe("300k");
    expect(formatTokens(1234)).toBe("1234");
  });
});

describe("withRule: the rules after adding, changing or removing one", () => {
  const rules = { "*/a": 1000, "*/b": 2000 };

  test("adds at the end", () => {
    expect(Object.entries(withRule(rules, undefined, ["*/c", 3000]))).toEqual([["*/a", 1000], ["*/b", 2000], ["*/c", 3000]]);
  });

  test("changes in place, also the pattern", () => {
    expect(Object.entries(withRule(rules, "*/a", ["*/z", 5000]))).toEqual([["*/z", 5000], ["*/b", 2000]]);
  });

  test("removes", () => {
    expect(withRule(rules, "*/a", undefined)).toEqual({ "*/b": 2000 });
  });
});
