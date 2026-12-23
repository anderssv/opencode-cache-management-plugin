import { describe, expect, test } from "bun:test";
import { resumeCost } from "../core/resume";
import { pillOf, resolveWarming, statusOf } from "../core/warming";

const MIN = 60_000;
const price = { input: 4, output: 20, read: 0.2, write: 5 };
const session = { warming: resolveWarming({ warming: true }), activityAt: 0 };
const pill = (now: number, resume?: { warm: number; cold: number }) => pillOf(statusOf(session, now), now, () => "10:00", resume);

describe("resumeCost: what reading or writing the context again costs", () => {
  test("warm reads it, cold writes it", () => {
    expect(resumeCost(200_000, price)).toEqual({ warm: 0.04, cold: 1 });
  });

  test("unknown without a size or a price", () => {
    expect(resumeCost(undefined, price)).toBeUndefined();
    expect(resumeCost(200_000, undefined)).toBeUndefined();
  });
});

describe("the pill with a resume cost", () => {
  const resume = { warm: 0.004, cold: 1 };

  test("a cold session says what resuming costs", () => {
    expect(pill(120 * MIN, resume)).toMatchObject({ label: "Cold · $1.00", status: "Cold", amount: "$1.00" });
    expect(pill(120 * MIN, resume).rows.at(-1)).toEqual({ label: "Resume", detail: "$1.00" });
  });

  test("a warm one keeps its label, the menu saying both prices", () => {
    expect(pill(MIN, resume).label).toBe(pill(MIN).label);
    expect(pill(MIN, resume).rows.slice(-2)).toEqual([
      { label: "Resume now", detail: "<$0.01" },
      { label: "Resume later", detail: "$1.00" },
    ]);
    expect(pill(MIN, resume).amount).toBe("<$0.01");
  });

  test("no amount when unknown", () => {
    expect(pill(120 * MIN).label).toStartWith("Cold ");
    expect(pill(120 * MIN).label).not.toContain("$");
  });
});
