import { describe, expect, test } from "bun:test";
import { settingsOf } from "../core/settings";

describe("settingsOf: idle compaction, from the config's options and what was saved in the app", () => {
  test("on at 60% with nothing said", () => {
    expect(settingsOf(undefined, undefined)).toEqual({ enabled: true, percent: 60, inputLimits: {} });
  });

  test("the config's options are the default", () => {
    expect(settingsOf({ percent: 40 }, undefined)).toMatchObject({ enabled: true, percent: 40 });
    expect(settingsOf(false, undefined)).toMatchObject({ enabled: false, percent: 60 });
  });

  test("what was saved in the app wins, field by field", () => {
    expect(settingsOf(false, { enabled: true })).toMatchObject({ enabled: true, percent: 60 });
    expect(settingsOf({ percent: 40 }, { percent: 70 })).toMatchObject({ enabled: true, percent: 70 });
  });

  test("a percentage is a whole number from 10 to 100", () => {
    expect(settingsOf(undefined, { percent: 3 }).percent).toBe(10);
    expect(settingsOf(undefined, { percent: 140 }).percent).toBe(100);
    expect(settingsOf(undefined, { percent: 55.4 }).percent).toBe(55);
    expect(settingsOf({ percent: 40 }, { percent: "x" as unknown as number }).percent).toBe(40);
  });

  test("input limits: the config's, until the app has saved its own, also an empty one", () => {
    const option = { "*/opus-*": 300_000 };
    expect(settingsOf(undefined, undefined, option).inputLimits).toEqual(option);
    expect(settingsOf(undefined, { inputLimits: {} }, option).inputLimits).toEqual({});
    expect(settingsOf(undefined, { inputLimits: { "*/*": 1000 } }, option).inputLimits).toEqual({ "*/*": 1000 });
  });
});
