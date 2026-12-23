import { describe, expect, test } from "bun:test";
import { priceOf, statsOf, type Stats } from "../core/stats";

const opus = { input: 4, output: 20, read: 0.2, write: 5 };
const now = Date.parse("2026-12-23T12:00:00Z");
const at = (day: number, time = "10:00") => `2026-12-${day}T${time}:00.000Z`;
const model = { provider: "p", model: "opus" };
const warm = { at: at(22), ...model, input: 0, output: 0, cacheRead: 1_000_000, cacheWrite: 0 };
const resume = { at: at(22), sessionID: "s", ...model, gapMs: 600_000, warmed: true, input: 0, cacheRead: 200_000, cacheWrite: 1000 };

const stats = (given: { warming?: object[]; resumes?: object[]; compactions?: object[] }): Stats =>
  statsOf({ warming: [], resumes: [], compactions: [], ...given } as Parameters<typeof statsOf>[0], () => opus, now, 14);
const day = (s: Stats, label: string) => s.days.find((d) => d.day === label)!;

describe("statsOf", () => {
  test("the last days, oldest first, also those with nothing", () => {
    const { days } = stats({});
    expect(days).toHaveLength(14);
    expect(days[0]!.day).toBe("12-10");
    expect(days.at(-1)).toEqual({ day: "12-23", saved: 0, spent: 0 });
  });

  test("warming requests are spent", () => {
    const s = stats({ warming: [warm, warm] });
    expect(day(s, "12-22").spent).toBeCloseTo(0.4);
    expect(s.warmingCost).toBeCloseTo(0.4);
  });

  test("a warmed pause that hit saved writing the read tokens again", () => {
    const s = stats({ resumes: [resume] });
    expect(day(s, "12-22").saved).toBeCloseTo(0.96);
    expect([s.hits, s.rewrites]).toEqual([1, 0]);
  });

  test("a pause that wrote the cache again saved nothing", () => {
    const s = stats({ resumes: [{ ...resume, warmed: false, cacheRead: 5000, cacheWrite: 200_000 }] });
    expect([s.hits, s.rewrites, day(s, "12-22").saved]).toEqual([0, 1, 0]);
  });

  test("a hit that warming had no part in saved nothing", () => {
    expect(day(stats({ resumes: [{ ...resume, warmed: false }] }), "12-22").saved).toBe(0);
  });

  const compact = { at: at(22, "09:00"), sessionID: "s", ...model, action: "compact", tokens: 200_000 };

  test("coming back after a compaction saved writing what it removed", () => {
    const s = stats({ compactions: [compact], resumes: [{ ...resume, cacheRead: 10_000, cacheWrite: 50_000 }] });
    expect([s.compactions, s.cameBack, s.hits, s.rewrites]).toEqual([1, 1, 0, 0]);
    expect(s.compactionCost).toBeCloseTo(0.14);
    expect(s.compactionSaved).toBeCloseTo(0.7);
    expect(day(s, "12-22").spent).toBeCloseTo(0.14);
    expect(day(s, "12-22").saved).toBeCloseTo(0.7);
  });

  test("a compaction counts for one return only", () => {
    const s = stats({ compactions: [compact], resumes: [resume, { ...resume, at: at(22, "11:00") }] });
    expect([s.cameBack, s.hits]).toEqual([1, 1]);
  });

  test("skipped looks cost nothing", () => {
    expect(stats({ compactions: [{ ...compact, action: "skip", reason: "small" }] }).compactions).toBe(0);
  });

  test("older than the days shown is left out", () => {
    expect(stats({ warming: [{ ...warm, at: at("01" as unknown as number) }] }).warmingCost).toBe(0);
  });

  test("a model without a price is named, not counted as free", () => {
    const s = statsOf({ warming: [warm], resumes: [], compactions: [] } as never, () => undefined, now, 14);
    expect(s.unpriced).toEqual(["p/opus"]);
  });
});

describe("priceOf", () => {
  test("the base tier; writing costs the input price where there is no write price", () => {
    expect(priceOf([{ input: 3, output: 15, cache: { read: 0.15, write: 0 } }, { tier: {}, input: 6, output: 30, cache: { read: 1, write: 1 } }])).toEqual({
      input: 3,
      output: 15,
      read: 0.15,
      write: 3,
    });
    expect(priceOf([])).toBeUndefined();
    expect(priceOf([{ input: 0, output: 0, cache: { read: 0, write: 0 } }])).toBeUndefined();
  });
});
