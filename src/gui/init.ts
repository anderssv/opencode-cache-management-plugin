// The window half. `bun run build` bundles this and the core module into gui/init.js, because the host loads CommonJS
// and has no module resolution for ../core.
import { panelRows, type PanelRow } from "../../core/panel";
import { pillOf, statusOf, type SessionWarming } from "../../core/warming";

declare const require: (id: string) => any;
declare const module: { exports: unknown };
declare const task: { spawn(fn: () => unknown): unknown; delay(seconds: number, fn: () => unknown): unknown };

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "cache-warming";

module.exports = plugin.defineWindow((ctx: any) => {
  const { Server, System, I18n, Sessions, Tabs } = ctx.services;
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

  const stateOf = (sessionID: string) => {
    if (!sessions.has(sessionID)) {
      sessions.set(sessionID, null);
      load(sessionID);
    }
    return sessions.get(sessionID) ?? undefined;
  };
  const time = (at: number) => I18n.Date(at, "time");

  const pillFor = (props: any) => {
    const sessionID = (props.sessionId ?? props.session?.id) as string | undefined;
    if (!sessionID) return undefined;
    const session = stateOf(sessionID);
    if (!session) return undefined;
    const now = System.Now();
    return pillOf(statusOf(session, now), now, time);
  };

  ctx.AddComposerPill({
    id: "warming",
    show: (props: any) => {
      changed.Version();
      const pill = pillFor(props);
      if (!pill) return undefined;
      return {
        icon: "waveform",
        label: pill.label,
        title: pill.title,
        ...(pill.tone ? { tone: pill.tone } : {}),
        // Used only by a host without renderMenu.
        rows: pill.rows.map((row, index) => ({ id: `row-${index}`, ...row })),
      };
    },
    // A pill has no tooltip, so its popover shows the full text, wrapped, and the times line by line.
    renderMenu: (view: any, props: any) => {
      changed.Version();
      const pill = pillFor(props);
      if (!pill) return null;
      return view.Memo("menu", `${changed.Version()}:${pill.title}`, () =>
        ui.col({ w: "full", pad: 8, gap: 8 }, [
          ui.text(pill.title, { wrap: true, selectable: true }),
          ...pill.rows.map((row) =>
            ui.row({ gap: 8, align: "center" }, [ui.text(row.label, { color: "text-weak", grow: 1 }), ui.text(row.detail, { size: 12 })]),
          ),
        ]),
      );
    },
  });

  // Tabs and sessions opening, closing or being renamed change the panel's list.
  Tabs.Changed.Connect(() => changed.Fire());
  Sessions.Changed.Connect(() => changed.Fire());

  const panelRow = (row: PanelRow, routed: string | undefined) =>
    ui.frame(
      {
        key: `session-${row.id}`,
        direction: "col",
        gap: 2,
        pad: 6,
        radius: 6,
        w: "full",
        minW: 0,
        cursor: "pointer",
        hover: "surface-hover",
        ...(row.id === routed ? { fill: "surface-selected" } : {}),
        onPress: () => Tabs.Open({ sessionId: row.id, server: Sessions.Get(row.id)?.serverId ?? "local", focus: true }),
      },
      [
        ui.row({ gap: 8, align: "center", w: "full", minW: 0 }, [
          ui.icon("waveform", { size: 14, ...(row.tone ? { tone: row.tone } : { color: "icon-weak" }) }),
          ui.text(row.title, { grow: 1, truncate: true, minW: 0 }),
          ui.text(row.label, { size: 12, color: "text-weak" }),
        ]),
        ...row.details.map((line) => ui.text(`${line.label} · ${line.detail}`, { size: 12, color: "text-weak", wrap: true, pl: 22 })),
      ],
    );

  ctx.AddPanel({
    id: "sessions",
    title: "Cache warming",
    icon: "waveform",
    description: "Cache warming status and times for every open session",
    render: (view: any, props: any) =>
      view.Memo("sessions", `${changed.Version()}:${props.sessionId}`, () => {
        const now = System.Now();
        const rows = panelRows(Sessions.Open() as { id: string; title: string; parentId?: string }[], stateOf, now, time);
        return ui.col(
          { w: "full", pad: 8, gap: 4 },
          rows.length ? rows.map((row) => panelRow(row, props.sessionId)) : [ui.text("No open sessions", { color: "text-weak" })],
        );
      }),
  });
});
