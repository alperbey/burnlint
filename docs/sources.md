# Trace sources

What burnlint reads, how, and what each source was checked against.

## Claude Code logs

Read directly. Handled quirks:

- One API response is often written as several lines sharing a message ID with the usage repeated. Usage is counted once.
- Records with zero or null usage (imported history) are unpriced, not free.
- Sub-agent (sidechain) work becomes its own run.

## Codex CLI sessions

Read directly from the rollout files: `burnlint audit` with no path reads `~/.codex/sessions` (or `$CODEX_HOME/sessions`) along with Claude Code's folder; `burnlint audit ~/.codex/sessions` reads Codex alone. Checked against Codex CLI 0.172.0 with gpt-5.4-mini (`fixtures/codex/`): tokens equal Codex's own per-call usage records on every call.

- One model call per `token_usage_record`, counted once per response id; the running totals Codex also writes are never summed. Cached input is priced as cache reads.
- The model comes from each turn's settings, so a session resumed with another model is priced per call.
- A resumed session is appended to its original file and stays one run. A sub-agent has its own file and counts in its parent's session.
- A call the API refused (no usage record, an error on the turn) is unpriced and noted. An interrupted turn is noted too: a call in flight at that moment leaves no record, and may have been billed.
- A file with no `token_usage_record` lines (older Codex versions; not checked on one) still counts its turns, unpriced, with a note. A model run locally (`ollama`, `lmstudio`, `--oss`) is never priced, even when another vendor sells a model of that name.
- Every tool Codex uses on files is a shell command (`exec_command`), and the rules never report shell commands, so Codex sessions get cost per run, `diff` and outcomes but rarely a finding. OpenAI's cache is automatic and reports no writes, so `cache-thrash` can't fire there either.
- With a ChatGPT plan instead of an API key, the dollars are what the same tokens would cost on the API, not what you pay.

## OpenCode sessions

Read from OpenCode's database: `burnlint audit` with no path includes `~/.local/share/opencode/opencode.db` (`$XDG_DATA_HOME` and `$OPENCODE_DB` are followed), opened read-only, so OpenCode can be running. This needs Node 22.13 or newer. On an older Node, save a session with `opencode export <session id> > session.json` and audit that file. Checked against OpenCode 1.19.6 with DeepSeek V4.1 Flash (`fixtures/opencode/`): tokens equal the database's on every call.

- One model call per assistant message. OpenCode keeps reasoning tokens apart from output; they are billed as output and counted there.
- Cost: from a vendor's own API (`deepseek`, `anthropic`, `openai`, ...), the bundled price. Through a gateway (`opencode`, `opencode-go`, `openrouter`, ...), what OpenCode recorded for the call, else the model's list price. OpenCode's free models (`...-free`) cost $0. A provider you set up yourself without prices is unpriced, and noted.
- A sub-agent (`task`) counts in the session that started it.
- A call that failed or was interrupted has no usage: unpriced, and noted.
- The short call OpenCode makes to title a session isn't in its database, so it isn't counted.
- OpenCode versions that kept sessions as separate JSON files (before the database) aren't read.

## OpenTelemetry GenAI (OTLP/JSON)

Accepts a single export request, an array of them, or JSONL with one per line (the OTel Collector file exporter format, and what `burnlint record` writes).

- Model calls: spans with `gen_ai.operation.name` of `chat`, `generate_content`, `text_completion`, or carrying `gen_ai.usage.*`. Parent spans that only sum their children's usage are skipped.
- Tool calls: `execute_tool` spans. Duplicate and reread rules need `gen_ai.tool.call.arguments`, which most instrumentations only record with content capture turned on.
- Provider: read from `gen_ai.provider.name` or the older `gen_ai.system`, then checked against `server.address` and the model name. Calls to DeepSeek, Qwen and others made through an OpenAI-compatible client are reported as `openai` by the instrumentation and get relabeled, so they are priced correctly.
- `gen_ai.usage.input_tokens` is taken as the total prompt; `cache_read` / `cache_creation` input tokens are subtracted when present. DeepSeek's own cache field is read if an instrumentation records it.
- A span with error status and no usage is a failed call: unpriced, and noted, since the provider may still have billed it. A run whose calls all failed is counted apart, not as a $0 run.
- One trace can hold several conversations (a second agent call, a sub-agent). A call whose prompt is much smaller than the previous one (under 80%, and at least 1,024 tokens less) starts a new context, so repeat and cache rules start over there.

## Vercel AI SDK

Checked against AI SDK 7.0.157 with `@ai-sdk/otel` 1.0.157, on real captures (`fixtures/ai-sdk-v7-*.jsonl`).

- The default `OpenTelemetry` integration emits GenAI spans (`invoke_agent`, `chat`, `execute_tool`), read as above, cache reads and writes included.
- `LegacyOpenTelemetry` emits `ai.*` spans: one model call per `ai.generateText.doGenerate` / `ai.streamText.doStream` span (`ai.operationId`), cache reads and writes from `ai.usage.inputTokenDetails`, tool calls from `ai.toolCall` spans. AI SDK 6 and earlier emit this format by default; that has not been checked on a capture yet.
- Retries inside the SDK are one span: an attempt that failed before a retry leaves no trace of its own, so its cost can't be counted.
- Providers checked on real runs: `@ai-sdk/anthropic` 4.0.92, `@ai-sdk/deepseek` 3.0.76 (27 runs, tokens, cache reads and cost equal to DeepSeek's own usage) and `@ai-sdk/google` 4.0.108 (one run so far; thinking tokens count as output).

## OpenAI Agents SDK (via OpenInference)

Checked against `openai-agents` 0.24.0 with `openinference-instrumentation-openai-agents` 2.8.3 and the OpenTelemetry Python SDK 1.45.2, on real runs with gpt-5.4-mini (`fixtures/openai-agents-*.jsonl`): tokens and cost per run equal the SDK's own usage on every run checked.

```
pip install openai-agents openinference-instrumentation-openai-agents \
  opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
```

```python
from openinference.instrumentation.openai_agents import OpenAIAgentsInstrumentor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
OpenAIAgentsInstrumentor().instrument(tracer_provider=provider)
# ... run your agents, then provider.shutdown() so the last spans are sent
```

```
burnlint record -o run.jsonl      # in one terminal
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT=10000 \
  python your_agent.py            # in another
```

- **Raise the attribute limit.** OpenInference writes every message of the conversation into the model span's attributes, and the Python SDK keeps 128 per span by default, dropping the oldest first: the token counts. Past about five calls in a conversation, calls lose their usage. burnlint reports those calls as lost to the limit, not as free, and doesn't price them. `OTEL_SPAN_ATTRIBUTE_COUNT_LIMIT=10000` (or `SpanLimits(max_span_attributes=...)` on the provider) avoids it.
- The instrumentation replaces the SDK's own upload of traces to OpenAI by default, so traces go only where you export them.
- Model calls are `LLM` spans (model `llm.model_name`, provider `llm.system`); tool calls are `TOOL` spans, with their arguments and results. Cache reads come from `llm.token_count.prompt_details.cache_read`.
- OpenAI caches prompts on its own and reports cache reads but not writes. When a prompt prefix changes every call (a timestamp in the instructions), the cache is lost and the run costs more, but no rule reports it yet: `cache-thrash` needs the rewrite. `diff` shows it as a rise with the cache share dropping.
- A call that fails, including a response cut off at its output limit (which OpenAI bills), carries no usage in the trace: it is noted, left unpriced, and the run's cost is a lower bound.
- The trace holds the full prompts and tool results (the recorder writes them to a file only your user can read). burnlint never prints them.
