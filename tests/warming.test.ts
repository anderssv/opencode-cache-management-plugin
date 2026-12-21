import { describe, expect, test } from "bun:test";
import { activityFromSession, cacheUsage, missedCache, parseDuration, pillOf, resolveWarming, statusOf } from "../core/warming";

const MIN = 60_000;

describe("parseDuration", () => {
  test("short and long forms", () => {
    expect(parseDuration("5m")).toBe(5 * MIN);
    expect(parseDuration("1h")).toBe(60 * MIN);
    expect(parseDuration("30 seconds")).toBe(30_000);
    expect(parseDuration("30 minutes")).toBe(30 * MIN);
    expect(parseDuration("1 hour")).toBe(60 * MIN);
    expect(parseDuration("soon")).toBeUndefined();
  });
});

describe("resolveWarming: the same rules as OpenCode's warming", () => {
  test("off unless the model or the top level turns it on; the model wins", () => {
    expect(resolveWarming(undefined)).toEqual({ kind: "off" });
    expect(resolveWarming({ warming: false }, true)).toEqual({ kind: "off" });
    expect(resolveWarming({}, true).kind).toBe("warm");
  });

  test("defaults: every 4 minutes for 30 minutes, the cache living 5 minutes", () => {
    expect(resolveWarming({ warming: true })).toEqual({ kind: "warm", intervalMs: 4 * MIN, durationMs: 30 * MIN, ttlMs: 5 * MIN });
  });

  test("auto interval is 90% of the cache's ttl", () => {
    expect(resolveWarming({ ttl: "5m", warming: true })).toEqual({ kind: "warm", intervalMs: 4.5 * MIN, durationMs: 30 * MIN, ttlMs: 5 * MIN });
  });

  test("fields from the model, then the top level, then the defaults", () => {
    expect(resolveWarming({ warming: { interval: "2 minutes" } }, { duration: "1 hour" })).toEqual({ kind: "warm", intervalMs: 2 * MIN, durationMs: 60 * MIN, ttlMs: 5 * MIN });
  });

  test("a cache that outlives the window isn't warmed", () => {
    expect(resolveWarming({ ttl: "1h", warming: true })).toEqual({ kind: "outlives" });
  });

  test("an interval as long as the window is invalid", () => {
    expect(resolveWarming({ warming: { interval: "30 minutes" } })).toEqual({ kind: "invalid" });
  });
});

describe("statusOf: where a session's warming is", () => {
  const warm = { kind: "warm" as const, intervalMs: 4 * MIN, durationMs: 30 * MIN, ttlMs: 5 * MIN };
  const at = (minutes: number) => minutes * MIN;

  test("warming: stops 30 minutes after the last request; the last warm at minute 28 keeps the cache until 33", () => {
    expect(statusOf({ warming: warm, activityAt: 0 }, at(10))).toEqual({ phase: "warming", stopsAt: at(30), cacheUntil: at(33) });
  });

  test("a warming request moves the schedule; a later request restarts the window", () => {
    expect(statusOf({ warming: warm, activityAt: 0, warmedAt: at(5) }, at(10))).toEqual({ phase: "warming", stopsAt: at(30), cacheUntil: at(34) });
    expect(statusOf({ warming: warm, activityAt: at(20) }, at(21))).toEqual({ phase: "warming", stopsAt: at(50), cacheUntil: at(53) });
  });

  test("after the window the cache lives on until its ttl, then it's cold", () => {
    expect(statusOf({ warming: warm, activityAt: 0 }, at(31))).toEqual({ phase: "cooling", stopsAt: at(30), cacheUntil: at(33) });
    expect(statusOf({ warming: warm, activityAt: 0 }, at(34))).toEqual({ phase: "cold", stopsAt: at(30), cacheUntil: at(33) });
  });

  test("a warming request that missed the cache stops warming: the cache lives from the last request", () => {
    expect(statusOf({ warming: warm, activityAt: 0, warmedAt: at(4), missedAt: at(4) }, at(6))).toEqual({ phase: "cooling", stopsAt: at(4), cacheUntil: at(9) });
  });

  test("no warming: says why", () => {
    expect(statusOf({ warming: { kind: "off" }, activityAt: 0 }, at(1))).toEqual({ phase: "off", why: "off" });
    expect(statusOf({ warming: { kind: "outlives" }, activityAt: 0 }, at(1))).toEqual({ phase: "off", why: "outlives" });
    expect(statusOf({ warming: { kind: "invalid" }, activityAt: 0 }, at(1))).toEqual({ phase: "off", why: "invalid" });
  });
});

