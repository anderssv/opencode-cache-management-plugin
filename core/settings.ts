import { DEFAULT_PERCENT } from "./compaction";
import type { InputLimits } from "./limits";

export interface Settings {
  readonly enabled: boolean;
  readonly percent: number;
  readonly inputLimits: InputLimits;
}

const percentOf = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? Math.min(100, Math.max(10, Math.round(value))) : undefined);

/** `option` and `limits` are the config's `idleCompaction` and `inputLimits`; `saved` is what was set in the app, which wins. */
export function settingsOf(option: false | { readonly percent?: number } | undefined, saved: Partial<Settings> | undefined, limits?: InputLimits): Settings {
  return {
    enabled: typeof saved?.enabled === "boolean" ? saved.enabled : option !== false,
    percent: percentOf(saved?.percent) ?? percentOf(option === false ? undefined : option?.percent) ?? DEFAULT_PERCENT,
    inputLimits: saved?.inputLimits ?? limits ?? {},
  };
}
