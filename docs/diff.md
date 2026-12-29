# Comparing before and after: `burnlint diff`

**Use it when:** you changed a prompt, a tool, a model or the agent's code, and want to know whether runs now cost more, or pass less often, before the change ships.

```
burnlint diff <base> <head>
```

Each side is a trace file or a folder of them: runs of the same tasks before the change (base) and after it (head).

## Why a plain comparison of averages isn't enough

Agent runs vary a lot from run to run. On our bench, three runs of one task with the same setup cost between $0.11 and $0.24. With a few runs per side, an average can move 10-20% by chance. A CI check on raw averages fails builds at random, and a real rise can hide in the noise.

`diff` answers two questions instead of one: how much did cost per run change, and is that change bigger than these runs could show by chance?

## Example

The same three tasks run normally (base) and with an agent that rereads files (head), 3 runs per task, from the Vercel AI SDK bench on Claude Sonnet 5.5:

```
$ burnlint diff normal.jsonl reread.jsonl --group-by bench.task
burnlint diff  grouped by bench.task

  base  9 runs  normal.jsonl
  head  9 runs  reread.jsonl

  cost per run  $0.081 → $0.111   higher, +38% (p<0.001)
                at base's mix of groups · run-to-run noise here: about ±11% · exact test over 8,000 relabelings

  group      side  runs    mean  median     min     max  calls  prompt tok  output tok  cache
  review     base     3  $0.133  $0.126  $0.124  $0.149    6.0     166,457       3,137    79%
             head     3  $0.183  $0.177  $0.171  $0.201    9.0     296,342       4,201    84%  +38%
  explain    base     3  $0.042  $0.042  $0.040  $0.043    5.3      22,097       1,985    62%
             head     3  $0.057  $0.060  $0.051  $0.060    6.7      35,708       2,236    64%  +35%
  principle  base     3  $0.067  $0.071  $0.061  $0.071    7.0      54,757       3,211    77%
             head     3  $0.095  $0.098  $0.088  $0.098    7.7      67,243       3,889    70%  +41%
  per run means; cache = cache reads as a share of prompt tokens
```

The per-group columns show where the change came from: head made more calls and carried more prompt tokens on every task.

## How it compares

- **Groups.** Runs are compared within groups, so a head that happened to run more of the cheap task doesn't look cheaper. The default group is `gen_ai.agent.name` (the Vercel AI SDK's `functionId`), then the Claude Code project, else all runs in one group. `--group-by <key>` uses any attribute on a trace's root span, such as a task or input id your harness sets. Groups of the same task vary less, so the test sees smaller changes. A key that no run has is refused. Keys whose names look like content (`input`, `prompt`, `output`, ...) are never kept as labels, except the one you name in `--group-by`: `--group-by bench.input_id` works, and its values are short scalars like every label. Groups with runs on one side only are listed and left out.
- **Base's mix.** The headline is each group's mean, weighted by how many runs base has in that group. When head's mix differs, the plain average over all runs is shown too.
- **The test.** A stratified permutation test: within each group, the runs are relabeled base and head in every way that keeps the group's sizes (8,000 ways above), and the same weighted difference is computed each time. The p-value is the share of relabelings that show a difference at least as large as the real one. It assumes nothing about how costs are distributed. Up to 200,000 relabelings it is exact; beyond that, 20,000 are sampled with a fixed seed, so the same input always gives the same answer.
- **Noise.** "run-to-run noise here: about ±11%" is about two standard errors of the change, from the spread within each group. A change inside it is what these runs could show by chance.

## Verdicts

| Verdict | Meaning |
|---|---|
| `higher`, `lower` | The change is clear: p < 0.05 |
| `no clear change` | The runs can't tell this change from noise |
| `too few runs` | No difference these runs could show would reach p < 0.05. Run more, or group by task |
| `can't tell` | Some calls have no price or no usage, so their cost is unknown |

With `can't tell`, `--fail-above` exits 2. Add a missing price with `--prices`. DeepSeek is priced at its peak rate on both sides, whatever the hour. Runs with a failed call are counted per side: a failed call has no usage in the trace but may still be billed (a response cut off at its output limit is), and a failed run usually stops early, so the output notes them and when head has more of them. A change of model is noted as a trade-off: cost alone doesn't show whether the work still gets done.

Runs that failed before any priced call are counted apart, never as $0 runs: a change that makes runs fail early would otherwise look cheaper.

## In CI

```
burnlint diff base/ head/ --fail-above 15
```

Exits 1 when cost per run rose more than 15% and the runs show a rise clearly (one-sided p < 0.05). A rise the runs can't tell from noise passes, with a warning on stderr. From the example above:

```
burnlint: cost per run rose 38.1%, above 15% (one-sided p=0.00013)
```

For a pull request comment, add `-f md`: the verdicts as a table, what each gate decided (passes included), and the per-group table and notes folded into `<details>`. The exit code and the stderr lines stay the same.

```
burnlint diff base/ head/ --fail-above 15 -f md > comment.md
```

In GitHub Actions, the action does this on every pull request: report in the job summary, one comment kept up to date, the job failed when a gate fails. See [github-action.md](github-action.md).

```yaml
- uses: alperbey/burnlint@v0.6.0
  with:
    base: traces/base
    head: traces/head
    fail-above: 15
```

The gate tests for a rise, not for a rise above the threshold: with many runs, a measured 10.5% with a wide spread fails a 10% gate.

How small a rise it sees depends on the runs. At our bench's noise, with 3 runs per task across 3 tasks, a +10% rise is caught 56% of the time, +15% 86%, +20% 98%. Use 5 or more runs per task for 10%.

