# opencode-cache-warming-pill

An OpenCode plugin with a desktop pill that shows whether the session's prompt cache is being
[warmed](https://opencode.ai/docs/warming/), and how long until warming stops and the cache expires.

- **Warm 23m** (green): warming is on; the cache is expected to last 23 more minutes. The menu says when warming
  stops, when the cache expires and how many warming requests were sent.
- **Cache 3m** (yellow): warming has stopped (30 minutes after the last request, or after a warming request missed
  the cache); the cache lives until its TTL runs out.
- **Cold 12m ago**: the cache expired 12 minutes ago. The next request writes it again, and warming starts again with it.
- **Not warmed** (no colour): warming is off for the session's model, its cache outlives the warming window, or the
  setting is invalid; the menu says which.
- No pill: a subagent session, or one that has never run a request.

For a session whose last request came before the plugin was loaded, that request's time is taken from when the session
last went idle, a little after it was sent.

The **Cache warming** side panel lists every open session with its status and times, the one about to lose its cache
first. Clicking a session opens it.

OpenCode doesn't tell plugins about its warming, so the plugin follows the session's requests and applies the same
rules: the model's `settings.cache.warming` and `cache.ttl`, the 30-minute window from the last request that isn't
warming, the interval (90% of the TTL, or 4 minutes), and the stop after a warming request that read less from the
cache than it wrote (read from Anthropic's usage fields). Subagent sessions aren't warmed and get no pill.

The top-level `warming` setting can't be read by a plugin. If you use it, copy it into the plugin's options:

```json
{ "package": "/path/to/opencode-cache-warming", "options": { "warming": { "duration": "1 hour" } } }
```

Each warming request is logged as one JSON line in `~/.local/state/opencode-cache-warming/warming.jsonl`: when,
session, provider and model, HTTP status, tokens (input, output, cache read and write) and whether it missed the
cache. No prompt or response text. It is kept for analysing warming's cost over time; OpenCode's own log rotates.

## Idle compaction

When warming stops for a session, and its context is over 60% of the size where OpenCode auto-compacts, the plugin
compacts it. The cache is still warm then, so this is far cheaper than after it has expired, and coming back writes
only the summary to the cache.

It skips a session that is still running (an open question, a long command), was already compacted, or whose cache
is cold or was never warmed. Each look is logged to `compaction.jsonl` next to `warming.jsonl`, for tuning.

```json
{ "package": "/path/to/opencode-cache-warming", "options": { "idleCompaction": { "percent": 60 } } }
```

`"idleCompaction": false` turns it off. The auto-compaction point assumes OpenCode's default `compaction.buffer`.
A restart drops pending compactions.

State is kept in memory; after a restart the pill shows again with the next request, as OpenCode's warming does.

Tests: `bun test`. GUI bundle: `bun run build`.
