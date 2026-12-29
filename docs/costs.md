# Rules, costs and savings

## Reading the report

A run is one unit of agent work: an OTLP trace, or a Claude Code, Codex or OpenCode session together with the sub-agents it started. The header gives the cost per run as a mean, median, 90th percentile and maximum, and avoidable spend per run and as a share of the total. With `--runs-per-month <n>` it adds what both come to in a month at that volume (mean cost per run × n). Runs with no priced call (every call failed, or none reported usage) are left out of these figures and counted in the header, so a run that failed at its first call doesn't show up as a $0 run. Runs with some unpriced calls are counted, and the header says how many: their cost is a lower bound.

Findings are grouped by session (or trace), the one where fixes would save most first. Each line has the severity, what fixing it would save, what it cost, the rule and what happened. In a terminal, long lines wrap to its width; piped, each finding stays on one line.

Runs whose findings cost under a cent each are folded into one line with their count and total, as long as together they are at most 1% of what all findings cost. `-v` lists them. Nothing is folded with `--fail-on`, or in JSON and Markdown.

From an agent calling DeepSeek through the OpenAI client, traced with the official OpenTelemetry instrumentation (`fixtures/otel-deepseek-via-openai.json`):

```
deepseek-demo-agent 5f017722  $0.0004 savable of $0.0004
  low  $0.0004  $0.0004  reread-unchanged  src/app.py read 2x with no change in between (turns 1, 2)

Notes
  - deepseek-demo-agent 5f017722: 3 call(s) relabeled by model/server: openai -> deepseek
  - deepseek-demo-agent 5f017722: 3 call(s) report no cache usage; their cost is an upper bound (cached tokens priced at full rate)
```

`--since 7d` (or `24h`, or a date such as `2026-12-01`) keeps only sessions that started since then, sub-agents with the session that started them. A session started earlier and resumed since is left out whole.

## What did the cheaper model save?

When a report covers more than one model, the header lists what each cost. `--instead-of <model>` adds what the same tokens would have cost at that model's list price, and the difference:

```
npx burnlint audit --since 7d --instead-of claude-opus-5-6
```

This is for setups where one model plans and reviews and a cheaper one writes the code, for example Claude Code handing work to DeepSeek in OpenCode. Read the saving for what it is:

- **It assumes the same tokens.** The other model might have needed fewer turns, or more, and models count tokens differently. Nobody knows without running the task both ways: do that a few times each and compare the two sets with `burnlint diff`, with `--outcomes` if the cheap model fails more often.
- **Handing work over costs something too.** Writing the brief and checking the result are the expensive model's tokens. They are in that model's row and aren't taken off the saving. On small tasks they can eat most of it.
- **Cache writes aren't guessed.** DeepSeek and OpenAI report no cache writes, so tokens they didn't read from the cache are priced at the other model's plain input rate, although Claude charges 1.25x or more to write them to its cache. This makes the saving a little low.
- **On a subscription, nothing here is your bill.** It is the API price of the tokens. With a Claude plan, what you gain is a limit that lasts longer.

## Rules

| Rule | Flags | Cost | Savable |
|---|---|---|---|
| [`duplicate-tool-call`](rules/duplicate-tool-call.md) | Same tool, identical input and identical result, nothing written and no shell command in between, earlier call didn't fail | Repeated result tokens, carried through the rest of the run | All of it |
| [`reread-unchanged`](rules/reread-unchanged.md) | File content read again with no write to it (under any spelling of the path) and no shell command in between. When reads return numbered lines (Claude Code `Read`, `N<TAB>text`), any overlap counts: a range inside an earlier one, a whole file after a range, or a partial overlap of 10+ lines; every repeated line must come back unchanged. Other reads must repeat exactly: same path, input and content | The repeated lines' share of the result, carried through the rest of the run | All of it |
| [`cache-thrash`](rules/cache-thrash.md) | A call that reads back at least 1,024 fewer tokens from the prompt cache than the previous call left in it, and writes them again. A large write alone doesn't count: new content has to be written once. One finding per cause: cache expired, prompt prefix changed, model switched. When the trace records the prompt, it names what changed (tool definitions, system prompt, an earlier message, or 20+ blocks added in one step, beyond the cache lookback); a rewrite with the prefix unchanged has an unknown cause and isn't counted as savable | The lost tokens written again, at the write rate minus the read rate (what a stable prefix would have saved) | Expired: net of a keep-alive (below). Prefix changed: all of it. Model switched: trade-off |
| [`no-prompt-cache`](rules/no-prompt-cache.md) | A run on Anthropic (API or Vertex) that cached nothing (cache fields reported, all zero) while its calls re-sent a growing prompt above the model's minimum cacheable size. Silent for providers that cache on their own, Bedrock, unknown models and unknown cache fields. When the trace records the prompt, a call counts as a cache hit only if its prefix is the previous call's (same tools, system prompt and earlier messages); otherwise the saving is labeled "up to", an upper bound | Repeated prefix tokens sent at the full rate, at the input rate minus the cache read rate | Net of cache writes, against a 5-minute cache breakpoint at the end of each prompt; a shrinking prompt, a context reset or an idle gap near the 5-minute lifetime counts as a miss |

