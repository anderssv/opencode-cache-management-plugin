// Caps on models' input limits, so their sessions are compacted earlier. OpenCode only sets limits model by model.

/** "provider/model" patterns, where `*` is any text, and the most input tokens a matching model gets. */
export type InputLimits = Readonly<Record<string, number>>;

interface Model {
  readonly providerID: string;
  readonly id: string;
  readonly limit?: { readonly context?: number; readonly input?: number };
}

const regex = (pattern: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);

// The model's name from each of its words, so "opus-*" matches "claude-opus-5.6".
const names = ({ providerID, id }: Model) => id.split("-").map((_, word, words) => `${providerID}/${words.slice(word).join("-")}`);

/** The lowered input limit for a model; undefined when no cap changes it. */
export function capped(model: Model, limits: InputLimits): number | undefined {
  const caps = Object.entries(limits).filter(([pattern]) => names(model).some((name) => regex(pattern).test(name)));
  if (!caps.length) return undefined;
  const cap = Math.min(...caps.map(([, tokens]) => tokens));
  const window = Math.min(model.limit?.input || Infinity, model.limit?.context || Infinity);
  return cap < window ? cap : undefined;
}

const UNITS: Record<string, number> = { "": 1, k: 1000, m: 1_000_000 };

/** "*\/opus-*=300k, github-copilot/*=400k"; undefined when any part of it can't be read. */
export function parseLimits(text: string): InputLimits | undefined {
  const entries: [string, number][] = [];
  for (const part of text.split(",").filter((p) => p.trim())) {
    const match = part.match(/^\s*([^=\s]+\/[^=\s]+)\s*=\s*(\d+)\s*([km]?)\s*$/i);
    const tokens = match ? Number(match[2]) * UNITS[match[3]!.toLowerCase()]! : 0;
    if (!tokens) return undefined;
    entries.push([match![1]!, tokens]);
  }
  return Object.fromEntries(entries);
}

export const formatLimits = (limits: InputLimits) =>
  Object.entries(limits)
    .map(([pattern, tokens]) => `${pattern}=${tokens % 1000 ? tokens : `${tokens / 1000}k`}`)
    .join(", ");
