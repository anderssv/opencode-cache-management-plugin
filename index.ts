import { Plugin } from "@opencode/plugin";
import { activityFromSession, DEFAULT_PROMPT, missedCache, resolveWarming, type SessionWarming, type Warming, type WarmingSetting } from "./core/warming";
import { CacheWarming } from "./rpc";
import { usageLine, usageOf } from "./core/usage-log";
import { appendFile, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

interface Options {
  /** OpenCode's top-level `warming` setting, which a plugin can't read: copy it here if you use it. */
  readonly warming?: WarmingSetting;
}

type Tracked = SessionWarming & { readonly pendingWarm?: true };

const MODEL_CACHE_MS = 60_000;
/** One line per warming request, kept for analysing warming's cost and misses over time. */
const LOG_FILE = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode-cache-warming", "warming.jsonl");

// Raised when what's kept changes, so a reload doesn't keep sessions read the old way.
const STATE_VERSION = 2;

// OpenCode loads the plugin once per location; the hooks fire in one copy and the pill may ask another, so the
// sessions are kept once per process.
type Shared = { version: number; sessions: Map<string, Tracked>; topLevel: Map<string, boolean> };
const holder = globalThis as { __cacheWarming?: Shared };
if (holder.__cacheWarming?.version !== STATE_VERSION) holder.__cacheWarming = { version: STATE_VERSION, sessions: new Map(), topLevel: new Map() };
const shared = holder.__cacheWarming;

// Follows each top-level session's requests the way OpenCode's warming does, without changing them, and tells the
// desktop pill. Kept in memory: OpenCode's own warming schedule doesn't survive a restart either.
export default Plugin.define({
  id: "cache-warming",
  async setup(ctx) {
    const options = (ctx.options ?? {}) as Options;
    const prompt = (typeof options.warming === "object" && options.warming.prompt) || DEFAULT_PROMPT;
    const { sessions, topLevel } = shared;

    let models: { at: number; list: Promise<readonly { providerID: string; id: string; settings?: { cache?: unknown } }[]> } | undefined;
    const warmingOf = async (model: { providerID: string; id: string }): Promise<Warming> => {
      if (!models || Date.now() - models.at > MODEL_CACHE_MS) models = { at: Date.now(), list: ctx.model.list().then((out) => out.data as never) };
      // A list read before the providers have loaded is empty: read it again next time.
      if ((await models.list).length === 0) models = undefined;
      const info = (await (models?.list ?? Promise.resolve([]))).find((m) => m.providerID === model.providerID && m.id === model.id);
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

    const activity = async (event: { sessionID: string; model: { providerID: string; id: string } }) => {
      if (!(await isTopLevel(event.sessionID))) return;
      const before = sessions.get(event.sessionID);
      set(event.sessionID, { warming: await warmingOf(event.model), activityAt: Date.now(), ...(before?.warms ? { warms: before.warms } : {}) });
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
        topLevel.delete(sessionID);
      }
    })().catch(() => undefined);

    return () => controller.abort();
  },
});

const plain = ({ pendingWarm: _pending, ...session }: Tracked): SessionWarming => session;
