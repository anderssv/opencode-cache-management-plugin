// The window half. `bun run build` bundles this and the core module into gui/init.js, because the host loads CommonJS
// and has no module resolution for ../core.
import { panelRows, type PanelRow } from "../../core/panel";
import type { Stats } from "../../core/stats";
import { gapShapes } from "../../core/chart";
import { formatTokens, isPattern, parseTokens, withRule, type InputLimits } from "../../core/limits";
import type { ResumeCost } from "../../core/resume";
import { ENOUGH, type Suggestion } from "../../core/suggestion";
import { pillOf, statusOf, type SessionWarming } from "../../core/warming";

declare const require: (id: string) => any;
declare const module: { exports: unknown };
declare const task: { spawn(fn: () => unknown): unknown; delay(seconds: number, fn: () => unknown): unknown };

const plugin = require("@opencode/plugin");
const ui = require("@opencode/ui");

const RPC_ID = "cache-management";

module.exports = plugin.defineWindow((ctx: any) => {
  const { Server, System, I18n, Sessions, Tabs, Dialog, Layout } = ctx.services;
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
  const line = (label: string, detail: string) =>
    ui.row({ gap: 8, align: "center", w: "full" }, [ui.text(label, { size: 12, color: "text-weak", grow: 1 }), ui.text(detail, { size: 12 })]);
  const suggestionView = (current: number, suggestion: Suggestion | undefined) => {
    if (!current || !suggestion) return [];
    const { percent, compactions, cameBack, justUnder } = suggestion;
    if (percent === undefined)
      return [ui.text(`A threshold suggestion comes after ${ENOUGH} compactions that are a few days old (${compactions} so far).`, { size: 12, color: "text-weak", wrap: true, pt: 8 })];
    const what = percent === current ? `keep ${current}%` : `${percent < current ? "lower" : "raise"} to ${percent}%`;
    return [
      ui.text(`Suggestion: ${what}`, { weight: "semibold", pt: 8 }),
      ui.text(
        `You came back to ${cameBack} of ${compactions} compacted sessions, and ${justUnder} idle ones were just under. It can't tell whether a summary lost something you needed.`,
        { size: 12, color: "text-weak", wrap: true },
      ),
    ];
  };
  const performanceView = () => {
    if (!performance)
      return performanceFailed ? [ui.text("Couldn't read the savings; see the OpenCode log.", { size: 12, color: "text-weak", wrap: true, pt: 12 })] : [];
    const { stats, percent } = performance;
    const saved = stats.days.reduce((sum, d) => sum + d.saved, 0);
    const spent = stats.days.reduce((sum, d) => sum + d.spent, 0);
    const net = saved - spent;
    const netColor = net > 0 ? "status-success" : "status-danger";
    return [
      ui.text(`Last ${stats.days.length} days`, { weight: "semibold", pt: 12 }),
      ui.text(
        "The gap between the lines is the saving: green where warming and compaction save more than they cost, red where they cost more. Dollars per day, estimated.",
        { size: 12, color: "text-weak", wrap: true },
      ),
      ui.row({ gap: 8, w: "full" }, [
        ui.text("Saved (strong line) · spent (faint line)", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(`top ${money(Math.max(0, ...stats.days.flatMap((d) => [d.saved, d.spent])))}`, { size: 11, color: "text-weak" }),
      ]),
      ui.canvas({ w: "full", h: 140, viewBox: [300, 140], shapes: gapShapes(stats.days, 300, 140) }),
      ui.row({ w: "full" }, [
        ui.text(stats.days[0]?.day ?? "", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(stats.days.at(-1)?.day ?? "", { size: 11, color: "text-weak" }),
      ]),
      ui.row({ gap: 8, align: "center", w: "full" }, [
        ui.text(net > 0 ? "Net saving" : "Not saving", { color: netColor, weight: "semibold", grow: 1 }),
        ui.text(money(net), { color: netColor, weight: "semibold" }),
      ]),
      line("Saved / spent", `${money(saved)} / ${money(spent)}`),
      line("Pauses that hit / rewrote the cache", `${stats.hits} / ${stats.rewrites}`),
      line("Warming cost", money(stats.warmingCost)),
      line("Compactions / came back", `${stats.compactions} / ${stats.cameBack}`),
      line("Compaction saved / cost", `${money(stats.compactionSaved)} / ${money(stats.compactionCost)}`),
      line("Compacts idle sessions at", percent ? `${percent}%` : "off"),
      ...suggestionView(percent, performance.suggestion),
      ...(stats.unpriced.length ? [ui.text(`No price for ${stats.unpriced.join(", ")}`, { size: 12, color: "text-weak", wrap: true })] : []),
    ];
  };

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
    return pillOf(statusOf(session, now), now, time, resumes.get(sessionID));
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
      return view.Memo("menu", `${changed.Version()}:${pill.title}`, () =>
        ui.col({ w: "full", pad: 8, gap: 8 }, [
          ui.text(pill.title, { wrap: true, selectable: true }),
          ...pill.rows.map((row) =>
            ui.row({ gap: 8, align: "center" }, [ui.text(row.label, { color: "text-weak", grow: 1 }), ui.text(row.detail, { size: 12 })]),
          ),
          ui.button({ key: "open-panel", text: "Open side panel", size: "small", onPress: view.Handler(openPanel) }),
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
    title: "Cache management",
    icon: "waveform",
    description: "Cache warming status and times for every open session, and what warming and compaction saved",
    render: (view: any, props: any) =>
      view.Memo("sessions", `${changed.Version()}:${props.sessionId}`, () => {
        const now = System.Now();
        loadPerformance(now);
        const rows = panelRows(Sessions.Open() as { id: string; title: string; parentId?: string }[], stateOf, now, time, (id) => resumes.get(id));
        return ui.col(
          { w: "full", h: "full", scrollY: true, pad: 8, gap: 4 },
          [...(rows.length ? rows.map((row) => panelRow(row, props.sessionId)) : [ui.text("No open sessions", { color: "text-weak" })]), ...performanceView()],
        );
      }),
  });
});
