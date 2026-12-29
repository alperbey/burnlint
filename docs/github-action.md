# GitHub Action

The action runs `burnlint diff` on a pull request, adds the report to the job summary, posts it as a comment (and updates that one comment on later pushes), and fails the job when a gate fails:

```yaml
on: pull_request
permissions:
  contents: read
  pull-requests: write   # for the comment
jobs:
  agent-cost:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v5
      # Run the same tasks on the same inputs before and after the change, saving traces:
      # your harness with an OTLP file exporter, or under `npx burnlint record -o <file>`.
      - run: ./run-agent-tasks.sh base traces/base && ./run-agent-tasks.sh head traces/head
      - uses: alperbey/burnlint@v0.5.0
        with:
          base: traces/base
          head: traces/head
          fail-above: 15
          group-by: task.id
          # outcomes: outcomes.jsonl
          # fail-success-drop: 10
```

Inputs: `base` and `head` (required), `fail-above`, `outcomes`, `fail-success-drop`, `group-by` and `prices` as for the CLI, `comment` (`true` by default), `version` (the burnlint release to run, by default the one the action is tagged with). Outputs: `exit-code` and `report`, the path of the Markdown. A pull request from a fork gets a read-only token, so the comment is skipped with a warning; the job summary still has the report. The action needs Node 20 or later on the runner (GitHub's hosted runners have it).

How the comparison and the gates work: [diff.md](diff.md).
