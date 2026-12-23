// core/warming.ts
var DEFAULT_INTERVAL_MS = 4 * 60000;
var DEFAULT_TTL_MS = 5 * 60000;
var DEFAULT_DURATION_MS = 30 * 60000;
function statusOf(session, now) {
  const { warming } = session;
  if (warming.kind !== "warm")
    return { phase: "off", why: warming.kind };
  const lastSent = Math.max(session.activityAt, session.warmedAt ?? 0);
  const spent = session.warms ? { warms: session.warms } : {};
  const stopsAt = session.missedAt ?? session.activityAt + warming.durationMs;
  const more = session.missedAt !== undefined ? 0 : Math.max(0, Math.ceil((stopsAt - lastSent) / warming.intervalMs) - 1);
  const cacheUntil = lastSent + more * warming.intervalMs + warming.ttlMs;
  const phase = now < stopsAt ? "warming" : now < cacheUntil ? "cooling" : "cold";
  return { phase, stopsAt, cacheUntil, ...spent };
}
var DAYS_AFTER_MS = 48 * 3600000;
var days = (ms) => Math.ceil(ms / 86400000);
var span = (ms, round = Math.ceil) => {
  if (ms > DAYS_AFTER_MS)
    return `${days(ms)}d`;
  const minutes = round(ms / 60000);
  if (ms < 60000)
    return "<1m";
  return minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}m` : `${minutes}m`;
};
var inWords = (ms) => ms < 60000 ? "in under a minute" : `in ${Math.ceil(ms / 60000)} min`;
var dollars = (value) => value < 0.01 ? "under $0.01" : `≈$${value.toFixed(2)}`;
function pillOf(status, now, time, resume) {
  if (status.phase === "off")
    return notWarmed(status.why);
  const prices = resume ? [{ label: "Resume now", detail: dollars(resume.warm) }, { label: "After it expires", detail: dollars(resume.cold) }] : [];
  const spent = status.warms ? ` ${status.warms} warming request${status.warms === 1 ? "" : "s"} so far.` : "";
  const spentRow = status.warms ? [{ label: "Warming requests", detail: String(status.warms) }] : [];
  const gone = `the cache is gone around ${time(status.cacheUntil)} (${inWords(status.cacheUntil - now)}).`;
  const expires = { label: "Cache expires", detail: `about ${time(status.cacheUntil)} · ${inWords(status.cacheUntil - now)}` };
  switch (status.phase) {
    case "warming":
      return {
        label: `Warm ${span(status.cacheUntil - now)}`,
        tone: "success",
        title: `Cache warming is on. Warming stops at ${time(status.stopsAt)} (${inWords(status.stopsAt - now)}); ${gone}${spent}`,
        rows: [{ label: "Warming stops", detail: `${time(status.stopsAt)} · ${inWords(status.stopsAt - now)}` }, expires, ...spentRow, ...prices]
      };
    case "cooling":
      return {
        label: `Cache ${span(status.cacheUntil - now)}`,
        tone: "warning",
        title: `Warming stopped at ${time(status.stopsAt)}; ${gone}${spent}`,
        rows: [{ label: "Warming stopped", detail: time(status.stopsAt) }, expires, ...spentRow, ...prices]
      };
    case "cold": {
      const since = now - status.cacheUntil;
      const ago = since < 60000 ? "under a minute ago" : since > DAYS_AFTER_MS ? `${days(since)} days ago` : `${Math.floor(since / 60000)} min ago`;
      return {
        label: resume ? `Cold · ${dollars(resume.cold)} to resume` : `Cold ${span(since, Math.floor)} ago`,
        title: `The cache expired around ${time(status.cacheUntil)} (${ago}). The next request writes it again; warming starts again with it.${spent}`,
        rows: [{ label: "Cache expired", detail: `about ${time(status.cacheUntil)} · ${ago}` }, ...spentRow, ...resume ? [{ label: "To resume", detail: dollars(resume.cold) }] : []]
      };
    }
  }
}
var WHY = {
  off: "warming is off for this model",
  outlives: "the cache outlives the warming window",
  invalid: "the warming setting is invalid (see the OpenCode log)"
};
function notWarmed(why) {
  if (why === "unknown")
    return {
      label: "Warming unknown",
      title: "Can't tell whether this session's cache is warmed: there is no warming setting on its model or provider.",
      rows: [{ label: "To see times", detail: "set settings.cache.warming on the provider" }]
    };
  return {
    label: "Not warmed",
    title: why === "off" ? "Cache warming is off for this session's model." : `This session's cache isn't warmed: ${WHY[why]}.`,
    rows: [{ label: "Why", detail: WHY[why] }]
  };
}

// core/panel.ts
var ORDER = { cooling: 0, warming: 1, cold: 2, off: 3, unknown: 4 };
function panelRows(sessions, stateOf, now, time, resumeOf = () => {
  return;
}) {
  return sessions.filter((session) => !session.parentId).map((session) => {
    const state = stateOf(session.id);
    const status = state ? statusOf(state, now) : undefined;
    const pill = status ? pillOf(status, now, time, resumeOf(session.id)) : undefined;
    const row = {
      id: session.id,
      title: session.title || session.id,
      label: pill?.label ?? "No request yet",
      ...pill?.tone ? { tone: pill.tone } : {},
      details: pill?.rows ?? []
    };
    return { row, rank: ORDER[status?.phase ?? "unknown"], until: status && "cacheUntil" in status ? status.cacheUntil : 0 };
  }).sort((a, b) => a.rank - b.rank || (a.rank === 2 ? b.until - a.until : a.until - b.until)).map(({ row }) => row);
}

// core/chart.ts
function gapShapes(days, width, height) {
  const max = Math.max(...days.flatMap((d) => [d.saved, d.spent]), 0) || 1;
  const x = (i) => days.length > 1 ? i * width / (days.length - 1) : 0;
  const y = (value) => height - value / max * height;
  const saved = days.map((d, i) => [x(i), y(d.saved)]);
  const spent = days.map((d, i) => [x(i), y(d.spent)]);
  const fill = (ahead, points) => ({ kind: "polygon", fill: ahead > 0 ? "status-success" : "status-danger", points });
  const gaps = [];
  for (let i = 0;i + 1 < days.length; i++) {
    const before = days[i].saved - days[i].spent;
    const after = days[i + 1].saved - days[i + 1].spent;
    if (before === 0 && after === 0)
      continue;
    if (before * after < 0) {
      const t = before / (before - after);
      const cross = [x(i) + t * (x(i + 1) - x(i)), saved[i][1] + t * (saved[i + 1][1] - saved[i][1])];
      gaps.push(fill(before, [saved[i], cross, spent[i]]), fill(after, [cross, saved[i + 1], spent[i + 1]]));
    } else
      gaps.push(fill(before || after, [saved[i], saved[i + 1], spent[i + 1], spent[i]]));
  }
  return [...gaps, { kind: "polyline", color: "text-base", width: 1.5, points: saved }, { kind: "polyline", color: "text-weak", width: 1.5, points: spent }];
}

// core/limits.ts
var UNITS = { "": 1, k: 1000, m: 1e6 };
var isPattern = (text) => /^[^\s/]+\/\S+$/.test(text);
function parseTokens(text) {
  const match = text.trim().match(/^(\d+)\s*([km]?)$/i);
  return match && Number(match[1]) * UNITS[match[2].toLowerCase()] || undefined;
}
var formatTokens = (tokens) => tokens % 1000 ? String(tokens) : `${tokens / 1000}k`;
function withRule(limits, replacing, rule) {
  const entries = Object.entries(limits);
  const at = entries.findIndex(([pattern]) => pattern === replacing);
  entries.splice(at < 0 ? entries.length : at, at < 0 ? 0 : 1, ...rule ? [rule] : []);
  return Object.fromEntries(entries);
}

// core/suggestion.ts
var ENOUGH = 20;
var SETTLED_MS = 3 * 86400000;

// src/gui/init.ts
var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");
var RPC_ID = "cache-management";
module.exports = plugin.defineWindow((ctx) => {
  const { Server, System, I18n, Sessions, Tabs, Dialog, Layout } = ctx.services;
  const openPanel = () => Layout.OpenPanel("sessions");
  const changed = ctx.CreateSignal();
  const sessions = new Map;
  const resumes = new Map;
  const load = (sessionID) => task.spawn(async () => {
    const res = await Server.RpcAsync(RPC_ID, "session", { sessionID });
    if (!res.ok)
      return;
    sessions.set(sessionID, res.json?.output?.session ?? null);
    resumes.set(sessionID, res.json?.output?.resume);
    changed.Fire();
  });
  Server.OnEvent(`rpc.${RPC_ID}.changed`).Connect((event) => {
    const data = event.data ?? {};
    if (!data.sessionID)
      return;
    sessions.set(data.sessionID, data.session ?? null);
    changed.Fire();
    load(data.sessionID);
  });
  let ticks = 0;
  const loop = () => task.delay(15, () => {
    ticks += 1;
    if (ticks % 4 === 0)
      for (const sessionID of sessions.keys())
        load(sessionID);
    changed.Fire();
    loop();
  });
  loop();
  let performance;
  let performanceAt = 0;
  let performanceFailed = false;
  const loadPerformance = (now) => {
    if (now - performanceAt < 60000)
      return;
    performanceAt = now;
    task.spawn(async () => {
      const res = await Server.RpcAsync(RPC_ID, "stats", {});
      performanceFailed = !res.ok;
      if (res.ok)
        performance = res.json?.output;
      changed.Fire();
    });
  };
  let settings;
  let settingsAt = 0;
  let dragged;
  const callSettings = (change) => task.spawn(async () => {
    const res = await Server.RpcAsync(RPC_ID, "settings", change);
    if (!res.ok)
      return;
    settings = res.json?.output;
    dragged = undefined;
    performanceAt = 0;
    changed.Fire();
  });
  const loadSettings = () => {
    if (System.Now() - settingsAt < 60000)
      return;
    settingsAt = System.Now();
    callSettings({});
  };
  const settingRow = (view, key, control) => {
    changed.Version();
    loadSettings();
    return view.Memo(key, `${changed.Version()}`, () => settings ? control(settings) : ui.text("Loading…", { size: 12, color: "text-weak" }));
  };
  ctx.AddSetting({
    id: "idle-compaction",
    title: "Compact idle sessions",
    description: "When cache warming stops, compact a large session while its cache is still warm",
    keywords: "cache warming compaction",
    render: (view) => settingRow(view, "enabled", (current) => ui.switch({ checked: current.enabled, onChange: view.Handler((event) => callSettings({ enabled: event.checked })) }))
  });
  ctx.AddSetting({
    id: "idle-compaction-percent",
    title: "Compact when the context is over",
    description: "A share of the size where OpenCode compacts by itself",
    keywords: "cache warming compaction threshold percent",
    render: (view) => settingRow(view, "percent", (current) => {
      const percent = dragged ?? current.percent;
      return ui.col({ gap: 4, w: 220 }, [
        ui.slider({
          key: "percent",
          value: percent,
          min: 10,
          max: 100,
          step: 5,
          disabled: !current.enabled,
          onChange: view.Handler((event) => {
            dragged = event.numberValue;
            changed.Fire();
            if (event.committed)
              callSettings({ percent: event.numberValue });
          })
        }),
        ui.text(`${percent}% · ${Math.round(255 * percent / 100)}k on a 300k model`, { size: 12, color: "text-weak" })
      ]);
    })
  });
  const ask = async (title, body, initial, read) => {
    let text = initial;
    let retry = false;
    for (;; ) {
      const answer = await Dialog.PromptAsync({ title, body: retry ? `Can't read "${text}". ${body}` : body, initial: text });
      if (answer == null)
        return;
      const value = read(answer.trim());
      if (value !== undefined)
        return value;
      text = answer;
      retry = true;
    }
  };
  const askPattern = (initial) => ask("Models to limit", "provider/model, where * matches anything, such as */claude-opus-*", initial, (text) => isPattern(text) ? text : undefined);
  const askTokens = (initial) => ask("Input limit", "Tokens, such as 300000 or 300k", initial, parseTokens);
  const saveRule = (replacing, rule) => {
    if (settings)
      callSettings({ inputLimits: withRule(settings.inputLimits, replacing, rule) });
  };
  const addRule = () => task.spawn(async () => {
    const pattern = await askPattern("*/claude-opus-*");
    if (pattern === undefined)
      return;
    const tokens = await askTokens("300k");
    if (tokens !== undefined)
      saveRule(undefined, [pattern, tokens]);
  });
  const editPattern = (pattern, tokens) => task.spawn(async () => {
    const next = await askPattern(pattern);
    if (next !== undefined)
      saveRule(pattern, [next, tokens]);
  });
  const editTokens = (pattern, tokens) => task.spawn(async () => {
    const next = await askTokens(formatTokens(tokens));
    if (next !== undefined)
      saveRule(pattern, [pattern, next]);
  });
  ctx.AddSetting({
    id: "input-limits",
    title: "Input limits",
    description: "Compact models sooner: the most input tokens for models matching a pattern",
    keywords: "context input limit tokens model cap",
    render: (view) => settingRow(view, "limits", (current) => ui.col({ gap: 6, w: 320 }, [
      ...Object.entries(current.inputLimits).map(([pattern, tokens]) => ui.row({ key: `rule-${pattern}`, gap: 6, align: "center", w: "full" }, [
        ui.button({ key: "pattern", text: pattern, size: "small", grow: 1, onPress: view.Handler(() => editPattern(pattern, tokens)) }),
        ui.button({ key: "tokens", text: formatTokens(tokens), size: "small", onPress: view.Handler(() => editTokens(pattern, tokens)) }),
        ui.iconButton({ key: "remove", icon: "close-small", label: "Remove", help: "Remove", size: "small", onPress: view.Handler(() => saveRule(pattern, undefined)) })
      ])),
      ui.button({ key: "add", text: "Add limit", icon: "plus-small", size: "small", onPress: view.Handler(addRule) })
    ]))
  });
  const money = (value) => `$${value.toFixed(2)}`;
  const line = (label, detail) => ui.row({ gap: 8, align: "center", w: "full" }, [ui.text(label, { size: 12, color: "text-weak", grow: 1 }), ui.text(detail, { size: 12 })]);
  const suggestionView = (current, suggestion) => {
    if (!current || !suggestion)
      return [];
    const { percent, compactions, cameBack, justUnder } = suggestion;
    if (percent === undefined)
      return [ui.text(`A threshold suggestion comes after ${ENOUGH} compactions that are a few days old (${compactions} so far).`, { size: 12, color: "text-weak", wrap: true, pt: 8 })];
    const what = percent === current ? `keep ${current}%` : `${percent < current ? "lower" : "raise"} to ${percent}%`;
    return [
      ui.text(`Suggestion: ${what}`, { weight: "semibold", pt: 8 }),
      ui.text(`You came back to ${cameBack} of ${compactions} compacted sessions, and ${justUnder} idle ones were just under. It can't tell whether a summary lost something you needed.`, { size: 12, color: "text-weak", wrap: true })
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
      ui.text("The gap between the lines is the saving: green where warming and compaction save more than they cost, red where they cost more. Dollars per day, estimated.", { size: 12, color: "text-weak", wrap: true }),
      ui.row({ gap: 8, w: "full" }, [
        ui.text("Saved (strong line) · spent (faint line)", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(`top ${money(Math.max(0, ...stats.days.flatMap((d) => [d.saved, d.spent])))}`, { size: 11, color: "text-weak" })
      ]),
      ui.canvas({ w: "full", h: 140, viewBox: [300, 140], shapes: gapShapes(stats.days, 300, 140) }),
      ui.row({ w: "full" }, [
        ui.text(stats.days[0]?.day ?? "", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(stats.days.at(-1)?.day ?? "", { size: 11, color: "text-weak" })
      ]),
      ui.row({ gap: 8, align: "center", w: "full" }, [
        ui.text(net > 0 ? "Net saving" : "Not saving", { color: netColor, weight: "semibold", grow: 1 }),
        ui.text(money(net), { color: netColor, weight: "semibold" })
      ]),
      line("Saved / spent", `${money(saved)} / ${money(spent)}`),
      line("Pauses that hit / rewrote the cache", `${stats.hits} / ${stats.rewrites}`),
      line("Warming cost", money(stats.warmingCost)),
      line("Compactions / came back", `${stats.compactions} / ${stats.cameBack}`),
      line("Compaction saved / cost", `${money(stats.compactionSaved)} / ${money(stats.compactionCost)}`),
      line("Compacts idle sessions at", percent ? `${percent}%` : "off"),
      ...suggestionView(percent, performance.suggestion),
      ...stats.unpriced.length ? [ui.text(`No price for ${stats.unpriced.join(", ")}`, { size: 12, color: "text-weak", wrap: true })] : []
    ];
  };
  const stateOf = (sessionID) => {
    if (!sessions.has(sessionID)) {
      sessions.set(sessionID, null);
      load(sessionID);
    }
    return sessions.get(sessionID) ?? undefined;
  };
  const time = (at) => I18n.Date(at, "time");
  const pillFor = (props) => {
    const sessionID = props.sessionId ?? props.session?.id;
    if (!sessionID)
      return;
    const session = stateOf(sessionID);
    if (!session)
      return;
    const now = System.Now();
    return pillOf(statusOf(session, now), now, time, resumes.get(sessionID));
  };
  ctx.AddComposerPill({
    id: "warming",
    show: (props) => {
      changed.Version();
      const pill = pillFor(props);
      if (!pill)
        return;
      return {
        icon: "waveform",
        label: pill.label,
        title: pill.title,
        ...pill.tone ? { tone: pill.tone } : {},
        rows: [...pill.rows.map((row, index) => ({ id: `row-${index}`, ...row })), { id: "open-panel", label: "Open side panel", run: openPanel }]
      };
    },
    renderMenu: (view, props) => {
      changed.Version();
      const pill = pillFor(props);
      if (!pill)
        return null;
      return view.Memo("menu", `${changed.Version()}:${pill.title}`, () => ui.col({ w: "full", pad: 8, gap: 8 }, [
        ui.text(pill.title, { wrap: true, selectable: true }),
        ...pill.rows.map((row) => ui.row({ gap: 8, align: "center" }, [ui.text(row.label, { color: "text-weak", grow: 1 }), ui.text(row.detail, { size: 12 })])),
        ui.button({ key: "open-panel", text: "Open side panel", size: "small", onPress: view.Handler(openPanel) })
      ]));
    }
  });
  Tabs.Changed.Connect(() => changed.Fire());
  Sessions.Changed.Connect(() => changed.Fire());
  const panelRow = (row, routed) => ui.frame({
    key: `session-${row.id}`,
    direction: "col",
    gap: 2,
    pad: 6,
    radius: 6,
    w: "full",
    minW: 0,
    cursor: "pointer",
    hover: "surface-hover",
    ...row.id === routed ? { fill: "surface-selected" } : {},
    onPress: () => Tabs.Open({ sessionId: row.id, server: Sessions.Get(row.id)?.serverId ?? "local", focus: true })
  }, [
    ui.row({ gap: 8, align: "center", w: "full", minW: 0 }, [
      ui.icon("waveform", { size: 14, ...row.tone ? { tone: row.tone } : { color: "icon-weak" } }),
      ui.text(row.title, { grow: 1, truncate: true, minW: 0 }),
      ui.text(row.label, { size: 12, color: "text-weak" })
    ]),
    ...row.details.map((line) => ui.text(`${line.label} · ${line.detail}`, { size: 12, color: "text-weak", wrap: true, pl: 22 }))
  ]);
  ctx.AddPanel({
    id: "sessions",
    title: "Cache management",
    icon: "waveform",
    description: "Cache warming status and times for every open session, and what warming and compaction saved",
    render: (view, props) => view.Memo("sessions", `${changed.Version()}:${props.sessionId}`, () => {
      const now = System.Now();
      loadPerformance(now);
      const rows = panelRows(Sessions.Open(), stateOf, now, time, (id) => resumes.get(id));
      return ui.col({ w: "full", h: "full", scrollY: true, pad: 8, gap: 4 }, [...rows.length ? rows.map((row) => panelRow(row, props.sessionId)) : [ui.text("No open sessions", { color: "text-weak" })], ...performanceView()]);
    })
  });
});
