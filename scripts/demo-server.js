// Stands in for the plugin's server half in scripts/render.ts: the app's demo scenes have none. It is pasted into a
// copy of the window bundle, so `ctx` and `task` are the plugin's.
const __server = {
  OnEvent: () => ({ Connect: () => {} }),
  RpcAsync: async (_id, method, input) => {
    // An answer within the same render is missed until the next refresh; a real one never is that fast.
    await new Promise((resolve) => task.delay(0.2, resolve));
    const now = ctx.services.System.Now();
    const MIN = 60000;
    const warming = { kind: "warm", intervalMs: 4 * MIN, durationMs: 30 * MIN, ttlMs: 5 * MIN };
    if (method === "session") {
      const n = [...input.sessionID].reduce((sum, c) => sum + c.charCodeAt(0), 0) % 3;
      const ago = input.sessionID.includes("fx0001") ? 10 : [2, 31, 90][n];
      return ok({ session: { warming, activityAt: now - ago * MIN, warms: Math.min(7, Math.floor(ago / 4)) }, resume: { warm: 0.05, cold: 1.25 } });
    }
    if (method === "stats") {
      const days = Array.from({ length: 14 }, (_, i) => ({ day: `01-${String(i + 1).padStart(2, "0")}`, saved: 1 + ((i * 7) % 5) * 0.8, spent: 0.6 + ((i * 3) % 4) * 0.4 }));
      const stats = { days, hits: 42, rewrites: 6, warmingCost: 9.4, compactions: 11, cameBack: 7, compactionCost: 1.9, compactionSaved: 8.2, unpriced: [] };
      return ok({ stats, percent: 60, suggestion: { compactions: 11, cameBack: 7, justUnder: 3 } });
    }
    return ok({ enabled: true, percent: 60, inputLimits: { "*/claude-opus-*": 300000, "github-copilot/*": 400000 } });
  },
};
function ok(output) {
  return { ok: true, json: { output } };
}
// Replayed clicks are unreliable in sequence, so the side panel is opened through the app's API.
if (__openPanel) task.delay(1, () => ctx.services.Layout.OpenPanel("sessions"));
