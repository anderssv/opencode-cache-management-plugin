import { Plugin } from "@opencode/plugin";
import { activityFromSession, DEFAULT_PROMPT, missedCache, resolveWarming, type SessionWarming, type Warming } from "./core/warming";
import { CacheWarming } from "./rpc";
import { usageLine, usageOf } from "./core/usage-log";
import { compactAt, contextTokens, decide, isBusy } from "./core/compaction";
import { resumeCost } from "./core/resume";
import { suggestionOf } from "./core/suggestion";
import { settingsOf, type Settings } from "./core/settings";
import { capped, type InputLimits } from "./core/limits";
import { priceOf, statsOf, type Price, type ResumeLine } from "./core/stats";
import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

interface Options {
  /** Compact a large idle session when warming stops. `percent` is of the auto-compaction point; false turns it off. */
  readonly idleCompaction?: false | { readonly percent?: number };
  /** Cap models' input limits by "provider/model" pattern, such as `{ "*\/opus-*": 300000 }`. */
  readonly inputLimits?: InputLimits;
}

type Model = { readonly providerID: string; readonly id: string };
type Tracked = SessionWarming & { readonly pendingWarm?: true; readonly model?: Model; readonly compacted?: true };
type Pause = { readonly gapMs: number; readonly warmed: boolean };

const MODEL_CACHE_MS = 60_000;
/** One line per warming request, kept for analysing warming's cost and misses over time. */
const LOG_DIR = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode-cache-management");
const LOG_FILE = join(LOG_DIR, "warming.jsonl");
/** One line per idle session looked at, compacted or not, for tuning the threshold. */
const COMPACTION_LOG_FILE = join(LOG_DIR, "compaction.jsonl");
/** One line per return to a session after its cache could have expired, for what warming and compaction saved. */
const RESUME_LOG_FILE = join(LOG_DIR, "resume.jsonl");
/** What was set in the app's settings; the config's options stay the default. */
const SETTINGS_FILE = join(LOG_DIR, "settings.json");
const DEFAULT_TTL_MS = 5 * 60_000;
const STATS_DAYS = 14;
/** Past the end of the warming window, when the last warming request has been sent. */
const IDLE_DELAY_MS = 5_000;

// Raised when what's kept changes, so a reload doesn't keep sessions read the old way.
const STATE_VERSION = 6;

// OpenCode loads the plugin once per location; the hooks fire in one copy and the pill may ask another, so the
// sessions are kept once per process.
type Timer = ReturnType<typeof setTimeout>;
type Shared = { version: number; sessions: Map<string, Tracked>; topLevel: Map<string, boolean>; timers: Map<string, Timer>; pauses: Map<string, Pause>; reloads: Set<() => Promise<void>> };
const holder = globalThis as { __cacheManagement?: Shared };
if (holder.__cacheManagement?.version !== STATE_VERSION) holder.__cacheManagement = { version: STATE_VERSION, sessions: new Map(), topLevel: new Map(), timers: new Map(), pauses: new Map(), reloads: new Set() };
const shared = holder.__cacheManagement;

