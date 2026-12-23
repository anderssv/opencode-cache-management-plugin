import type { ResumeCost } from "./resume";
import { pillOf, statusOf, type Pill, type SessionWarming, type Status } from "./warming";

export interface PanelRow {
  readonly id: string;
  readonly title: string;
  readonly label: string;
  readonly amount?: string;
  readonly tone?: Pill["tone"];
  readonly details: Pill["rows"];
}

// The session whose cache is about to go first; then warming ones, cold, not warmed, and those not seen yet.
const ORDER: Record<Status["phase"] | "unknown", number> = { cooling: 0, warming: 1, cold: 2, off: 3, unknown: 4 };

/** The side panel's rows: every open top-level session and where its warming is. */
export function panelRows(
  sessions: readonly { readonly id: string; readonly title: string; readonly parentId?: string }[],
  stateOf: (sessionID: string) => SessionWarming | undefined,
  now: number,
  time: (epochMs: number) => string,
  resumeOf: (sessionID: string) => ResumeCost | undefined = () => undefined,
): PanelRow[] {
  return sessions
    .filter((session) => !session.parentId)
    .map((session) => {
      const state = stateOf(session.id);
      const status = state ? statusOf(state, now) : undefined;
      const pill = status ? pillOf(status, now, time, resumeOf(session.id)) : undefined;
      const row: PanelRow = {
        id: session.id,
        title: session.title || session.id,
        label: pill?.status ?? "No request yet",
        ...(pill?.amount ? { amount: pill.amount } : {}),
        ...(pill?.tone ? { tone: pill.tone } : {}),
        details: pill?.rows ?? [],
      };
      return { row, rank: ORDER[status?.phase ?? "unknown"], until: status && "cacheUntil" in status ? status.cacheUntil : 0 };
    })
    .sort((a, b) => a.rank - b.rank || (a.rank === 2 ? b.until - a.until : a.until - b.until))
    .map(({ row }) => row);
}
