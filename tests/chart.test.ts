import { describe, expect, test } from "bun:test";
import { gapShapes } from "../core/chart";

const fills = (days: { saved: number; spent: number }[]) => gapShapes(days, 100, 100).filter((s) => s.kind === "polygon");

describe("gapShapes: the gap between saved and spent, coloured by who is ahead", () => {
  test("green where saved is above spent", () => {
    expect(fills([{ saved: 2, spent: 1 }, { saved: 4, spent: 1 }])).toEqual([
      { kind: "polygon", fill: "status-success", points: [[0, 50], [100, 0], [100, 75], [0, 75]] },
    ]);
  });

  test("red where spent is above saved", () => {
    expect(fills([{ saved: 0, spent: 1 }, { saved: 0, spent: 1 }]).map((s) => s.fill)).toEqual(["status-danger"]);
  });

  test("split where the lines cross", () => {
    expect(fills([{ saved: 0, spent: 2 }, { saved: 2, spent: 0 }])).toEqual([
      { kind: "polygon", fill: "status-danger", points: [[0, 100], [50, 50], [0, 0]] },
      { kind: "polygon", fill: "status-success", points: [[50, 50], [100, 0], [100, 100]] },
    ]);
  });

  test("nothing to fill where there is no gap", () => {
    expect(fills([{ saved: 0, spent: 0 }, { saved: 0, spent: 0 }])).toEqual([]);
  });

  test("a line for saved and one for spent", () => {
    expect(gapShapes([{ saved: 1, spent: 0 }, { saved: 1, spent: 0 }], 100, 100).filter((s) => s.kind === "polyline")).toHaveLength(2);
  });
});
