// What warming and idle compaction saved and cost per day, from the plugin's logs and the models' list prices.
// Savings are against the same pauses without either: every one of them writing the whole context again.

export interface Price {
  readonly input: number;
  readonly output: number;
  readonly read: number;
  readonly write: number;
}

interface Logged {
  readonly at: string;
  readonly provider: string;
  readonly model: string;
}

export interface WarmingLine extends Logged {
  readonly input?: number;
  readonly output?: number;
  readonly cacheRead?: number;
  readonly cacheWrite?: number;
}

/** The first request after a pause longer than the cache's lifetime, or after an idle compaction. */
export interface ResumeLine extends Logged {
  readonly sessionID: string;
  readonly gapMs: number;
  /** A warming request was sent during the pause. */
  readonly warmed: boolean;
  readonly input: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface CompactionLine extends Logged {
  readonly sessionID: string;
  readonly action: "compact" | "skip";
  readonly tokens?: number;
}

export interface Stats {
  readonly days: readonly { readonly day: string; readonly saved: number; readonly spent: number }[];
  readonly hits: number;
  readonly rewrites: number;
  readonly warmingCost: number;
  readonly compactions: number;
  readonly cameBack: number;
  readonly compactionCost: number;
  readonly compactionSaved: number;
  readonly unpriced: readonly string[];
}

/** Output of a compaction request, which isn't logged: the median in OpenCode's database. */
const SUMMARY_OUTPUT = 5_000;
const DAY_MS = 86_400_000;

export function priceOf(
  cost: readonly { readonly tier?: unknown; readonly input: number; readonly output: number; readonly cache: { readonly read: number; readonly write: number } }[],
): Price | undefined {
  const base = cost.find((c) => !c.tier);
  if (!base?.input) return undefined;
  return { input: base.input, output: base.output, read: base.cache.read, write: base.cache.write || base.input };
}

const dayOf = (epochMs: number) => {
  const date = new Date(epochMs);
  return `${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

export function statsOf(
  logs: { readonly warming: readonly WarmingLine[]; readonly resumes: readonly ResumeLine[]; readonly compactions: readonly CompactionLine[] },
  price: (provider: string, model: string) => Price | undefined,
  now: number,
  count: number,
): Stats {
  const days = Array.from({ length: count }, (_, i) => ({ day: dayOf(now - (count - 1 - i) * DAY_MS), saved: 0, spent: 0 }));
  const total = { hits: 0, rewrites: 0, warmingCost: 0, compactions: 0, cameBack: 0, compactionCost: 0, compactionSaved: 0 };
  const unpriced = new Set<string>();

  // A line's day and price, when it is within the days shown and its model has a price.
  const placed = (line: Logged) => {
    const day = days.find((d) => d.day === dayOf(Date.parse(line.at)));
    if (!day || now - Date.parse(line.at) > count * DAY_MS) return undefined;
    const p = price(line.provider, line.model);
    if (!p) unpriced.add(`${line.provider}/${line.model}`);
    return p ? { day, p } : undefined;
  };

  for (const line of logs.warming) {
    const found = placed(line);
    if (!found) continue;
    const { p } = found;
    const cost = ((line.input ?? 0) * p.input + (line.output ?? 0) * p.output + (line.cacheRead ?? 0) * p.read + (line.cacheWrite ?? 0) * p.write) / 1e6;
    found.day.spent += cost;
    total.warmingCost += cost;
  }

  const pending = new Map<string, number>();
  const events = [
    ...logs.compactions.filter((c) => c.action === "compact").map((line) => ({ at: line.at, compaction: line, resume: undefined })),
    ...logs.resumes.map((line) => ({ at: line.at, compaction: undefined, resume: line })),
  ].sort((a, b) => a.at.localeCompare(b.at));

  for (const { compaction, resume } of events) {
    if (compaction) {
      const found = placed(compaction);
      if (!found || compaction.tokens === undefined) continue;
      const cost = (compaction.tokens * found.p.read + SUMMARY_OUTPUT * found.p.output) / 1e6;
      found.day.spent += cost;
      total.compactionCost += cost;
      total.compactions++;
      pending.set(compaction.sessionID, compaction.tokens);
      continue;
    }
    const found = placed(resume!);
    if (!found) continue;
    const before = pending.get(resume!.sessionID);
    pending.delete(resume!.sessionID);
    if (before !== undefined) {
      const saved = (Math.max(0, before - resume!.input - resume!.cacheRead - resume!.cacheWrite) * found.p.write) / 1e6;
      found.day.saved += saved;
      total.compactionSaved += saved;
      total.cameBack++;
    } else if (resume!.cacheRead > resume!.cacheWrite) {
      total.hits++;
      if (resume!.warmed) found.day.saved += (resume!.cacheRead * (found.p.write - found.p.read)) / 1e6;
    } else total.rewrites++;
  }

  return { days, ...total, unpriced: [...unpriced].sort() };
}
