# Recording a running agent: `burnlint record`

`burnlint record` is a local OTLP/HTTP receiver. It saves the traces an agent exports so they can be audited, without a collector or a tracing backend.

```
burnlint record -o run.jsonl
```

In another terminal, run the agent with its OpenTelemetry export pointed at the recorder:

```
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf \
  your-agent ...
```

Stop the recorder with Ctrl-C, then `burnlint audit run.jsonl`.

- **OTLP/HTTP, protobuf or JSON**, gzip-compressed or not. gRPC is not supported: an agent that defaults to it (many Python setups do) needs `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf` or `http/json`. The protobuf decoder is part of burnlint (no dependency), checked against the OpenTelemetry JS exporters: a protobuf export decodes to what the JSON exporter sends for the same spans. An export that can't be read is refused with an error the agent's SDK reports, and counted in the summary; nothing is dropped silently.
- It listens on `127.0.0.1` only (port 4318, change with `--port`) and forwards nothing.
- Each trace export becomes one line of the output file: JSON as received, protobuf converted to the same OTLP/JSON form. Recording to an existing trace file appends to it.
- The file holds whatever the agent exports. With content capture turned on in the agent that includes prompts and tool results, so it is created readable by your user only (mode 0600). burnlint never prints that content.
- Only traces are kept. Log and metric exports are accepted and discarded, and the summary says how many.
- The agent still has to have telemetry switched on. How to do that differs per agent and is not something `record` can do for it.
