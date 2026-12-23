import { describe, expect, test } from "bun:test";
import { suggestionOf } from "../core/suggestion";

const now = Date.parse("2026-12-23T12:00:00Z");
const old = "2026-12-10T10:00:00.000Z";
const look = (sessionID: string, over: object = {}) => ({
  at: old, sessionID, provider: "p", model: "m", action: "compact" as const, tokens: 160_000, threshold: 153_000, percent: 60, ...over,
});
const compactions = (n: number, over: object = {}) => Array.from({ length: n }, (_, i) => look(`c${i}`, over));
const returns = (n: number) => Array.from({ length: n }, (_, i) => ({ sessionID: `c${i}`, at: "2026-12-11T10:00:00.000Z" }));
// 50% of this model's auto-compaction point is 127.5k.
const justUnder = (n: number) => Array.from({ length: n }, (_, i) => look(`s${i}`, { action: "skip", reason: "small", tokens: 140_000 }));

describe("suggestionOf: a threshold from how the compactions went", () => {
  test("waits for 20 compactions", () => {
    expect(suggestionOf(compactions(19), returns(19), 60, now)).toEqual({ compactions: 19, cameBack: 19, justUnder: 0 });
  });

  test("only compactions a few days old, at the current percentage, count", () => {
    const lines = [...compactions(10, { at: "2026-12-22T10:00:00.000Z" }), ...compactions(10, { percent: 80 })];
    expect(suggestionOf(lines, [], 60, now).compactions).toBe(0);
  });

  test("lower when you mostly come back and sessions sit just under", () => {
    expect(suggestionOf([...compactions(20), ...justUnder(5)], returns(18), 60, now)).toEqual({ percent: 50, compactions: 20, cameBack: 18, justUnder: 5 });
  });

  test("keep when few sit just under", () => {
    expect(suggestionOf([...compactions(20), ...justUnder(4)], returns(18), 60, now).percent).toBe(60);
  });

  test("raise when you mostly don't come back", () => {
    expect(suggestionOf(compactions(20), returns(7), 60, now).percent).toBe(70);
  });

  test("keep in between", () => {
    expect(suggestionOf([...compactions(20), ...justUnder(5)], returns(12), 60, now).percent).toBe(60);
  });

  test("a request before the compaction is not a return", () => {
    const before = returns(20).map((r) => ({ ...r, at: "2026-12-09T10:00:00.000Z" }));
    expect(suggestionOf(compactions(20), before, 60, now).cameBack).toBe(0);
  });
});

describe("suggestionOf: sent to the app as it is", () => {
  test("no undefined values, which the RPC refuses", () => {
    const result = suggestionOf([], [], 60, 0);
    expect(result).toStrictEqual(JSON.parse(JSON.stringify(result)));
  });
});