// Follows each top-level session's requests the way OpenCode's warming does, without changing them, and tells the
// desktop pill and panel. Kept in memory: OpenCode's own warming schedule doesn't survive a restart either.
export default Plugin.define({
  id: "cache-management",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options;
    const { sessions, topLevel, timers, pauses, reloads } = shared;
    // Read from the file each time, so a change applies to compactions already waiting and in every location.
    const saved = async (): Promise<Partial<Settings>> => readFile(SETTINGS_FILE, "utf8").then((text) => JSON.parse(text) as Partial<Settings>).catch(() => ({}));
    const settings = async () => settingsOf(options.idleCompaction, await saved(), options.inputLimits);
    const ownTimers = new Set<Timer>();

    type ModelInfo = { providerID: string; id: string; settings?: { cache?: unknown }; limit?: { context?: number; input?: number }; cost?: Parameters<typeof priceOf>[0] };
    let models: { at: number; list: Promise<readonly ModelInfo[]> } | undefined;
    const allModels = async (): Promise<readonly ModelInfo[]> => {
      if (!models || Date.now() - models.at > MODEL_CACHE_MS) models = { at: Date.now(), list: ctx.model.list().then((out) => out.data as never) };
      const list = await models.list;
      // A list read before the providers have loaded is empty: read it again next time.
      if (list.length === 0) models = undefined;
      return list;
    };
    // The model list's transform can't wait, so it reads the settings synchronously.
    const limitsNow = () => {
      let file: Partial<Settings> = {};
      try {
        file = JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) as Partial<Settings>;
      } catch {}
      return settingsOf(options.idleCompaction, file, options.inputLimits).inputLimits;
    };
    await ctx.model.transform((editor) => {
      const limits = limitsNow();
      for (const model of editor.list()) {
        const cap = capped(model, limits);
        if (cap === undefined) continue;
        editor.update(model.providerID, model.id, (draft) => {
          draft.limit.input = cap;
        });
      }
    });
    // Each location has its own model list: a change in the app reloads them all.
    const reload = async () => {
      models = undefined;
      await ctx.model.reload();
    };
    reloads.add(reload);
    const infoOf = async (model: Model) => (await allModels()).find((m) => m.providerID === model.providerID && m.id === model.id);
    const append = async (file: string, line: string) => {
      await mkdir(LOG_DIR, { recursive: true });
      await appendFile(file, line);
    };
    const readLog = async <T>(file: string): Promise<T[]> => {
      const text = await readFile(file, "utf8").catch(() => "");
      return text.split("\n").flatMap((line) => {
        try {
          return line ? [JSON.parse(line) as T] : [];
        } catch {
          return [];
        }
      });
    };
    const resumeOf = async (sessionID: string, known: Model | undefined) => {
      const model = known ?? ((await ctx.session.get({ sessionID })) as { model?: Model }).model;
      if (!model) return undefined;
      const messages = await ctx.session.context({ sessionID });
      return resumeCost(contextTokens(messages as Parameters<typeof contextTokens>[0]), priceOf((await infoOf(model))?.cost ?? []));
    };
    const stats = async () => {
      const prices = new Map<string, Price | undefined>((await allModels()).map((m) => [`${m.providerID}/${m.id}`, priceOf(m.cost ?? [])]));
      return statsOf(
        { warming: await readLog(LOG_FILE), resumes: await readLog(RESUME_LOG_FILE), compactions: await readLog(COMPACTION_LOG_FILE) },
        (provider, model) => prices.get(`${provider}/${model}`),
        Date.now(),
        STATS_DAYS,
      );
    };
    const warmingOf = async (model: { providerID: string; id: string }): Promise<Warming> => {
      const info = await infoOf(model);
      return resolveWarming(info?.settings?.cache as Parameters<typeof resolveWarming>[0]);
    };
    const isTopLevel = async (sessionID: string) => {
      if (!topLevel.has(sessionID)) topLevel.set(sessionID, !(await ctx.session.get({ sessionID }).then((s) => (s as { parentID?: string }).parentID, () => undefined)));
      return topLevel.get(sessionID)!;
    };

    const registration = await ctx.rpc.register(CacheWarming, {
      session: async (input) => {
        const { sessionID } = input as { sessionID: string };
        const tracked = sessions.get(sessionID) ?? (await fromSession(sessionID));
        if (!tracked) return {};
        const resume = await resumeOf(sessionID, tracked.model).catch(() => undefined);
        return { session: plain(tracked), ...(resume ? { resume } : {}) };
      },
      stats: async () => {
        const { enabled, percent } = await settings();
        const suggestion = suggestionOf(await readLog(COMPACTION_LOG_FILE), await readLog(RESUME_LOG_FILE), percent, Date.now());
        return { stats: await stats(), percent: enabled ? percent : 0, suggestion };
      },
      settings: async (input) => {
        const change = input as Partial<Settings>;
        if (Object.keys(change).length === 0) return settings();
        // Only what was set in the app is saved, so the config still decides the rest.
        await mkdir(LOG_DIR, { recursive: true });
        await writeFile(SETTINGS_FILE, JSON.stringify({ ...(await saved()), ...change }) + "\n");
        if (change.inputLimits) await Promise.all([...reloads].map((each) => each().catch(() => undefined)));
        return settings();
      },
    });
    // A session whose requests came before the plugin loaded: its model and last request from the session itself.
    const fromSession = async (sessionID: string): Promise<Tracked | undefined> => {
      const session = (await ctx.session.get({ sessionID }).catch(() => undefined)) as
        | { parentID?: string | null; model?: { providerID: string; id: string }; time?: { busy?: number; idle?: number } }
        | undefined;
      if (!session?.model || session.parentID) return undefined;
      const activityAt = activityFromSession(session.time ?? {}, Date.now());
      if (activityAt === undefined) return undefined;
      // Not kept: read again each time, until the session's next request is seen.
      return { warming: await warmingOf(session.model), activityAt };
    };
    const set = (sessionID: string, next: Tracked) => {
      sessions.set(sessionID, next);
      void registration.events.emit("changed", { sessionID, session: plain(next) }).catch(() => undefined);
    };

    const compactIdle = async (sessionID: string, model: { providerID: string; id: string }) => {
      const { enabled, percent } = await settings();
      if (!enabled) return;
      const tracked = sessions.get(sessionID);
      const threshold = compactAt((await infoOf(model))?.limit ?? {}, percent);
      if (!tracked || threshold === undefined) return;
      const session = (await ctx.session.get({ sessionID })) as { time?: { busy?: number; idle?: number } };
      const messages = await ctx.session.context({ sessionID });
      const tokens = contextTokens(messages as Parameters<typeof contextTokens>[0]);
      const decision = decide({ now: Date.now(), session: tracked, busy: isBusy(session.time ?? {}), tokens, threshold });
      if (decision.action === "compact") {
        sessions.set(sessionID, { ...tracked, compacted: true });
        await ctx.session.compact({ sessionID });
      }
      await append(
        COMPACTION_LOG_FILE,
        JSON.stringify({ at: new Date().toISOString(), sessionID, provider: model.providerID, model: model.id, tokens, threshold, percent, ...decision }) + "\n",
      );
    };
    // One timer per session: each new request replaces it.
    const schedule = (sessionID: string, model: { providerID: string; id: string }, warming: Warming) => {
      clearTimeout(timers.get(sessionID));
      if (warming.kind !== "warm") return;
      const timer = setTimeout(() => {
        ownTimers.delete(timer);
        void compactIdle(sessionID, model).catch((error) => console.error("cache-management: idle compaction failed", error));
      }, warming.durationMs + IDLE_DELAY_MS);
      timers.set(sessionID, timer);
      ownTimers.add(timer);
    };

    const activity = async (event: { sessionID: string; model: { providerID: string; id: string } }) => {
      if (!(await isTopLevel(event.sessionID))) return;
      const before = sessions.get(event.sessionID);
      const warming = await warmingOf(event.model);
      set(event.sessionID, {
        warming,
        activityAt: Date.now(),
        model: event.model,
        ...(before?.warms ? { warms: before.warms } : {}),
        ...(before?.compacted ? { compacted: true } : {}),
      });
      schedule(event.sessionID, event.model, warming);
    };

    // The agent loop's request: the first after a pause, or after an idle compaction, is noted for its response.
    await ctx.session.hook("context", async (event) => {
      const before = sessions.get(event.sessionID);
      await activity(event);
      const after = sessions.get(event.sessionID);
      if (!before || !after) return;
      const gapMs = Date.now() - before.activityAt;
      const ttlMs = before.warming.kind === "warm" ? before.warming.ttlMs : DEFAULT_TTL_MS;
      const { compacted, ...rest } = after;
      if (compacted) sessions.set(event.sessionID, rest);
      // Another model writes its own cache: not a pause's doing.
      const sameModel = before.model?.id === event.model.id && before.model.providerID === event.model.providerID;
      if (compacted || (sameModel && gapMs > ttlMs)) pauses.set(event.sessionID, { gapMs, warmed: (before.warmedAt ?? 0) > before.activityAt });
    });
    await ctx.session.hook("compaction", (event) => activity(event));
    await ctx.session.hook("generate", async (event) => {
      const last = event.messages.at(-1);
      const text = last?.role === "user" && last.content.length === 1 && last.content[0]?.type === "text" ? last.content[0].text : undefined;
      if (text !== DEFAULT_PROMPT) return activity(event);
      const before = sessions.get(event.sessionID);
      if (before) set(event.sessionID, { ...before, warmedAt: Date.now(), warms: (before.warms ?? 0) + 1, pendingWarm: true });
    });
    // A warming request's usage, read from a copy of the response: logged, and a miss stops OpenCode's warming.
    await ctx.session.hook("http.response", (event) => {
      const before = sessions.get(event.sessionID);
      const pause = pauses.get(event.sessionID);
      if (event.kind === "primary" && pause && event.response.status < 400) {
        pauses.delete(event.sessionID);
        const resumed = event.response.clone();
        const at = new Date().toISOString();
        void resumed.text().then(async (body) => {
          const usage = usageOf(body);
          if (!usage) return;
          const line: ResumeLine = {
            at,
            sessionID: event.sessionID,
            provider: event.model.providerID,
            model: event.model.id,
            ...pause,
            input: usage.input,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite ?? 0,
          };
          await append(RESUME_LOG_FILE, JSON.stringify(line) + "\n");
        }).catch(() => undefined);
      }
      if (event.kind !== "generate" || !before?.pendingWarm) return;
      const { status } = event.response;
      const copy = event.response.clone();
      void copy.text().then(async (body) => {
        const now = sessions.get(event.sessionID);
        if (!now?.pendingWarm) return;
        const { pendingWarm: _done, ...rest } = now;
        const usage = status < 400 ? usageOf(body) : undefined;
        const missed = usage !== undefined && missedCache({ read: usage.cacheRead, write: usage.cacheWrite ?? 0 });
        set(event.sessionID, { ...rest, ...(missed ? { missedAt: now.warmedAt ?? Date.now() } : {}) });
        await append(LOG_FILE, usageLine({ at: now.warmedAt ?? Date.now(), sessionID: event.sessionID, model: event.model, status, body }));
      }).catch(() => undefined);
    });

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
        const { sessionID } = event.data as { sessionID: string };
        sessions.delete(sessionID);
        clearTimeout(timers.get(sessionID));
        timers.delete(sessionID);
        pauses.delete(sessionID);
        topLevel.delete(sessionID);
      }
    })().catch(() => undefined);

    return () => {
      controller.abort();
      reloads.delete(reload);
      for (const timer of ownTimers) clearTimeout(timer);
    };
  },
});

const plain = ({ pendingWarm: _pending, model: _model, compacted: _compacted, ...session }: Tracked): SessionWarming => session;