## Cost, savable and trade-offs

**Cost** is what the pattern cost. **Savable** is what fixing it would have saved, counted only for fixes that take nothing away from the model and net of what the fix itself costs. The header's **avoidable** is the sum of these.

- **No loss**: the model loses only what it already had. A repeated tool result or a second copy of an unchanged file adds nothing. Rewriting an unchanged prompt to the cache costs money without changing what the model sees.
- **Trade-off**: the fix changes what the model sees or which model runs: compacting, starting fresh, a smaller model. Output quality may change, and a trace can't show whether it would. These findings show their cost with `trade-off` in place of a saving and are left out of "avoidable".

A cache that expired during a break could have been kept warm by re-sending the prompt shortly before the cache lifetime runs out, each time billed as a cache read. Nobody knows in advance how long a break will be, so the saving assumes a fixed policy: keep the cache warm for up to 12 hours, then give up. A break under 12 hours saves the rewrite and pays for its keep-alives. A longer break pays for 12 hours of keep-alives and the rewrite as well, so its saving is negative. Sessions that were never resumed would also have been kept warm, and that cost isn't included. The Claude Code logs checked so far show no keep-alive traffic, so the figure is what one would be worth, not something a setting gives you today.

The repeat rules stay silent when the trace can't show that a call was redundant:

- A new human message resets them, since the person may have changed things outside the agent.
- Shell commands are never reported as duplicates. Their output depends on state the trace doesn't show, and anything read before one may have changed.
- A call that returned something different from last time learned something, so it is not a repeat. `duplicate-tool-call` and `reread-unchanged` need the results in the trace for this; without them they report nothing.
- A call that made only rereads isn't counted as savable: it may have returned new lines too, and putting code back at the end of the context can help. `reread-unchanged` shows what such a call cost in its details (`-v`).
- Tools that poll by name (`get_job_status`, `wait_for_…`, `ping`) and reads of URLs are not treated as repeats.

Findings name the tool and the turns, or the file path. They never include tool inputs such as queries or commands.

Exit codes: `0` audited, `1` a finding at or above `--fail-on`, `2` bad options or nothing to audit (no agent runs found in the given paths).

Severity is set by what fixing the finding would save: `high` from $1, `medium` from $0.10 (change with `--high-usd` / `--medium-usd`), `low` below that. Trade-offs, and fixes that would save nothing (an idle break longer than the keep-alive), are `info`: shown, but never failing `--fail-on`.

## How costs are calculated

- Prices come from a bundled snapshot of LiteLLM's model price table (MIT), with the retrieval date shown in every report. Override or add models with `--prices prices.json` (USD per 1M tokens: `input`, `output`, `cacheRead`, `cacheWrite5m`, `cacheWrite1h`). In a clone of this repo, `npm run update-prices` refreshes the snapshot.
- Some models cost more for long prompts: Claude Haiku 5.5 over 100,000 tokens, recent GPT models over 272,000, Gemini Pro and Grok over 200,000. A call over the limit, counting cache reads and writes, is priced whole at the higher rates. A price from `--prices` applies at any length. Not covered: Qwen models sold only at tiered prices (`qwen-plus`), which stay unpriced.
- DeepSeek's own API costs half outside peak hours (01:00-04:00 and 06:00-10:00 UTC, Monday to Friday), so each call is priced by its time. Chinese public holidays, which are off-peak too, are priced as peak. `diff` uses the peak price on both sides: the hour a batch ran isn't part of the change.
- Through a reseller (OpenRouter, OpenCode's gateways), a model can cost something else than at its vendor. When the source records what the call cost there, as OpenCode does, that is used. Otherwise it is the list price.
- Cache reads and 5-minute vs 1-hour cache writes are priced separately when the source reports them.
- Missing data is treated as unknown, never as zero:
  - Calls without usage are left unpriced and counted in the notes.
  - When a trace has no cache attributes, cache usage is unknown. The call is priced as if nothing was cached (an upper bound), and cache rules skip it.
- A tool result that enters context is charged once at the cache-write rate, then at the cache-read rate for every later turn.

These are estimates. For Claude Code logs the total matches an independent calculation from the raw usage fields; check against your provider's billing page before relying on absolute numbers.
