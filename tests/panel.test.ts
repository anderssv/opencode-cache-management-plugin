import { describe, expect, test } from "bun:test";
import { panelRows } from "../core/panel";

const MIN = 60_000;
const warm = { kind: "warm" as const, intervalMs: 4 * MIN, durationMs: 30 * MIN, ttlMs: 5 * MIN };
const time = (ms: number) => `t${ms / MIN}`;

describe("panelRows: every open session's warming, the one about to lose its cache first", () => {
  const sessions = [
    { id: "a", title: "Cold one" },
    { id: "b", title: "Warm one" },
    { id: "c", title: "Cooling one" },
    { id: "d", title: "Off one" },
    { id: "e", title: "Not seen" },
    { id: "f", title: "Subagent", parentId: "a" },
  ];
  const states = new Map([
    ["a", { warming: warm, activityAt: 0 }],
    ["b", { warming: warm, activityAt: 50 * MIN }],
    ["c", { warming: warm, activityAt: 28 * MIN }],
    ["d", { warming: { kind: "off" as const }, activityAt: 0 }],
  ]);

  test("order: cooling, warming, cold, not warmed, unknown; subagents left out", () => {
    const rows = panelRows(sessions, (id) => states.get(id), 60 * MIN, time);
    expect(rows.map((r) => [r.id, r.label])).toEqual([
      ["c", "Cache 1m"],
      ["b", "Warm 23m"],
      ["a", "Cold 27m ago"],
      ["d", "Not warmed"],
      ["e", "No request yet"],
    ]);
  });

  test("each row has its title, tone and the pill's lines", () => {
    const [cooling] = panelRows(sessions, (id) => states.get(id), 60 * MIN, time);
    expect(cooling).toEqual({
      id: "c",
      title: "Cooling one",
      label: "Cache 1m",
      tone: "warning",
      details: [
        { label: "Warming stopped", detail: "t58" },
        { label: "Cache until", detail: "t61 · in 1 min" },
      ],
    });
  });

  test("an untitled session shows its id", () => {
    expect(panelRows([{ id: "x", title: "" }], () => undefined, 0, time)[0]!.title).toBe("x");
  });

  test("what coming back costs has its own column, not in the status", () => {
    const rows = panelRows(sessions, (id) => states.get(id), 60 * MIN, time, () => ({ warm: 0.05, cold: 1.25 }));
    expect(rows.slice(0, 3).map((r) => [r.label, r.amount])).toEqual([["Cache 1m", "$0.05"], ["Warm 23m", "$0.05"], ["Cold", "$1.25"]]);
  });
});
