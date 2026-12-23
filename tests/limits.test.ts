import { describe, expect, test } from "bun:test";
import { capped, formatLimits, parseLimits } from "../core/limits";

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

describe("limits as one line of text, for the app's setting", () => {
  test("read and written back", () => {
    const parsed = parseLimits("*/opus-*=300k, github-copilot/* = 400000,  */big=1M");
    expect(parsed).toEqual({ "*/opus-*": 300_000, "github-copilot/*": 400_000, "*/big": 1_000_000 });
    expect(formatLimits(parsed!)).toBe("*/opus-*=300k, github-copilot/*=400k, */big=1000k");
  });

  test("empty is none; anything unreadable is refused as a whole", () => {
    expect(parseLimits("  ")).toEqual({});
    expect(parseLimits("*/opus-*")).toBeUndefined();
    expect(parseLimits("*/opus-*=lots")).toBeUndefined();
    expect(parseLimits("opus=300k")).toBeUndefined();
    expect(parseLimits("*/a=1k, */b=0")).toBeUndefined();
  });
});
