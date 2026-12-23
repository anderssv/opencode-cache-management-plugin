import type { Price } from "./stats";

export interface ResumeCost {
  /** Dollars for the next request while the cache is warm, and after it has expired. */
  readonly warm: number;
  readonly cold: number;
}

export function resumeCost(tokens: number | undefined, price: Price | undefined): ResumeCost | undefined {
  if (tokens === undefined || !price) return undefined;
  return { warm: (tokens * price.read) / 1e6, cold: (tokens * price.write) / 1e6 };
}
