import { describe, expect, test } from "bun:test";
import { compactAt, contextTokens, decide, isBusy } from "../core/compaction";
import { resolveWarming } from "../core/warming";

const MIN = 60_000;

describe("compactAt: a share of the point where OpenCode auto-compacts", () => {
  test("auto-compaction keeps 15% of the window free", () => {
    expect(compactAt({ input: 300_000, context: 1_000_000 }, 60)).toBe(153_000);
  });

  test("the window is the input limit capped at the context limit, or the one that is set", () => {
    expect(compactAt({ input: 500_000, context: 200_000 }, 60)).toBe(102_000);
    expect(compactAt({ context: 200_000 }, 60)).toBe(102_000);
  });

  test("at least 16k is kept free", () => {
    expect(compactAt({ context: 64_000 }, 100)).toBe(48_000);
  });

  test("no limit, no threshold", () => {
    expect(compactAt({}, 60)).toBeUndefined();
    expect(compactAt({ context: 0 }, 60)).toBeUndefined();
  });
});

const assistant = (input: number, read: number, write: number) => ({ type: "assistant", tokens: { input, output: 100, cache: { read, write } } });

describe("contextTokens", () => {
  test("what the latest request sent", () => {
    expect(contextTokens([assistant(1, 2, 3), assistant(4, 150_000, 1000), { type: "idle" }])).toBe(151_004);
  });

  test("undefined right after a compaction", () => {
    expect(contextTokens([assistant(4, 150_000, 1000), { type: "compaction" }])).toBeUndefined();
  });

  test("a request without tokens, as an interrupted one, is passed over", () => {
    expect(contextTokens([assistant(4, 1000, 0), { type: "assistant" }])).toBe(1004);
  });
});

describe("isBusy", () => {
  test("busy since it was last idle", () => {
    expect(isBusy({ busy: 2, idle: 1 })).toBe(true);
    expect(isBusy({ busy: 2 })).toBe(true);
    expect(isBusy({ busy: 1, idle: 2 })).toBe(false);
    expect(isBusy({})).toBe(false);
  });
});

describe("decide: compact an idle session while its cache is still warm", () => {
  const warming = resolveWarming({ warming: true });
  const session = { warming, activityAt: 0, warmedAt: 28 * MIN, warms: 7 };
  const idle = { now: 30 * MIN, session, busy: false, tokens: 160_000, threshold: 153_000 };

  test("warmed, idle and large", () => {
    expect(decide(idle)).toEqual({ action: "compact" });
  });

  test("below the threshold", () => {
    expect(decide({ ...idle, tokens: 100_000 })).toEqual({ action: "skip", reason: "small" });
  });

  test("still running, as with an open question", () => {
    expect(decide({ ...idle, busy: true })).toEqual({ action: "skip", reason: "busy" });
  });

  test("already compacted", () => {
    expect(decide({ ...idle, tokens: undefined })).toEqual({ action: "skip", reason: "compacted" });
  });

  test("the cache is gone, as after the computer has slept", () => {
    expect(decide({ ...idle, now: 40 * MIN })).toEqual({ action: "skip", reason: "cold" });
  });

  test("warming missed the cache", () => {
    expect(decide({ ...idle, session: { ...session, warmedAt: 4 * MIN, missedAt: 4 * MIN } })).toEqual({ action: "skip", reason: "cold" });
  });

  test("never warmed", () => {
    expect(decide({ ...idle, session: { warming, activityAt: 0 } })).toEqual({ action: "skip", reason: "not-warmed" });
  });
});
