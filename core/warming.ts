// Mirrors OpenCode's built-in session warming (https://opencode.ai/docs/warming/), which a plugin can't ask about:
// the same settings and timing, so the pill can say when warming stops and when the cache expires.

import type { ResumeCost } from "./resume";

const UNITS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
const WORDS: [RegExp, string][] = [[/^millis?(econds?)?$/, "ms"], [/^sec(ond)?s?$/, "s"], [/^min(ute)?s?$/, "m"], [/^hours?$/, "h"], [/^days?$/, "d"]];

/** "5m", "30 seconds", "1 hour": milliseconds, or undefined. */
export function parseDuration(text: string | undefined): number | undefined {
  const match = text?.trim().match(/^([\d.]+)\s*([a-z]+)$/i);
  if (!match) return undefined;
  const word = match[2]!.toLowerCase();
  const unit = UNITS[word] !== undefined ? word : WORDS.find(([pattern]) => pattern.test(word))?.[1];
  const value = Number(match[1]);
  return unit && Number.isFinite(value) ? value * UNITS[unit]! : undefined;
}

export type WarmingSetting = boolean | { readonly interval?: string; readonly duration?: string };

export type Warming =
  | { readonly kind: "off" }
  | { readonly kind: "unknown" }
  | { readonly kind: "outlives" }
  | { readonly kind: "invalid" }
  | { readonly kind: "warm"; readonly intervalMs: number; readonly durationMs: number; readonly ttlMs: number };

const DEFAULT_INTERVAL_MS = 4 * 60_000;
const DEFAULT_TTL_MS = 5 * 60_000;
const DEFAULT_DURATION_MS = 30 * 60_000;
export const DEFAULT_PROMPT = "This is a keep-alive request. Do not perform any work or use tools. Reply with exactly: OK";

/**
 * A model's `settings.cache` (its provider's merged in), resolved as OpenCode does. Without a setting there it's
 * unknown: OpenCode may warm it from its top-level `warming`, which a plugin can't read.
 */
export function resolveWarming(cache: { readonly ttl?: string; readonly warming?: WarmingSetting } | undefined): Warming {
  const own = cache?.warming;
  if (own === undefined) return { kind: "unknown" };
  if (!own) return { kind: "off" };
  const fields = typeof own === "object" ? own : {};
  const durationMs = fields.duration ? parseDuration(fields.duration) : DEFAULT_DURATION_MS;
  const ttl = parseDuration(cache?.ttl);
  const auto = !fields.interval || fields.interval === "auto";
  const intervalMs = auto ? (ttl ? ttl * 0.9 : DEFAULT_INTERVAL_MS) : parseDuration(fields.interval);
  if (durationMs === undefined || intervalMs === undefined || intervalMs <= 0) return { kind: "invalid" };
  if (intervalMs >= durationMs) return auto ? { kind: "outlives" } : { kind: "invalid" };
  return { kind: "warm", intervalMs, durationMs, ttlMs: ttl ?? Math.max(DEFAULT_TTL_MS, intervalMs) };
}

/** OpenCode stops warming a session after a warming request that read less from the cache than it wrote. */
export const missedCache = (cache: { readonly read: number; readonly write: number }) => cache.read < cache.write;

export interface SessionWarming {
  readonly warming: Warming;
  /** When the latest request that wasn't warming was sent: the window counts from it. */
  readonly activityAt: number;
  readonly warmedAt?: number;
  /** A warming request missed the cache: warming has stopped until the next request. */
  readonly missedAt?: number;
  readonly warms?: number;
}

export type Status = Timed | { readonly phase: "off"; readonly why: "off" | "unknown" | "outlives" | "invalid" };

export interface Timed {
  readonly phase: "warming" | "cooling" | "cold";
  readonly stopsAt: number;
  readonly cacheUntil: number;
  readonly warms?: number;
}

/** Where a session's warming is now. */
export function statusOf(session: SessionWarming, now: number): Status {
  const { warming } = session;
  if (warming.kind !== "warm") return { phase: "off", why: warming.kind };
  const lastSent = Math.max(session.activityAt, session.warmedAt ?? 0);
  const spent = session.warms ? { warms: session.warms } : {};
  const stopsAt = session.missedAt ?? session.activityAt + warming.durationMs;
  // Each warming request is sent an interval after the one before, as long as that is still inside the window.
  const more = session.missedAt !== undefined ? 0 : Math.max(0, Math.ceil((stopsAt - lastSent) / warming.intervalMs) - 1);
  const cacheUntil = lastSent + more * warming.intervalMs + warming.ttlMs;
  const phase = now < stopsAt ? "warming" : now < cacheUntil ? "cooling" : "cold";
  return { phase, stopsAt, cacheUntil, ...spent };
}

