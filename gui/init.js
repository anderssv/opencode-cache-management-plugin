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
var dollars = (value) => value < 0.01 ? "<$0.01" : `$${value.toFixed(2)}`;
var clockTime = (epochMs) => {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};
function pillOf(status, now, time, resume) {
  if (status.phase === "off")
    return notWarmed(status.why);
  const requests = status.warms ? [{ label: "Warming requests", detail: String(status.warms) }] : [];
  const prices = resume ? [{ label: "Resume now", detail: dollars(resume.warm) }, { label: "Resume later", detail: dollars(resume.cold) }] : [];
  const until = (at) => `${time(at)} · ${inWords(at - now)}`;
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
      const ago = since < 60000 ? "under a minute ago" : since > DAYS_AFTER_MS ? `${days(since)} days ago` : `${Math.floor(since / 60000)} min ago`;
      return {
        label: resume ? `Cold · ${dollars(resume.cold)}` : `Cold ${span(since, Math.floor)} ago`,
        status: resume ? "Cold" : `Cold ${span(since, Math.floor)} ago`,
        ...amount,
        title: "Cache is cold",
        rows: [{ label: "Expired", detail: `${time(status.cacheUntil)} · ${ago}` }, ...requests, ...resume ? [{ label: "Resume", detail: dollars(resume.cold) }] : []]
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
      status: "Warming unknown",
      title: "Warming unknown",
      rows: [{ label: "To see times", detail: "set settings.cache.warming on the provider" }]
    };
  return {
    label: "Not warmed",
    status: "Not warmed",
    title: "Cache is not warmed",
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
      label: pill?.status ?? "No request yet",
      ...pill?.amount ? { amount: pill.amount } : {},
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
  const { Server, System, Sessions, Tabs, Dialog, Layout } = ctx.services;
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
  const line = (label, detail) => ui.row({ gap: 8, align: "start", w: "full", minW: 0 }, [
    ui.text(label, { size: 12, color: "text-weak", w: 120 }),
    ui.text(detail, { size: 12, wrap: true, grow: 1, minW: 0 })
  ]);
  const note = (text, extra = {}) => ui.text(text, { size: 12, color: "text-weak", wrap: true, ...extra });
  const suggestionView = (current, suggestion) => {
    if (!current || !suggestion)
      return [];
    const { percent, compactions, cameBack, justUnder } = suggestion;
    if (percent === undefined)
      return [note(`Threshold suggestion after ${ENOUGH} compactions (${compactions} so far).`, { pt: 8 })];
    const what = percent === current ? `keep ${current}%` : `${percent < current ? "lower" : "raise"} to ${percent}%`;
    return [
      ui.text(`Suggestion: ${what}`, { weight: "semibold", pt: 8 }),
      note(`Came back to ${cameBack} of ${compactions} compacted sessions; ${justUnder} idle ones were just under. It can't tell if a summary lost something.`)
    ];
  };
  const performanceView = () => {
    if (!performance)
      return performanceFailed ? [note("Couldn't read the savings; see the OpenCode log.", { pt: 12 })] : [];
    const { stats, percent } = performance;
    const net = stats.days.reduce((sum, d) => sum + d.saved - d.spent, 0);
    const headline = net > 0 ? `Saved ${money(net)}` : net < 0 ? `Cost ${money(-net)} more than it saved` : "No saving yet";
    return [
      ui.text(headline, { size: 20, weight: "semibold", pt: 16, ...net ? { color: net > 0 ? "status-success" : "status-danger" } : {} }),
      note(`Last ${stats.days.length} days, estimated`),
      ui.row({ gap: 8, w: "full", pt: 8 }, [
        ui.text("saved (strong) · spent (faint)", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(`top ${money(Math.max(0, ...stats.days.flatMap((d) => [d.saved, d.spent])))}`, { size: 11, color: "text-weak" })
      ]),
      ui.canvas({ w: "full", h: 140, viewBox: [300, 140], shapes: gapShapes(stats.days, 300, 140) }),
      ui.row({ w: "full", pb: 8 }, [
        ui.text(stats.days[0]?.day ?? "", { size: 11, color: "text-weak", grow: 1 }),
        ui.text(stats.days.at(-1)?.day ?? "", { size: 11, color: "text-weak" })
      ]),
      line("Warming cost", money(stats.warmingCost)),
      line("Cache hits", `${stats.hits} of ${stats.hits + stats.rewrites} pauses`),
      line("Compactions", `${stats.compactions}, came back to ${stats.cameBack}`),
      ...suggestionView(percent, performance.suggestion),
      ...stats.unpriced.length ? [note(`No price for ${stats.unpriced.join(", ")}`)] : []
    ];
  };
  const stateOf = (sessionID) => {
    if (!sessions.has(sessionID)) {
      sessions.set(sessionID, null);
      load(sessionID);
    }
    return sessions.get(sessionID) ?? undefined;
  };
  const pillFor = (props) => {
    const sessionID = props.sessionId ?? props.session?.id;
    if (!sessionID)
      return;
    const session = stateOf(sessionID);
    if (!session)
      return;
    const now = System.Now();
    return pillOf(statusOf(session, now), now, clockTime, resumes.get(sessionID));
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
      return view.Memo("menu", `${changed.Version()}:${pill.label}`, () => ui.col({ w: "full", pad: 8, gap: 4 }, [
        ui.text(pill.title, { weight: "semibold", pb: 4 }),
        ...pill.rows.map((row) => line(row.label, row.detail)),
        ui.button({ key: "open-panel", text: "Open side panel", size: "small", mt: 8, onPress: view.Handler(openPanel) })
      ]));
    }
  });
  Tabs.Changed.Connect(() => changed.Fire());
  Sessions.Changed.Connect(() => changed.Fire());
  const expanded = new Map;
  const panelRow = (row, routed) => {
    const open = expanded.get(row.id) ?? row.id === routed;
    return ui.row({ key: `session-${row.id}`, gap: 2, align: "start", w: "full", minW: 0, radius: 6, ...row.id === routed ? { fill: "surface-selected" } : {} }, [
      ui.iconButton({
        key: "expand",
        icon: open ? "chevron-down" : "chevron-right",
        label: open ? "Hide details" : "Show details",
        size: "small",
        opacity: row.details.length ? 1 : 0,
        onPress: () => {
          expanded.set(row.id, !open);
          changed.Fire();
        }
      }),
      ui.frame({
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
        onPress: () => Tabs.Open({ sessionId: row.id, server: Sessions.Get(row.id)?.serverId ?? "local", focus: true })
      }, [
        ui.row({ gap: 8, align: "center", w: "full", minW: 0 }, [
          ui.icon("waveform", { size: 14, ...row.tone ? { tone: row.tone } : { color: "icon-weak" } }),
          ui.text(row.title, { grow: 1, truncate: true, minW: 0 }),
          ui.text(row.label, { size: 12, color: "text-weak", w: 110 }),
          ui.text(row.amount ?? "", { size: 12, w: 48 })
        ]),
        ...open ? [ui.col({ gap: 2, pl: 22, pt: 2, w: "full" }, row.details.map((detail) => line(detail.label, detail.detail)))] : []
      ])
    ]);
  };
  ctx.AddPanel({
    id: "sessions",
    title: "Cache management",
    icon: "waveform",
    description: "Cache warming status and times for every open session, and what warming and compaction saved",
    render: (view, props) => view.Memo("sessions", `${changed.Version()}:${props.sessionId}`, () => {
      const now = System.Now();
      loadPerformance(now);
      const rows = panelRows(Sessions.Open(), stateOf, now, clockTime, (id) => resumes.get(id));
      return ui.col({ w: "full", h: "full", scrollY: true, pad: 8, gap: 2 }, [...rows.length ? rows.map((row) => panelRow(row, props.sessionId)) : [ui.text("No open sessions", { color: "text-weak" })], ...performanceView()]);
    })
  });
});
