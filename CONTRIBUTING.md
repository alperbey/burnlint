# Development

```
npm install
npm test
```

Node 20 or later. `npm test` builds and runs the tests against `fixtures/`: real traces with their content removed, each with the script that made it.

- `bench/ai-sdk/` and `bench/openai-agents/`: agents run on real APIs (they need your keys and spend money); a run's capture becomes `ai-sdk-v7-*.jsonl` or `openai-agents-*.jsonl` through `scripts/redact-capture.mjs`.
- `scripts/redact-claude-code.mjs` and `scripts/redact-codex.mjs`: a real Claude Code session log or Codex rollout file, content removed.
- `scripts/redact-opencode.mjs`: sessions of an OpenCode database, content removed. In `fixtures/opencode/`, the one on `cheap-1` had a local stand-in for its model, to check OpenCode's cost against known token counts.
- `scripts/gen-record-fixture.mjs`: `recorded-otel-js-http-json.jsonl`, spans sent through the official OpenTelemetry JS exporter to a running `burnlint record`.
- `scripts/gen-protobuf-fixture.mjs` and `scripts/gen-protobuf-fixture-python.py`: `otel-*-exports.ndjson`, raw protobuf request bodies from the JS and Python exporters.
- `scripts/gen-otel-deepseek-fixture.py`: `otel-deepseek-via-openai.json`, the OpenTelemetry OpenAI instrumentation against a mock of DeepSeek's API.

The generator scripts load OpenTelemetry from the folder you run them in, not from this repo (burnlint has no dependencies): install the versions pinned at the top of each script in a scratch folder and run them from there. Usage is in each script's header.

`fixtures/ai-sdk-v7-*.jsonl` are real runs of `bench/ai-sdk/agent.mjs` (a read-only code-review agent on Claude Sonnet 5.5), captured with `burnlint record` and redacted with `scripts/redact-capture.mjs`: prompts and model output are removed, tool results replaced by filler of the same length (equal where they were equal). `fixtures/openai-agents-*.jsonl` are real runs of `bench/openai-agents/agent.py` (the same agent on the OpenAI Agents SDK, gpt-5.4-mini), redacted the same way. `fixtures/openai-agents-outcomes.jsonl` holds the bench's grades for those runs (the cut-off review run as a failure).

`scripts/gen-otel-deepseek-fixture.py` regenerates the OTel fixture by running the official `opentelemetry-instrumentation-openai-v2` against a local mock DeepSeek server (needs `openai`, `opentelemetry-sdk`, `opentelemetry-instrumentation-openai-v2==2.3b0`, `opentelemetry-exporter-otlp-proto-common`, `wrapt<2`).