**Pin the inputs.** Both sides must run the same tasks on the same inputs. An agent that reads a growing repo costs more by itself: when our bench read the live repo, a rerun a day later cost 11% more, and the gate correctly failed. Pinned to a fixed commit, the rerun came out at -0.9% (p = 0.81). Over all 8,000 ways of splitting 18 runs of one setup into two sides, the gate at 10% fired on 0.09% of them.

## Success and cost per successful run

A cheaper run that does the work worse isn't cheaper. burnlint doesn't judge output; your tests or evals do, and `--outcomes <file>` joins their verdicts to cost, on `audit` and `diff`. The file has one JSON object per line:

```
{"run": "71416a2f7d5e9561c2d933c805b5cd61", "pass": true}
{"run": "69227109187db8b6eb5277e875078c69", "pass": false, "score": 0.4, "notes": "..."}
```

`run` is the run's OTLP trace id (hex, or base64 as some exporters write it, padded or not, standard or URL-safe) or its Claude Code session id, or for Codex the session's thread id (the UUID at the end of the rollout file name; a sub-agent counts under its parent's). `pass` is `true` or `false`. Other keys are ignored and never printed. A line that can't be read, or a run listed both as pass and fail, is refused with its line number; a file none of whose ids match a run exits 2 (usually the wrong file or the wrong id).

What counts as a failure is yours to decide, but one rule keeps the numbers honest: **`false` when your agent ran and didn't deliver, for any reason of its own** (a wrong answer, its turn limit, its cost cap, a response cut off at its output limit); **no row only when you couldn't grade it or something outside the agent broke** (a provider outage, a rate limit, the harness). A run with no row is unknown, never a failure. Leaving out the runs that hit their own limits drops the likeliest and often most expensive failures.

`audit` adds a line:

```
  per success  $0.085   17 of 22 runs passed (77.3%) · $1.45 on those 22 ÷ 17 passes, failed runs included · no outcome for 2 of 24
```

Cost per successful run is everything spent on runs with an outcome, passed or failed, divided by the passes: what one success costs you. Every run with an outcome counts, including runs that never got a priced call (they're left out of cost per run, but they are usually failures); when any such run has calls without a price or usage, the figure is marked as a lower bound.

`diff` compares success the way it compares cost: per group, at base's mix of groups, with the same permutation test (on failures instead of dollars), and shows passes per group. Cost per success gets a verdict of its own: the same test, with each run keeping its cost and its outcome together, on the ratio head / base (a side with no passes has an infinite cost per success). The same normal and reread runs as above, with the bench's grades as outcomes (every run passed, so a success costs what a run does):

```
$ burnlint diff normal.jsonl reread.jsonl --group-by bench.task --outcomes outcomes.jsonl
  ...
  cost per run  $0.081 → $0.111   higher, +38% (p<0.001)
                at base's mix of groups · run-to-run noise here: about ±11% · exact test over 8,000 relabelings
  success       100.0% → 100.0%   no change
                passed 9/9 → 9/9 · at base's mix of groups
  per success   $0.081 → $0.111   higher, +38% (p<0.001)
                = spend per run with an outcome $0.081 → $0.111 (+38%) ÷ success 100.0% → 100.0% · failed runs' spend included

  group      side  runs    mean  ...  cache  passed
  review     base     3  $0.133  ...    79%     3/3
             head     3  $0.183  ...    84%     3/3  +38%
  ...
```

If any compared run has no outcome, both the success and the cost-per-success verdicts are `can't tell`; so is cost per success when a run with an outcome has calls with no price or no usage. A failed call whose spend is unknown doesn't stop the verdict: the figures are marked as lower bounds. Cost per success has no CI gate yet; on 8,000 splits of 18 same-setup runs into base and head, its verdict called a change in 4.97% (the test's 5% level, as designed); on 18 and 27 runs that each held one real failure, 4.9% and 5.2%. Failed runs tend to be the expensive ones (both failures there cost 1.4-2.5x their passing pool mates), so where one lands moves both figures: most of those calls came from splits where the failed run was alone in its half of its task, and in about 70% of them cost per run was called too. The line under the verdict splits cost per success into spend per run ÷ success rate; when neither cost per run nor success is a clear change on its own, the verdict says so.

**Few runs can only show a collapse.** Pass/fail carries little information per run. In a single group of 3 runs, no drop is ever clear, not even 3/3 → 0/3. In one group of 5, 5/5 → 1/5 is; 5/5 → 2/5 isn't. Groups add up: 2 tasks × 3 runs show 6/6 → 1/6, 3 tasks × 5 runs show 15/15 → 10/15. These are for the CI gate (one-sided p < 0.05); without `--fail-success-drop`, the verdict is two-sided and needs a little more. The test is much stronger when each input is its own group (`--group-by` with an input id on the root span): it then works like a sign test. Five inputs that flip from pass to fail, with none flipping back, fail the gate (p = 1/32); without the gate, the verdict calls it clear from six.

**CI.** `--fail-success-drop <points>` exits 1 when the success rate fell more than that many percentage points and the runs show a drop clearly (one-sided p < 0.05). A drop the runs can't show prints a warning and passes; a compared run with no outcome exits 2. The gate runs even when cost can't be compared (a head whose runs all failed before a priced call): a clear drop still exits 1. It is separate from `--fail-above`, which stays about cost; with both set, either can fail the build. Without the success gate, a drop in success is still written to stderr, so a green cost check doesn't hide it.

## Exit codes

| Code | When |
|---|---|
| 0 | No gate failed |
| 1 | `--fail-above` or `--fail-success-drop` failed |
| 2 | Nothing to compare, or a gate can't decide (unknown cost or a missing outcome) |
