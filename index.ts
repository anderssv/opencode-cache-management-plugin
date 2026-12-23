import { Plugin } from "@opencode/plugin";
import { activityFromSession, DEFAULT_PROMPT, missedCache, resolveWarming, type SessionWarming, type Warming, type WarmingSetting } from "./core/warming";
import { CacheWarming } from "./rpc";
import { usageLine, usageOf } from "./core/usage-log";
import { compactAt, contextTokens, decide, DEFAULT_PERCENT, isBusy } from "./core/compaction";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

interface Options {
  /** OpenCode's top-level `warming` setting, which a plugin can't read: copy it here if you use it. */
  readonly warming?: WarmingSetting;
  /** Compact a large idle session when warming stops. `percent` is of the auto-compaction point; false turns it off. */
  readonly idleCompaction?: false | { readonly percent?: number };
}

type Tracked = SessionWarming & { readonly pendingWarm?: true };

const MODEL_CACHE_MS = 60_000;
/** One line per warming request, kept for analysing warming's cost and misses over time. */
const LOG_DIR = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode-cache-warming");
const LOG_FILE = join(LOG_DIR, "warming.jsonl");
/** One line per idle session looked at, compacted or not, for tuning the threshold. */
const COMPACTION_LOG_FILE = join(LOG_DIR, "compaction.jsonl");
/** Past the end of the warming window, when the last warming request has been sent. */
const IDLE_DELAY_MS = 5_000;

// Raised when what's kept changes, so a reload doesn't keep sessions read the old way.
const STATE_VERSION = 3;

// OpenCode loads the plugin once per location; the hooks fire in one copy and the pill may ask another, so the
// sessions are kept once per process.
type Timer = ReturnType<typeof setTimeout>;
type Shared = { version: number; sessions: Map<string, Tracked>; topLevel: Map<string, boolean>; timers: Map<string, Timer> };
const holder = globalThis as { __cacheWarming?: Shared };
if (holder.__cacheWarming?.version !== STATE_VERSION) holder.__cacheWarming = { version: STATE_VERSION, sessions: new Map(), topLevel: new Map(), timers: new Map() };
const shared = holder.__cacheWarming;