const DAYS_AFTER_MS = 48 * 3_600_000;
const days = (ms: number) => Math.ceil(ms / 86_400_000);

// Time left rounds up ("1m" until it's gone), time since rounds down; over 48 hours, whole days rounded up.
const span = (ms: number, round: (n: number) => number = Math.ceil) => {
  if (ms > DAYS_AFTER_MS) return `${days(ms)}d`;
  const minutes = round(ms / 60_000);
  if (ms < 60_000) return "<1m";
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
};
const inWords = (ms: number) => (ms < 60_000 ? "in under a minute" : `in ${Math.ceil(ms / 60_000)} min`);

export interface Pill {
  /** The capsule's text. */
  readonly label: string;
  /** The label without the amount, for where that has its own column. */
  readonly status: string;
  /** What coming back costs now. */
  readonly amount?: string;
  readonly tone?: "success" | "warning";
  /** A short heading. */
  readonly title: string;
  /** Label and value pairs, shown in two columns. */
  readonly rows: readonly { readonly label: string; readonly detail: string }[];
}

const dollars = (value: number) => (value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`);

/** A 24-hour clock time, local. */
export const clockTime = (epochMs: number) => {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

/** The pill for a status; `time` writes a clock time. */
export function pillOf(status: Status, now: number, time: (epochMs: number) => string, resume?: ResumeCost): Pill {
  if (status.phase === "off") return notWarmed(status.why);
  const requests = status.warms ? [{ label: "Warming requests", detail: String(status.warms) }] : [];
  const prices = resume ? [{ label: "Resume now", detail: dollars(resume.warm) }, { label: "Resume later", detail: dollars(resume.cold) }] : [];
  const until = (at: number) => `${time(at)} · ${inWords(at - now)}`;
  const amount = resume ? { amount: dollars(status.phase === "cold" ? resume.cold : resume.warm) } : {};
  switch (status.phase) {
    case "warming": {
      const label = `Warm ${span(status.cacheUntil - now)}`;
      const rows = [{ label: "Warming until", detail: until(status.stopsAt) }, { label: "Cache until", detail: until(status.cacheUntil) }, ...requests, ...prices];
      return { label, status: label, ...amount, tone: "success", title: "Cache is warm", rows };
    }
    case "cooling": {
      const label = `Cache ${span(status.cacheUntil - now)}`;
      const rows = [{ label: "Warming stopped", detail: time(status.stopsAt) }, { label: "Cache until", detail: until(status.cacheUntil) }, ...requests, ...prices];
      return { label, status: label, ...amount, tone: "warning", title: "Cache is cooling", rows };
    }
    case "cold": {
      const since = now - status.cacheUntil;
      const ago = since < 60_000 ? "under a minute ago" : since > DAYS_AFTER_MS ? `${days(since)} days ago` : `${Math.floor(since / 60_000)} min ago`;
      return {
        label: resume ? `Cold · ${dollars(resume.cold)}` : `Cold ${span(since, Math.floor)} ago`,
        status: resume ? "Cold" : `Cold ${span(since, Math.floor)} ago`,
        ...amount,
        title: "Cache is cold",
        rows: [{ label: "Expired", detail: `${time(status.cacheUntil)} · ${ago}` }, ...requests, ...(resume ? [{ label: "Resume", detail: dollars(resume.cold) }] : [])],
      };
    }
  }
}

const WHY = {
  off: "warming is off for this model",
  outlives: "the cache outlives the warming window",
  invalid: "the warming setting is invalid (see the OpenCode log)",
} as const;

function notWarmed(why: keyof typeof WHY | "unknown"): Pill {
  if (why === "unknown")
    return {
      label: "Warming unknown",
      status: "Warming unknown",
      title: "Warming unknown",
      rows: [{ label: "To see times", detail: "set settings.cache.warming on the provider" }],
    };
  return {
    label: "Not warmed",
    status: "Not warmed",
    title: "Cache is not warmed",
    rows: [{ label: "Why", detail: WHY[why] }],
  };
}

/**
 * A session's last request, from its busy and idle times, for a session whose requests the plugin didn't see (it
 * was loaded after them). The last request was sent a little before the session went idle; while it runs, it's now.
 */
export function activityFromSession(time: { readonly busy?: number; readonly idle?: number }, now: number): number | undefined {
  if (time.busy !== undefined && (time.idle === undefined || time.busy > time.idle)) return now;
  return time.idle;
}
