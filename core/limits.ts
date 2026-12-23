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

export const isPattern = (text: string) => /^[^\s/]+\/\S+$/.test(text);

/** "300000", "300k" or "1M"; undefined for anything else. */
export function parseTokens(text: string): number | undefined {
  const match = text.trim().match(/^(\d+)\s*([km]?)$/i);
  return (match && Number(match[1]) * UNITS[match[2]!.toLowerCase()]!) || undefined;
}

export const formatTokens = (tokens: number) => (tokens % 1000 ? String(tokens) : `${tokens / 1000}k`);

/** The limits with `rule` in the place of `replacing` (at the end without one), or with `replacing` removed. */
export function withRule(limits: InputLimits, replacing: string | undefined, rule: readonly [string, number] | undefined): InputLimits {
  const entries: (readonly [string, number])[] = Object.entries(limits);
  const at = entries.findIndex(([pattern]) => pattern === replacing);
  entries.splice(at < 0 ? entries.length : at, at < 0 ? 0 : 1, ...(rule ? [rule] : []));
  return Object.fromEntries(entries);
}
