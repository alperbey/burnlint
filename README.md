<img src="https://raw.githubusercontent.com/alperbey/burnlint/main/icon.png" alt="burnlint logo" width="120" align="right">

# burnlint

**One line in a system prompt can make every agent run cost 4× more, and your tests will still pass.** burnlint catches it before it ships.

We added the current time to an agent's system prompt. That broke the prompt cache on every call. Nothing logged an error, and 8 of 9 runs still passed. This is `burnlint diff` on the runs before and after:

```
$ npx burnlint diff before.jsonl after.jsonl --group-by bench.task --fail-above 15

  cost per run  $0.028 → $0.124   higher, +344% (p<0.001)

  group      side  runs     mean  ...  cache
  review     base     3   $0.064  ...    94%
             head     3   $0.320  ...     0%  +399%
  explain    base     3  $0.0067  ...    81%
             head     3   $0.015  ...     0%  +129%
  principle  base     3   $0.013  ...    88%
             head     3   $0.035  ...     0%  +176%

burnlint: cost per run rose 344.0%, above 15% (one-sided p=0.00013)
```

The build fails, and the cache column shows why. (Real output, shortened: a code-review agent on DeepSeek, 9 runs per side. On Claude Sonnet 5.5 and gpt-5.4-mini the same change raised cost less, but clearly in our runs too.)

Everything runs locally. No network calls, and message content is never printed.

## Try it

On your Claude Code, Codex CLI and OpenCode history, no setup:

```
npx burnlint audit
```

If Claude plans and reviews while a cheaper model writes the code, see what each model cost and what the cheap one saved:

```
npx burnlint audit --since 7d --instead-of claude-opus-5-6

  by model
  deepseek-flash  $0.0021  6 calls   $0.065 at claude-opus-5-6 prices, saved $0.063 (31x)
```

(Real output, shortened: one small coding task in OpenCode, on DeepSeek's API off-peak.) [What that number means, and what it leaves out](docs/costs.md#what-did-the-cheaper-model-save).

On your own agent, before and after a change:

```
npx burnlint record -o before.jsonl      # receives OpenTelemetry traces; run your agent, then Ctrl-C
npx burnlint record -o after.jsonl       # the same tasks again, with the change
npx burnlint diff before.jsonl after.jsonl
```

Point the agent's OpenTelemetry export at `http://127.0.0.1:4318` while `record` runs ([how](docs/recording.md)). If you already have OTLP/JSON trace files, pass them to `diff` directly. Agent runs vary, so use at least 3 runs per task on each side.

## What it answers

- **Did this change make runs more expensive?** `diff` compares cost per run, with a significance test so run-to-run noise doesn't fail your build. [How it works](docs/diff.md)
- **What does a *successful* run cost?** Add your own pass/fail per run with `--outcomes`. A cheaper agent that fails more often isn't cheaper. [Outcomes](docs/diff.md#success-and-cost-per-successful-run)
- **What will this cost at my volume?** `audit ./traces --runs-per-month 20000`
- **Where did money go for nothing?** `audit` prices prompt caches rebuilt mid-run, caching never turned on, files reread unchanged and repeated tool calls, with what a fix saves. [Rules and costs](docs/costs.md)

## In CI

```yaml
- uses: alperbey/burnlint@v0.6.0
  with:
    base: traces/base
    head: traces/head
    fail-above: 15
```

It comments the comparison on the pull request and fails the job on a clear rise. Your workflow runs the agent and saves the traces first: [full workflow and inputs](docs/github-action.md).

## What it reads

| Source | Notes |
|---|---|
| Claude Code session logs | No setup |
| Codex CLI sessions | No setup. Cost per run and `diff`; waste findings are rare, since Codex works through shell commands |
| OpenCode sessions | No setup on Node 22.13+; on older Node, one session at a time through `opencode export` |
| Vercel AI SDK 7 | Both span formats |
| OpenAI Agents SDK | Through OpenInference. Raise the span attribute limit ([why](docs/sources.md#openai-agents-sdk-via-openinference)) |
| Other agents with OpenTelemetry GenAI spans (`gen_ai.*`) | OTLP/JSON files, or protobuf or JSON through `burnlint record` |

Each was checked against real traces; versions and known gaps are in [docs/sources.md](docs/sources.md).

## Example: `audit`

From a real Claude Code session (project name and session id replaced):

```
burnlint  1 run in 1 file

  spent        $5.08   $5.08 per run · median $5.08 · p90 $5.08 · max $5.08
  in findings  $1.22   1 finding
  avoidable    $1.22   $1.22 per run, 24.0% of spend, without taking anything away from the model

myproject 3f2a9c1e  $1.22 savable of $1.22
  high  $1.22  $1.22  cache-thrash  1 cache rewrite after the prompt prefix changed
```

The session was resumed in a new environment, which changed the system prompt and forced the whole 156k-token context into the cache again. That one call was a quarter of the session's cost.

A run is one unit of agent work: an OTLP trace, or a Claude Code, Codex or OpenCode session with its sub-agents. `-v` lists every occurrence and the log file; `-f json` and `-f md` are for scripts and CI. Costs are estimates at API list prices, so on a flat subscription they are what the tokens would have cost, not what you pay.

## Use it from your coding agent

burnlint ships an agent skill, so Claude Code, Codex and other agents know when to run it and how to read its output. The skill runs the CLI with `npx burnlint`; nothing else is installed.

Claude Code, as a plugin (2.1.275 or later):

```
/plugin install burnlint --marketplace alperbey/burnlint
```

On older versions, run these one at a time:

```
/plugin marketplace add alperbey/burnlint
```
```
/plugin install burnlint@burnlint
```

Codex, or any agent that reads skills from `~/.agents/skills`:

```
mkdir -p ~/.agents/skills/burnlint
curl -fsSL https://raw.githubusercontent.com/alperbey/burnlint/main/skills/burnlint/SKILL.md -o ~/.agents/skills/burnlint/SKILL.md
```

Then ask in your own words: "why did this session cost so much?", "did my prompt change make runs more expensive?"

## Related tools

- [ccusage](https://github.com/ccusage/ccusage) reports how much coding-agent CLIs spent, by day, session and model. Use it to track the bill; use burnlint to see whether a change to an agent moved it.
- [tracelint](https://github.com/AshwinUgale/tracelint) checks agent traces for structural defects (correctness, not cost). The two can run side by side in CI.

## Status

0.x: the fields of `-f json` output may change between minor versions; [release notes](https://github.com/alperbey/burnlint/releases) say when. Known gap: OpenAI, DeepSeek and Gemini report cache reads but not writes, so `audit` can't flag a lost cache there. `diff` still shows the rise, as above.

Got a trace burnlint reads wrongly, or an agent it doesn't read? [Open an issue](https://github.com/alperbey/burnlint/issues). Remove prompts and tool results from anything you attach.

To work on burnlint, see [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