describe("pillOf: the pill's label, tone and hover", () => {
  const at = (minutes: number) => minutes * MIN;
  const time = (ms: number) => `t${ms / MIN}`;

  test("warming: time left until the cache is gone", () => {
    const pill = pillOf({ phase: "warming", stopsAt: at(30), cacheUntil: at(33) }, at(10), time);
    expect(pill.label).toBe("Warm 23m");
    expect(pill.tone).toBe("success");
    expect(pill.title).toBe("Cache warming is on. Warming stops at t30 (in 20 min); the cache is gone around t33 (in 23 min).");
    expect(pill.rows).toEqual([
      { label: "Warming stops", detail: "t30 · in 20 min" },
      { label: "Cache expires", detail: "about t33 · in 23 min" },
    ]);
  });

  test("cooling: warning, under a minute shown as such", () => {
    const pill = pillOf({ phase: "cooling", stopsAt: at(30), cacheUntil: at(33) }, at(32.5), time);
    expect(pill.label).toBe("Cache <1m");
    expect(pill.tone).toBe("warning");
    expect(pill.title).toBe("Warming stopped at t30; the cache is gone around t33 (in under a minute).");
    expect(pill.rows).toEqual([
      { label: "Warming stopped", detail: "t30" },
      { label: "Cache expires", detail: "about t33 · in under a minute" },
    ]);
  });

  test("cold, and long times in hours", () => {
    expect(pillOf({ phase: "cold", stopsAt: at(30), cacheUntil: at(33) }, at(40), time)).toMatchObject({
      label: "Cold 7m ago",
      title: "The cache expired around t33 (7 min ago). The next request writes it again; warming starts again with it.",
      rows: [{ label: "Cache expired", detail: "about t33 · 7 min ago" }],
    });
    expect(pillOf({ phase: "cold", stopsAt: at(30), cacheUntil: at(33) }, at(33.5), time).label).toBe("Cold <1m ago");
    expect(pillOf({ phase: "cold", stopsAt: at(30), cacheUntil: at(33) }, at(130), time).label).toBe("Cold 1h 37m ago");
    expect(pillOf({ phase: "warming", stopsAt: at(90), cacheUntil: at(95) }, at(0), time).label).toBe("Warm 1h 35m");
  });
});

describe("pillOf: how many warming requests", () => {
  test("in the heading and the menu", () => {
    const pill = pillOf({ phase: "warming", stopsAt: 30 * MIN, cacheUntil: 33 * MIN, warms: 3 }, 10 * MIN, (ms) => `t${ms / MIN}`);
    expect(pill.title).toEndWith(" 3 warming requests so far.");
    expect(pill.rows.at(-1)).toEqual({ label: "Warming requests", detail: "3" });
  });
});

describe("missedCache: a warming request that read less from the cache than it wrote", () => {
  test("as OpenCode decides it", () => {
    expect(missedCache({ read: 10, write: 50 })).toBe(true);
    expect(missedCache({ read: 50_000, write: 20 })).toBe(false);
    expect(missedCache({ read: 0, write: 0 })).toBe(false);
  });
});

describe("cacheUsage: what a response read from and wrote to the cache", () => {
  test("Anthropic's usage, from a stream or a body", () => {
    expect(cacheUsage('event: message_start\ndata: {"usage":{"input_tokens":3,"cache_creation_input_tokens":120,"cache_read_input_tokens":45000}}')).toEqual({ read: 45000, write: 120 });
  });
  test("nothing said: undefined, which never counts as a miss", () => {
    expect(cacheUsage('{"usage":{"prompt_tokens":10}}')).toBeUndefined();
  });
});

describe("pillOf: not warmed", () => {
  const time = (ms: number) => `t${ms / MIN}`;
  test("says so, and why", () => {
    expect(pillOf({ phase: "off", why: "off" }, 0, time)).toEqual({
      label: "Not warmed",
      title: "Cache warming is off for this session's model.",
      rows: [{ label: "Why", detail: "warming is off for this model" }],
    });
    expect(pillOf({ phase: "off", why: "outlives" }, 0, time).rows).toEqual([{ label: "Why", detail: "the cache outlives the warming window" }]);
    expect(pillOf({ phase: "off", why: "invalid" }, 0, time).rows).toEqual([{ label: "Why", detail: "the warming setting is invalid (see the OpenCode log)" }]);
  });
});

describe("activityFromSession: for a session seen before the plugin was, when its last request was sent", () => {
  test("idle: about when it went idle; running: now; never run: unknown", () => {
    expect(activityFromSession({ busy: 100, idle: 500 }, 900)).toBe(500);
    expect(activityFromSession({ busy: 600, idle: 500 }, 900)).toBe(900);
    expect(activityFromSession({}, 900)).toBeUndefined();
  });
});

describe("pillOf: over 48 hours in whole days, rounded up", () => {
  const time = (ms: number) => `t${ms / MIN}`;
  test("49 hours ago is 3 days; 48 hours is still hours", () => {
    const cold = { phase: "cold" as const, stopsAt: 0, cacheUntil: 0 };
    expect(pillOf(cold, 49 * 60 * MIN, time).label).toBe("Cold 3d ago");
    expect(pillOf(cold, 49 * 60 * MIN, time).rows[0]!.detail).toBe("about t0 · 3 days ago");
    expect(pillOf(cold, 48 * 60 * MIN, time).label).toBe("Cold 48h 0m ago");
  });
});
