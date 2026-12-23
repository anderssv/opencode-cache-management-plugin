# opencode-cache-warming-pill

An OpenCode plugin with a desktop pill that shows whether the session's prompt cache is being
[warmed](https://opencode.ai/docs/warming/), and how long until warming stops and the cache expires.

Warming is part of OpenCode and **off by default**; this plugin doesn't turn it on. Without it the pill says
**Not warmed** and idle compaction does nothing. Turn it on for a provider or a model in your OpenCode config:

```json
{ "providers": { "github-copilot": { "settings": { "cache": { "warming": true } } } } }
```

See [OpenCode's warming docs](https://opencode.ai/docs/warming/) for timing, per-model settings and costs.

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

### Checking the numbers

The logs are in `~/.local/state/opencode-cache-warming/`. How the idle sessions were decided:

```bash
jq -s 'group_by(.reason // .action) | map({(.[0].reason // .[0].action): length}) | add' compaction.jsonl
jq -r 'select(.tokens) | [.at[:16], .model, .tokens, .threshold, .reason // .action] | @tsv' compaction.jsonl
```

| Result | Meaning |
| --- | --- |
| `compact` | Compaction requested |
| `small` | Below the threshold |
| `busy` | Still running, as with an open question |
| `compacted` | Already compacted since the last request |
| `cold` | The cache had expired, or warming had missed it |
| `not-warmed` | No warming request was seen |

Whether the compactions read the cache, from OpenCode's database (an idle one has reason `manual`, as your own do):

```bash
sqlite3 -readonly ~/.local/share/opencode/opencode.db "select datetime(time_created/1000,'unixepoch','localtime') at,
  json_extract(data,'$.reason') reason, json_extract(data,'$.tokens.cache.read') cache_read,
  json_extract(data,'$.tokens.cache.write') cache_write, json_extract(data,'$.cost') cost
  from session_message where type='compaction' order by time_created desc limit 10"
```

`cache_read` should be far above `cache_write`.

### Tuning `percent`

It is a share of the auto-compaction point, 85% of the model's input limit. With a 300k limit: 50% is 128k, 60% is
153k, 70% is 179k.

- **Lower it** if you come back to most compacted sessions and don't miss any detail, and many `small` sessions are
  just under the threshold.
- **Raise it** if a summary lost something you needed, or you seldom come back to compacted sessions.
- Wait for about 20 compactions first.

State is kept in memory; after a restart the pill shows again with the next request, as OpenCode's warming does.

Tests: `bun test`. GUI bundle: `bun run build`.
