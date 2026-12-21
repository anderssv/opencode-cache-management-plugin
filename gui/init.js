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
function pillOf(status, now, time) {
  if (status.phase === "off")
    return notWarmed(status.why);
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
        rows: [{ label: "Warming stops", detail: `${time(status.stopsAt)} · ${inWords(status.stopsAt - now)}` }, expires, ...spentRow]
      };
    case "cooling":
      return {
        label: `Cache ${span(status.cacheUntil - now)}`,
        tone: "warning",
        title: `Warming stopped at ${time(status.stopsAt)}; ${gone}${spent}`,
        rows: [{ label: "Warming stopped", detail: time(status.stopsAt) }, expires, ...spentRow]
      };
    case "cold": {
      const since = now - status.cacheUntil;
      const ago = since < 60000 ? "under a minute ago" : since > DAYS_AFTER_MS ? `${days(since)} days ago` : `${Math.floor(since / 60000)} min ago`;
      return {
        label: `Cold ${span(since, Math.floor)} ago`,
        title: `The cache expired around ${time(status.cacheUntil)} (${ago}). The next request writes it again; warming starts again with it.${spent}`,
        rows: [{ label: "Cache expired", detail: `about ${time(status.cacheUntil)} · ${ago}` }, ...spentRow]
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
  return {
    label: "Not warmed",
    title: why === "off" ? "Cache warming is off for this session's model." : `This session's cache isn't warmed: ${WHY[why]}.`,
    rows: [{ label: "Why", detail: WHY[why] }]
  };
}

// core/panel.ts
var ORDER = { cooling: 0, warming: 1, cold: 2, off: 3, unknown: 4 };
function panelRows(sessions, stateOf, now, time) {
  return sessions.filter((session) => !session.parentId).map((session) => {
    const state = stateOf(session.id);
    const status = state ? statusOf(state, now) : undefined;
    const pill = status ? pillOf(status, now, time) : undefined;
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

// src/gui/init.ts
var plugin = require("@opencode/plugin");
var ui = require("@opencode/ui");
var RPC_ID = "cache-warming";
module.exports = plugin.defineWindow((ctx) => {
  const { Server, System, I18n, Sessions, Tabs } = ctx.services;
  const changed = ctx.CreateSignal();
  const sessions = new Map;
  const load = (sessionID) => task.spawn(async () => {
    const res = await Server.RpcAsync(RPC_ID, "session", { sessionID });
    if (!res.ok)
      return;
    sessions.set(sessionID, res.json?.output?.session ?? null);
    changed.Fire();
  });
  Server.OnEvent(`rpc.${RPC_ID}.changed`).Connect((event) => {
    const data = event.data ?? {};
    if (!data.sessionID)
      return;
    sessions.set(data.sessionID, data.session ?? null);
    changed.Fire();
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
    return pillOf(statusOf(session, now), now, time);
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
        rows: pill.rows.map((row, index) => ({ id: `row-${index}`, ...row }))
      };
    },
    renderMenu: (view, props) => {
      changed.Version();
      const pill = pillFor(props);
      if (!pill)
        return null;
      return view.Memo("menu", `${changed.Version()}:${pill.title}`, () => ui.col({ w: "full", pad: 8, gap: 8 }, [
        ui.text(pill.title, { wrap: true, selectable: true }),
        ...pill.rows.map((row) => ui.row({ gap: 8, align: "center" }, [ui.text(row.label, { color: "text-weak", grow: 1 }), ui.text(row.detail, { size: 12 })]))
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
    title: "Cache warming",
    icon: "waveform",
    description: "Cache warming status and times for every open session",
    render: (view, props) => view.Memo("sessions", `${changed.Version()}:${props.sessionId}`, () => {
      const now = System.Now();
      const rows = panelRows(Sessions.Open(), stateOf, now, time);
      return ui.col({ w: "full", pad: 8, gap: 4 }, rows.length ? rows.map((row) => panelRow(row, props.sessionId)) : [ui.text("No open sessions", { color: "text-weak" })]);
    })
  });
});
