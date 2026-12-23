// The window half. `bun run build` bundles this and the core module into gui/init.js, because the host loads CommonJS
// and has no module resolution for ../core.
import { panelRows, type PanelRow } from "../../core/panel";
import type { Stats } from "../../core/stats";
import { gapShapes } from "../../core/chart";
import { formatTokens, isPattern, parseTokens, withRule, type InputLimits } from "../../core/limits";
import type { ResumeCost } from "../../core/resume";
import { ENOUGH, type Suggestion } from "../../core/suggestion";
import { clockTime, pillOf, statusOf, type SessionWarming } from "../../core/warming";

declare const require: (id: string) => any;
declare const module: { exports: unknown };
declare const task: { spawn(fn: () => unknown): unknown; delay(seconds: number, fn: () => unknown): unknown };

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "cache-management";

module.exports = plugin.defineWindow((ctx: any) => {
  const { Server, System, Sessions, Tabs, Dialog, Layout } = ctx.services;
  const openPanel = () => Layout.OpenPanel("sessions");
  const changed = ctx.CreateSignal();
  const sessions = new Map<string, SessionWarming | null>();

  const resumes = new Map<string, ResumeCost | undefined>();

  const load = (sessionID: string) =>
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, "session", { sessionID });
      if (!res.ok) return;
      sessions.set(sessionID, (res.json?.output?.session as SessionWarming | undefined) ?? null);
      resumes.set(sessionID, res.json?.output?.resume as ResumeCost | undefined);
      changed.Fire();
    });

  Server.OnEvent(`rpc.${RPC_ID}.changed`).Connect((event: any) => {
    const data = (event.data ?? {}) as { sessionID?: string; session?: SessionWarming };
    if (!data.sessionID) return;
    sessions.set(data.sessionID, data.session ?? null);
    changed.Fire();
    // The event has no resume cost: read it with the session.
    load(data.sessionID);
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

  // Read when the panel is shown, at most once a minute.
  let performance: { stats: Stats; percent: number; suggestion?: Suggestion } | undefined;
  let performanceAt = 0;
  let performanceFailed = false;
  const loadPerformance = (now: number) => {
    if (now - performanceAt < 60_000) return;
    performanceAt = now;
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, "stats", {});
      performanceFailed = !res.ok;
      if (res.ok) performance = res.json?.output;
      changed.Fire();
    });
  };

  // The plugin's settings, shown under Settings › Extensions. `dragged` is the slider before it is let go.
  type Settings = { enabled: boolean; percent: number; inputLimits: InputLimits };
  let settings: Settings | undefined;
  let settingsAt = 0;
  let dragged: number | undefined;
  const callSettings = (change: Partial<Settings>) =>
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, "settings", change);
      if (!res.ok) return;
      settings = res.json?.output;
      dragged = undefined;
      performanceAt = 0;
      changed.Fire();
    });
  const loadSettings = () => {
    if (System.Now() - settingsAt < 60_000) return;
    settingsAt = System.Now();
    callSettings({});
  };
  const settingRow = (view: any, key: string, control: (current: Settings) => unknown) => {
    changed.Version();
    loadSettings();
    return view.Memo(key, `${changed.Version()}`, () => (settings ? control(settings) : ui.text("Loading…", { size: 12, color: "text-weak" })));
  };

  ctx.AddSetting({
    id: "idle-compaction",
    title: "Compact idle sessions",
    description: "When cache warming stops, compact a large session while its cache is still warm",
    keywords: "cache warming compaction",
    render: (view: any) =>
      settingRow(view, "enabled", (current) =>
        ui.switch({ checked: current.enabled, onChange: view.Handler((event: any) => callSettings({ enabled: event.checked })) }),
      ),
  });
  ctx.AddSetting({
    id: "idle-compaction-percent",
    title: "Compact when the context is over",
    description: "A share of the size where OpenCode compacts by itself",
    keywords: "cache warming compaction threshold percent",
    render: (view: any) =>
      settingRow(view, "percent", (current) => {
        const percent = dragged ?? current.percent;
        return ui.col({ gap: 4, w: 220 }, [
          ui.slider({
            key: "percent",
            value: percent,
            min: 10,
            max: 100,
            step: 5,
            disabled: !current.enabled,
            onChange: view.Handler((event: any) => {
              dragged = event.numberValue;
              changed.Fire();
              if (event.committed) callSettings({ percent: event.numberValue });
            }),
          }),
          // 85% of a 300k window is where auto-compaction starts.
          ui.text(`${percent}% · ${Math.round((255 * percent) / 100)}k on a 300k model`, { size: 12, color: "text-weak" }),
        ]);
      }),
  });

  // Typed in the app's own dialog, asked again until it can be read; undefined when cancelled.
  const ask = async <T>(title: string, body: string, initial: string, read: (text: string) => T | undefined): Promise<T | undefined> => {
    let text = initial;
    let retry = false;
    for (;;) {
      const answer = (await Dialog.PromptAsync({ title, body: retry ? `Can't read "${text}". ${body}` : body, initial: text })) as string | null | undefined;
      if (answer == null) return undefined;
      const value = read(answer.trim());
      if (value !== undefined) return value;
      text = answer;
      retry = true;
    }
  };
  const askPattern = (initial: string) =>
    ask("Models to limit", "provider/model, where * matches anything, such as */claude-opus-*", initial, (text) => (isPattern(text) ? text : undefined));
  const askTokens = (initial: string) => ask("Input limit", "Tokens, such as 300000 or 300k", initial, parseTokens);
  const saveRule = (replacing: string | undefined, rule: readonly [string, number] | undefined) => {
    if (settings) callSettings({ inputLimits: withRule(settings.inputLimits, replacing, rule) });
  };
  const addRule = () =>
    task.spawn(async () => {
      const pattern = await askPattern("*/claude-opus-*");
      if (pattern === undefined) return;
      const tokens = await askTokens("300k");
      if (tokens !== undefined) saveRule(undefined, [pattern, tokens]);
    });
  const editPattern = (pattern: string, tokens: number) =>
    task.spawn(async () => {
      const next = await askPattern(pattern);
      if (next !== undefined) saveRule(pattern, [next, tokens]);
    });
  const editTokens = (pattern: string, tokens: number) =>
    task.spawn(async () => {
      const next = await askTokens(formatTokens(tokens));
      if (next !== undefined) saveRule(pattern, [pattern, next]);
    });

  ctx.AddSetting({
    id: "input-limits",
    title: "Input limits",
    description: "Compact models sooner: the most input tokens for models matching a pattern",
    keywords: "context input limit tokens model cap",
    render: (view: any) =>
      settingRow(view, "limits", (current) =>
        ui.col({ gap: 6, w: 320 }, [
          ...Object.entries(current.inputLimits).map(([pattern, tokens]) =>
            ui.row({ key: `rule-${pattern}`, gap: 6, align: "center", w: "full" }, [
              ui.button({ key: "pattern", text: pattern, size: "small", grow: 1, onPress: view.Handler(() => editPattern(pattern, tokens)) }),
              ui.button({ key: "tokens", text: formatTokens(tokens), size: "small", onPress: view.Handler(() => editTokens(pattern, tokens)) }),
              ui.iconButton({ key: "remove", icon: "close-small", label: "Remove", help: "Remove", size: "small", onPress: view.Handler(() => saveRule(pattern, undefined)) }),
            ]),
          ),
          ui.button({ key: "add", text: "Add limit", icon: "plus-small", size: "small", onPress: view.Handler(addRule) }),
        ]),
      ),
  });

  const money = (value: number) => `$${value.toFixed(2)}`;
  // Every label and value, in the popover, the panel's rows and the stats, in the same two columns.
  const line = (label: string, detail: string) =>
    ui.row({ gap: 8, align: "start", w: "full", minW: 0 }, [
      ui.text(label, { size: 12, color: "text-weak", w: 120 }),
      ui.text(detail, { size: 12, wrap: true, grow: 1, minW: 0 }),
    ]);
  const note = (text: string, extra: Record<string, unknown> = {}) => ui.text(text, { size: 12, color: "text-weak", wrap: true, ...extra });
  const suggestionView = (current: number, suggestion: Suggestion | undefined) => {
    if (!current || !suggestion) return [];
    const { percent, compactions, cameBack, justUnder } = suggestion;
    if (percent === undefined) return [note(`Threshold suggestion after ${ENOUGH} compactions (${compactions} so far).`, { pt: 8 })];
    const what = percent === current ? `keep ${current}%` : `${percent < current ? "lower" : "raise"} to ${percent}%`;
    return [
      ui.text(`Suggestion: ${what}`, { weight: "semibold", pt: 8 }),
      note(`Came back to ${cameBack} of ${compactions} compacted sessions; ${justUnder} idle ones were just under. It can't tell if a summary lost something.`),
    ];
  };
  const performanceView = () => {
    if (!performance) return performanceFailed ? [note("Couldn't read the savings; see the OpenCode log.", { pt: 12 })] : [];
    const { stats, percent } = performance;
    const net = stats.days.reduce((sum, d) => sum + d.saved - d.spent, 0);
    const headline = net > 0 ? `Saved ${money(net)}` : net < 0 ? `Cost ${money(-net)} more than it saved` : "No saving yet";
    return [
      ui.text(headline, { size: 20, weight: "semibold", pt: 16, ...(net ? { color: net > 0 ? "status-success" : "status-danger" } : {}) }),
      note(`Last ${stats.days.length} days, estimated`),
      ui.row({ gap: 8, w: "full", pt: 8 }, [
        ui.text("saved (strong) · spent (faint)", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(`top ${money(Math.max(0, ...stats.days.flatMap((d) => [d.saved, d.spent])))}`, { size: 11, color: "text-weak" }),
      ]),
      ui.canvas({ w: "full", h: 140, viewBox: [300, 140], shapes: gapShapes(stats.days, 300, 140) }),
      ui.row({ w: "full", pb: 8 }, [
        ui.text(stats.days[0]?.day ?? "", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(stats.days.at(-1)?.day ?? "", { size: 11, color: "text-weak" }),
      ]),
      line("Warming cost", money(stats.warmingCost)),
      line("Cache hits", `${stats.hits} of ${stats.hits + stats.rewrites} pauses`),
      line("Compactions", `${stats.compactions}, came back to ${stats.cameBack}`),
      ...suggestionView(percent, performance.suggestion),
      ...(stats.unpriced.length ? [note(`No price for ${stats.unpriced.join(", ")}`)] : []),
    ];
  };

  const stateOf = (sessionID: string) => {
    if (!sessions.has(sessionID)) {
      sessions.set(sessionID, null);
      load(sessionID);
    }
    return sessions.get(sessionID) ?? undefined;
  };

  const pillFor = (props: any) => {
    const sessionID = (props.sessionId ?? props.session?.id) as string | undefined;
    if (!sessionID) return undefined;
    const session = stateOf(sessionID);
    if (!session) return undefined;
    const now = System.Now();
    return pillOf(statusOf(session, now), now, clockTime, resumes.get(sessionID));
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
        rows: [...pill.rows.map((row, index) => ({ id: `row-${index}`, ...row })), { id: "open-panel", label: "Open side panel", run: openPanel }],
      };
    },
    // A pill has no tooltip, so its popover shows the full text, wrapped, and the times line by line.
    renderMenu: (view: any, props: any) => {
      changed.Version();
      const pill = pillFor(props);
      if (!pill) return null;
      return view.Memo("menu", `${changed.Version()}:${pill.label}`, () =>
        ui.col({ w: "full", pad: 8, gap: 4 }, [
          ui.text(pill.title, { weight: "semibold", pb: 4 }),
          ...pill.rows.map((row) => line(row.label, row.detail)),
          ui.button({ key: "open-panel", text: "Open side panel", size: "small", mt: 8, onPress: view.Handler(openPanel) }),
        ]),
      );
    },
  });

  // Tabs and sessions opening, closing or being renamed change the panel's list.
  Tabs.Changed.Connect(() => changed.Fire());
  Sessions.Changed.Connect(() => changed.Fire());

  // Rows show one line each; the current session's details are open unless closed.
  const expanded = new Map<string, boolean>();
  const panelRow = (row: PanelRow, routed: string | undefined) => {
    const open = expanded.get(row.id) ?? row.id === routed;
    // The arrow is beside the row's button, not inside it, so pressing it doesn't also open the session.
    return ui.row({ key: `session-${row.id}`, gap: 2, align: "start", w: "full", minW: 0, radius: 6, ...(row.id === routed ? { fill: "surface-selected" } : {}) }, [
      ui.iconButton({
        key: "expand",
        icon: open ? "chevron-down" : "chevron-right",
        label: open ? "Hide details" : "Show details",
        size: "small",
        opacity: row.details.length ? 1 : 0,
        onPress: () => {
          expanded.set(row.id, !open);
          changed.Fire();
        },
      }),
      ui.frame(
        {
          key: "session",
          direction: "col",
          gap: 2,
          py: 4,
          pr: 8,
          radius: 6,
          grow: 1,
          minW: 0,
          cursor: "pointer",
          hover: "surface-hover",
          onPress: () => Tabs.Open({ sessionId: row.id, server: Sessions.Get(row.id)?.serverId ?? "local", focus: true }),
        },
        [
          ui.row({ gap: 8, align: "center", w: "full", minW: 0 }, [
            ui.icon("waveform", { size: 14, ...(row.tone ? { tone: row.tone } : { color: "icon-weak" }) }),
            ui.text(row.title, { grow: 1, truncate: true, minW: 0 }),
            ui.text(row.label, { size: 12, color: "text-weak", w: 110 }),
            ui.text(row.amount ?? "", { size: 12, w: 48 }),
          ]),
          ...(open ? [ui.col({ gap: 2, pl: 22, pt: 2, w: "full" }, row.details.map((detail) => line(detail.label, detail.detail)))] : []),
        ],
      ),
    ]);
  };

  ctx.AddPanel({
    id: "sessions",
    title: "Cache management",
    icon: "waveform",
    description: "Cache warming status and times for every open session, and what warming and compaction saved",
    render: (view: any, props: any) =>
      view.Memo("sessions", `${changed.Version()}:${props.sessionId}`, () => {
        const now = System.Now();
        loadPerformance(now);
        const rows = panelRows(Sessions.Open() as { id: string; title: string; parentId?: string }[], stateOf, now, clockTime, (id) => resumes.get(id));
        return ui.col(
          { w: "full", h: "full", scrollY: true, pad: 8, gap: 2 },
          [...(rows.length ? rows.map((row) => panelRow(row, props.sessionId)) : [ui.text("No open sessions", { color: "text-weak" })]), ...performanceView()],
        );
      }),
  });
});
