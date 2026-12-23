// Compacting an idle session while its cache is warm reads the context at the cache price; after the cache has expired
// the same compaction, or the next request, writes all of it again.
import { statusOf, type SessionWarming } from "./warming";

export const DEFAULT_PERCENT = 60;

// OpenCode's default `compaction.buffer`, which a plugin can't read.
const BUFFER_SHARE = 0.15;
const BUFFER_MIN = 16_000;
/** Time the compaction request needs to reach the cache before it expires. */
const MARGIN_MS = 30_000;

/** `percent` of the context size where OpenCode auto-compacts a model. */
export function compactAt(limit: { readonly context?: number; readonly input?: number }, percent: number): number | undefined {
  const window = Math.min(limit.input || Infinity, limit.context || Infinity);
  if (!Number.isFinite(window)) return undefined;
  const auto = window - Math.max(BUFFER_MIN, window * BUFFER_SHARE);
  return Math.round((auto * percent) / 100);
}

interface Message {
  readonly type: string;
  readonly tokens?: { readonly input: number; readonly cache: { readonly read: number; readonly write: number } };
}

/** The tokens the latest request sent; undefined when the session was compacted after it. */
export function contextTokens(messages: readonly Message[]): number | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const { type, tokens } = messages[i]!;
    if (type === "compaction") return undefined;
    if (type === "assistant" && tokens) return tokens.input + tokens.cache.read + tokens.cache.write;
  }
  return undefined;
}

export const isBusy = (time: { readonly busy?: number; readonly idle?: number }) =>
  time.busy !== undefined && (time.idle === undefined || time.busy > time.idle);

export type Decision = { readonly action: "compact" } | { readonly action: "skip"; readonly reason: "busy" | "compacted" | "small" | "not-warmed" | "cold" };

export function decide(idle: {
  readonly now: number;
  readonly session: SessionWarming;
  readonly busy: boolean;
  readonly tokens: number | undefined;
  readonly threshold: number;
}): Decision {
  const skip = (reason: Extract<Decision, { action: "skip" }>["reason"]) => ({ action: "skip", reason }) as const;
  if (idle.busy) return skip("busy");
  if (idle.tokens === undefined) return skip("compacted");
  if (idle.tokens < idle.threshold) return skip("small");
  const status = statusOf(idle.session, idle.now);
  if (status.phase === "off" || idle.session.warmedAt === undefined) return skip("not-warmed");
  if (idle.session.missedAt !== undefined || status.cacheUntil - idle.now < MARGIN_MS) return skip("cold");
  return { action: "compact" };
}
