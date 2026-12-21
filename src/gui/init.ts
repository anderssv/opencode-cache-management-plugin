// The window half. `bun run build` bundles this and the core module into gui/init.js, because the host loads CommonJS
// and has no module resolution for ../core.
import { pillOf, statusOf, type SessionWarming } from "../../core/warming";

declare const require: (id: string) => any;
declare const module: { exports: unknown };
declare const task: { spawn(fn: () => unknown): unknown; delay(seconds: number, fn: () => unknown): unknown };

const plugin = require("@opencode/plugin");

const RPC_ID = "cache-warming";

module.exports = plugin.defineWindow((ctx: any) => {
  const { Server, System, I18n } = ctx.services;
  const changed = ctx.CreateSignal();
  const sessions = new Map<string, SessionWarming | null>();

  const load = (sessionID: string) =>
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, "session", { sessionID });
      if (!res.ok) return;
      sessions.set(sessionID, (res.json?.output?.session as SessionWarming | undefined) ?? null);
      changed.Fire();
    });

  Server.OnEvent(`rpc.${RPC_ID}.changed`).Connect((event: any) => {
    const data = (event.data ?? {}) as { sessionID?: string; session?: SessionWarming };
    if (!data.sessionID) return;
    sessions.set(data.sessionID, data.session ?? null);
    changed.Fire();
  });

  // The countdown moves on its own; the server's state is read again now and then in case an event was missed.
  let ticks = 0;
  const loop = () =>
    task.delay(15, () => {
      ticks += 1;
      if (ticks % 4 === 0) for (const sessionID of sessions.keys()) load(sessionID);
      changed.Fire();
      loop();
    });
  loop();

  ctx.AddComposerPill({
    id: "warming",
    show: (props: any) => {
      changed.Version();
      const sessionID = (props.sessionId ?? props.session?.id) as string | undefined;
      if (!sessionID) return undefined;
      if (!sessions.has(sessionID)) {
        sessions.set(sessionID, null);
        load(sessionID);
      }
      const session = sessions.get(sessionID);
      const now = System.Now();
      if (!session) return undefined;
      const status = statusOf(session, now);
      const pill = pillOf(status, now, (at) => I18n.Date(at, "time"));
      return {
        icon: "waveform",
        label: pill.label,
        title: pill.title,
        // Not in the pill's documented fields (the host shows `title` only as the menu's heading); `help` is the
        // tooltip field of the host's other UI nodes, tried here for the hover.
        help: pill.title,
        ...(pill.tone ? { tone: pill.tone } : {}),
        rows: pill.rows.map((row, index) => ({ id: `row-${index}`, ...row })),
      };
    },
  });
});
