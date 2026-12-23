# opencode-cache-management-plugin

An OpenCode plugin that shows what is happening to each session's prompt cache, and keeps the cost of coming back to a
session down:

- a **pill** above the composer: is the cache being [warmed](https://opencode.ai/docs/warming/), how long it lasts,
  and about what the next request costs;
- a **side panel** with every open session, and a chart of what warming and compaction have saved and cost;
- **idle compaction**: a large session is compacted when warming stops, while its cache is still alive;
- **input limits**: cap the context of models by pattern, so they are compacted sooner.

## Getting started

```bash
git clone https://github.com/anderssv/opencode-cache-management-plugin.git
cd opencode-cache-management-plugin
bun install
```

Add the plugin to your OpenCode config, and turn warming on. Warming is part of OpenCode and **off by default**; the
plugin doesn't turn it on. Set it on a provider or a model, as below: a plugin can't read OpenCode's top-level
`warming` setting. Without a setting there the pill says **Warming unknown** and idle compaction does nothing. A custom warming
`prompt` can't be read either, so with one the times are wrong.

```json
{
  "plugins": [{ "package": "/path/to/opencode-cache-management-plugin" }],
  "providers": { "github-copilot": { "settings": { "cache": { "warming": true } } } }
}
```

Enable it in the desktop app if it asks. See [OpenCode's warming docs](https://opencode.ai/docs/warming/) for timing,
per-model settings and costs.

## The pill

| Pill | Meaning |
| --- | --- |
| **Warm 23m** (green) | Warming is on; the cache should last 23 more minutes |
| **Cache 3m** (yellow) | Warming has stopped, 30 minutes after the last request or after a warming request missed the cache; the cache lives until its TTL runs out |
| **Cold · $1.20** | The cache has expired; the next request writes it again for about that much, and warming starts again. Without a price it says how long ago: **Cold 12m ago** |
| **Not warmed** | Warming is off for the model, the cache outlives the warming window, or the setting is invalid |
| **Warming unknown** | No warming setting on the model or provider; a top-level one can't be read |

Click it for the details, with a button that opens the side panel: until when warming runs and the cache lasts, how
many warming requests were sent, and what the next request costs now and later. Costs are estimates for reading or
writing the context at the model's list price, and are left out right after a compaction. Times are 24-hour.

Subagent sessions aren't warmed and get no pill, and neither does a session that has never run a request.

## The side panel

**Cache management** lists the sessions open in tabs, one line each, with their status and what coming back costs, the
one about to lose its cache first. The arrow shows a session's details (the current one is open already); clicking the
rest of the row opens the session.

Below them: what warming and compaction saved over the last 14 days, a chart of what was saved and spent per day (green
where they save more than they cost, red where they cost more), what warming cost, how many pauses hit the cache, and
how often you came back to compacted sessions.

The savings are estimates at list prices, compared with writing the whole context again after each pause.

## Idle compaction

When warming stops for a session and its context is over the threshold, the plugin compacts it. The cache is still
alive then, so this is far cheaper than after it has expired, and coming back writes only the summary to the cache.

It skips a session that is small, still running (an open question, a long command), already compacted, or whose cache
is cold or was never warmed. Compactions waiting to happen are dropped if OpenCode restarts.

### Settings

Turn it on or off and set the threshold under **Settings › Extensions** in the desktop app:

![The idle compaction settings under Settings › Extensions](docs/settings.jpg)

The threshold is a share of the point where OpenCode compacts by itself: 85% of the model's input limit, assuming the
default `compaction.buffer`. With a 300k limit, 50% is 128k, 60% (the default) is 153k and 70% is 179k.

### Choosing a threshold

- **Lower it** if you come back to most compacted sessions without missing any detail, and many idle sessions are just
  under it.
- **Raise it** if a summary lost something you needed, or you seldom come back to compacted sessions.

The side panel suggests a change once there are 20 compactions at the current threshold, each at least three days old:
10 points lower if you came back to 80% or more and several idle sessions were just under, 10 points higher if you came
back to fewer than 40%. It never changes the setting itself.

## Input limits

A larger context costs more on every request, and much more when its cache has expired. OpenCode only lets you set
limits one model at a time; here a pattern caps every model it matches, also new versions, so their sessions are
compacted sooner. Nothing is capped unless you set it.

Add rules under **Settings › Extensions**: **Add limit** asks for a pattern, such as `*/claude-opus-*`, and then the
tokens, such as `300k`. Press a rule's pattern or number to change it, or ✕ to remove it.

- A pattern is `provider/model`, where `*` is anything: `*/` means every provider.
- The model's name may be matched from any of its words: `opus-*` matches `claude-opus-5.6`.
- A cap only lowers a limit. If several patterns match, the smallest wins.
- OpenCode compacts at about 85% of the limit, so 300k means about 255k.

## Configuration

Plugin options, all optional:

```json
{
  "package": "/path/to/opencode-cache-management-plugin",
  "options": { "idleCompaction": { "percent": 60 }, "inputLimits": { "*/claude-opus-*": 300000 } }
}
```

- `idleCompaction`: the default threshold, or `false` to turn it off.
- `inputLimits`: the default input limits, see [Input limits](#input-limits).

What is set in the app wins.

## How it works

OpenCode doesn't tell plugins about its warming, so the plugin follows each session's requests and applies the same
rules:

- the model's `settings.cache.warming` and `cache.ttl` (5 minutes if unset);
- a warming window of 30 minutes by default, counted from the last request that isn't a warming request;
- a warming request every 4 minutes, or at 90% of the TTL if one is set;
- no more warming after a request that read less from the cache than it wrote.

For a session whose last request came before the plugin was loaded, the time is taken from when the session last went
idle, so the countdown can be slightly generous. After a restart, the plugin follows a session again from its next
request.

## Logs

The plugin keeps these in `~/.local/state/opencode-cache-management/`. They hold no prompt or response text.

| File | Contents |
| --- | --- |
| `warming.jsonl` | One line per warming request: session, model, HTTP status, tokens and whether it missed |
| `resume.jsonl` | One line per first request after a pause or an idle compaction, with its tokens |
| `compaction.jsonl` | One line per idle session looked at, with the decision |
| `settings.json` | What was set in the app |

The chart is built from these, so it starts from when they were first written.

How idle sessions were decided, run in that folder:

```bash
jq -s 'group_by(.reason // .action) | map({(.[0].reason // .[0].action): length}) | add' compaction.jsonl
jq -r 'select(.tokens) | [.at[:16], .model, .tokens, .threshold, .reason // .action] | @tsv' compaction.jsonl
```

| Result | Meaning |
| --- | --- |
| `compact` | Compaction requested |
| `small` | Below the threshold |
| `busy` | Still running |
| `compacted` | Already compacted since the last request |
| `cold` | The cache had expired, or warming had missed it |
| `not-warmed` | No warming request was seen |

To check that compactions read the cache, ask OpenCode's database; `cache_read` should be far above `cache_write`.
Idle compactions have the reason `manual`, as your own do.

```bash
sqlite3 -readonly ~/.local/share/opencode/opencode.db "select datetime(time_created/1000,'unixepoch','localtime') at,
  json_extract(data,'$.reason') reason, json_extract(data,'$.tokens.cache.read') cache_read,
  json_extract(data,'$.tokens.cache.write') cache_write, json_extract(data,'$.cost') cost
  from session_message where type='compaction' order by time_created desc limit 10"
```

## Development

Tests: `mise exec bun -- bun test`, or `bun test`. The desktop bundle `gui/init.js` is committed; rebuild it with
`bun run build` after changing `src/gui/` or `core/`.

To see a UI change, `bun run render` builds the bundle and draws the pill, the side panel and the settings to
`.render/*.png`, with the desktop app's own renderer (macOS): no window, made-up data, and its own data folder, so your
app isn't touched. It fails if the plugin logs an error. Clicking the pill and scrolling the
panel aren't covered. It relies on flags that are
in the app's `--help` but not in the plugin docs; set `OPENCODE_APP` if the app is elsewhere.

## License

[MIT](LICENSE)