// Follows each top-level session's requests the way OpenCode's warming does, without changing them, and tells the
// desktop pill. Kept in memory: OpenCode's own warming schedule doesn't survive a restart either.
export default Plugin.define({
  id: "cache-warming",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options;
    const prompt = (typeof options.warming === "object" && options.warming.prompt) || DEFAULT_PROMPT;
    const { sessions, topLevel, timers } = shared;
    const percent = options.idleCompaction === false ? undefined : options.idleCompaction?.percent ?? DEFAULT_PERCENT;
    const ownTimers = new Set<Timer>();

    type ModelInfo = { providerID: string; id: string; settings?: { cache?: unknown }; limit?: { context?: number; input?: number } };
    let models: { at: number; list: Promise<readonly ModelInfo[]> } | undefined;
    const infoOf = async (model: { providerID: string; id: string }) => {
      if (!models || Date.now() - models.at > MODEL_CACHE_MS) models = { at: Date.now(), list: ctx.model.list().then((out) => out.data as never) };
      // A list read before the providers have loaded is empty: read it again next time.
      if ((await models.list).length === 0) models = undefined;
      return (await (models?.list ?? Promise.resolve([]))).find((m) => m.providerID === model.providerID && m.id === model.id);
    };
    const warmingOf = async (model: { providerID: string; id: string }): Promise<Warming> => {
      const info = await infoOf(model);
      return resolveWarming(info?.settings?.cache as Parameters<typeof resolveWarming>[0], options.warming);
    };
    const isTopLevel = async (sessionID: string) => {
      if (!topLevel.has(sessionID)) topLevel.set(sessionID, !(await ctx.session.get({ sessionID }).then((s) => (s as { parentID?: string }).parentID, () => undefined)));
      return topLevel.get(sessionID)!;
    };

    const registration = await ctx.rpc.register(CacheWarming, {
      session: async (input) => {
        const { sessionID } = input as { sessionID: string };
        const tracked = sessions.get(sessionID) ?? (await fromSession(sessionID));
        return tracked ? { session: plain(tracked) } : {};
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

    const compactIdle = async (sessionID: string, model: { providerID: string; id: string }, percent: number) => {
      const tracked = sessions.get(sessionID);
      const threshold = compactAt((await infoOf(model))?.limit ?? {}, percent);
      if (!tracked || threshold === undefined) return;
      const session = (await ctx.session.get({ sessionID })) as { time?: { busy?: number; idle?: number } };
      const messages = await ctx.session.context({ sessionID });
      const tokens = contextTokens(messages as Parameters<typeof contextTokens>[0]);
      const decision = decide({ now: Date.now(), session: tracked, busy: isBusy(session.time ?? {}), tokens, threshold });
      if (decision.action === "compact") await ctx.session.compact({ sessionID });
      await mkdir(LOG_DIR, { recursive: true });
      await appendFile(
        COMPACTION_LOG_FILE,
        JSON.stringify({ at: new Date().toISOString(), sessionID, provider: model.providerID, model: model.id, tokens, threshold, percent, ...decision }) + "\n",
      );
    };
    // One timer per session: each new request replaces it.
    const schedule = (sessionID: string, model: { providerID: string; id: string }, warming: Warming) => {
      clearTimeout(timers.get(sessionID));
      if (percent === undefined || warming.kind !== "warm") return;
      const timer = setTimeout(() => {
        ownTimers.delete(timer);
        void compactIdle(sessionID, model, percent).catch((error) => console.error("cache-warming: idle compaction failed", error));
      }, warming.durationMs + IDLE_DELAY_MS);
      timers.set(sessionID, timer);
      ownTimers.add(timer);
    };

    const activity = async (event: { sessionID: string; model: { providerID: string; id: string } }) => {
      if (!(await isTopLevel(event.sessionID))) return;
      const before = sessions.get(event.sessionID);
      const warming = await warmingOf(event.model);
      set(event.sessionID, { warming, activityAt: Date.now(), ...(before?.warms ? { warms: before.warms } : {}) });
      schedule(event.sessionID, event.model, warming);
    };

    await ctx.session.hook("context", (event) => activity(event));
    await ctx.session.hook("compaction", (event) => activity(event));
    await ctx.session.hook("generate", async (event) => {
      const last = event.messages.at(-1);
      const text = last?.role === "user" && last.content.length === 1 && last.content[0]?.type === "text" ? last.content[0].text : undefined;
      if (text !== prompt) return activity(event);
      const before = sessions.get(event.sessionID);
      if (before) set(event.sessionID, { ...before, warmedAt: Date.now(), warms: (before.warms ?? 0) + 1, pendingWarm: true });
    });
    // A warming request's usage, read from a copy of the response: logged, and a miss stops OpenCode's warming.
    await ctx.session.hook("http.response", (event) => {
      const before = sessions.get(event.sessionID);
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
        await mkdir(dirname(LOG_FILE), { recursive: true });
        await appendFile(LOG_FILE, usageLine({ at: now.warmedAt ?? Date.now(), sessionID: event.sessionID, model: event.model, status, body }));
      }).catch(() => undefined);
    });

    const controller = new AbortController();
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.deleted"], signal: controller.signal })) {
        const { sessionID } = event.data as { sessionID: string };
        sessions.delete(sessionID);
        clearTimeout(timers.get(sessionID));
        timers.delete(sessionID);
        topLevel.delete(sessionID);
      }
    })().catch(() => undefined);

    return () => {
      controller.abort();
      for (const timer of ownTimers) clearTimeout(timer);
    };
  },
});

const plain = ({ pendingWarm: _pending, ...session }: Tracked): SessionWarming => session;
