import type { CompactionLine } from "./stats";

export interface Suggestion {
  /** The percentage to use; undefined until there are enough compactions to say. */
  readonly percent: number | undefined;
  readonly compactions: number;
  readonly cameBack: number;
  /** Idle sessions that 10 points lower would have compacted too. */
  readonly justUnder: number;
}

export const ENOUGH = 20;
/** Time to have come back in, before a compaction counts. */
const SETTLED_MS = 3 * 86_400_000;
const STEP = 10;

export function suggestionOf(
  looks: readonly (CompactionLine & { readonly reason?: string; readonly threshold?: number; readonly percent?: number })[],
  resumes: readonly { readonly sessionID: string; readonly at: string }[],
  current: number,
  now: number,
): Suggestion {
  const settled = looks.filter((l) => l.percent === current && now - Date.parse(l.at) >= SETTLED_MS);
  const compacted = settled.filter((l) => l.action === "compact");
  const cameBack = compacted.filter((c) => resumes.some((r) => r.sessionID === c.sessionID && r.at > c.at)).length;
  const justUnder = settled.filter((l) => l.reason === "small" && l.tokens !== undefined && l.threshold !== undefined && l.tokens >= (l.threshold / current) * (current - STEP)).length;
  const counts = { compactions: compacted.length, cameBack, justUnder };
  if (compacted.length < ENOUGH) return { percent: undefined, ...counts };
  const share = cameBack / compacted.length;
  const percent = share >= 0.8 && justUnder >= 5 ? Math.max(10, current - STEP) : share < 0.4 ? Math.min(100, current + STEP) : current;
  return { percent, ...counts };
}
