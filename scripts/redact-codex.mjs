// Turns Codex CLI rollout files into fixtures that can be committed:
// everything burnlint reads is kept, everything else is dropped.
//
//   node scripts/redact-codex.mjs <out dir> <rollout.jsonl>...
//
// An allowlist. Kept: the line envelope (timestamp, ordinal, type); from
// session_meta the ids, cwd, cli_version, originator, source, thread_source,
// sub-agent fields and model_provider; turn ids and models; usage records;
// message roles and content provenance; tool call ids and names; task errors'
// `codex_error_info`; abort reasons. Dropped: instructions, message text,
// reasoning, UI items, world state, git, rate limits.
// - Tool arguments keep their keys; `workdir` keeps its path (home folder
//   replaced), every other string becomes keyed filler of the same length,
//   equal where it was equal.
// - Tool output: an exec_command header (chunk id, wall time, exit code,
//   token count) is kept; the output after it becomes filler of the same
//   length, equal for equal outputs. Other outputs are filler throughout.
// The filler is keyed with a random secret per invocation, so a guess at a
// short value can't be checked against it. One secret covers all files given,
// so outputs equal across files stay equal.
//
// Used for fixtures/codex/.

import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, join } from "node:path";

const [outDir, ...files] = process.argv.slice(2);
if (!outDir || !files.length) {
  console.error("usage: node scripts/redact-codex.mjs <out dir> <rollout.jsonl>...");
  process.exit(2);
}

const SECRET = randomBytes(32);
const HOME = homedir();
const USER = userInfo().username;

function filler(text, length = text.length) {
  const seed = createHmac("sha256", SECRET).update(text).digest("hex");
  let s = "";
  while (s.length < length) s += seed;
  return s.slice(0, length);
}
const path = (p) => (typeof p === "string" ? p.split(HOME).join("/home/user").split(USER).join("user") : p);
const pick = (o, keys) => Object.fromEntries(keys.filter((k) => o && o[k] !== undefined).map((k) => [k, o[k]]));

function redactArgs(v, key) {
  if (typeof v === "string") return key === "workdir" ? path(v) : filler(v);
  if (Array.isArray(v)) return v.map((x) => redactArgs(x));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, redactArgs(x, k)]));
  return v;
}

const HEADER = /^(?:[A-Z][\w ]*: .*\n|Process exited with code -?\d+\n)*Output:\n/;
function redactOutput(out) {
  if (typeof out !== "string") return filler(JSON.stringify(out ?? null));
  const m = HEADER.exec(out);
  return m ? m[0] + filler(out.slice(m[0].length)) : filler(out);
}

function redactSource(src) {
  const spawn = src?.subagent?.thread_spawn;
  if (!spawn) return typeof src === "string" ? src : "redacted";
  return { subagent: { thread_spawn: pick(spawn, ["parent_thread_id", "depth", "agent_nickname", "agent_role"]) } };
}

function redactLine(d) {
  const p = d.payload ?? {};
  const env = (payload) => ({ timestamp: d.timestamp, ...(d.ordinal !== undefined ? { ordinal: d.ordinal } : {}), type: d.type, payload });
  switch (d.type) {
    case "session_meta":
      return env({
        ...pick(p, ["session_id", "id", "parent_thread_id", "timestamp"]),
        cwd: path(p.cwd),
        ...pick(p, ["originator", "cli_version"]),
        source: redactSource(p.source),
        ...pick(p, ["thread_source", "agent_nickname", "model_provider"]),
      });
    case "turn_context":
      return env(pick(p, ["turn_id", "root_turn_id", "model", "effort"]));
    case "token_usage_record":
      return env(p);
    case "event_msg":
      switch (p.type) {
        case "task_started":
          return env(pick(p, ["type", "turn_id", "started_at"]));
        case "task_complete":
          return env({ ...pick(p, ["type", "turn_id", "started_at", "completed_at", "duration_ms"]), ...(p.error ? { error: { message: "redacted", ...pick(p.error, ["codex_error_info"]) } } : {}) });
        case "turn_aborted":
          return env(pick(p, ["type", "turn_id", "reason", "started_at", "completed_at", "duration_ms"]));
        case "token_count":
          return env({ type: p.type, info: p.info ?? null });
        default:
          return null;
      }
    case "response_item":
      switch (p.type) {
        case "message": {
          const meta = p.internal_chat_message_metadata_passthrough;
          const items = Array.isArray(meta?.content_item_metadata) ? meta.content_item_metadata : [];
          return env({
            type: p.type,
            role: p.role,
            content: [],
            internal_chat_message_metadata_passthrough: { turn_id: meta?.turn_id, content_item_metadata: items.map((m) => ({ provenance: { type: m?.provenance?.type } })) },
          });
        }
        case "reasoning":
          return env({ type: p.type, id: p.id });
        case "function_call": {
          let args;
          try {
            args = JSON.stringify(redactArgs(JSON.parse(p.arguments)));
          } catch {
            args = filler(String(p.arguments ?? ""));
          }
          return env({ ...pick(p, ["type", "id", "call_id", "name"]), arguments: args, ...pick(p, ["status"]) });
        }
        case "function_call_output":
          return env({ ...pick(p, ["type", "id", "call_id"]), output: redactOutput(p.output) });
        default:
          return null;
      }
    default:
      return null;
  }
}

mkdirSync(outDir, { recursive: true });
for (const file of files) {
  const out = [];
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    const r = redactLine(JSON.parse(raw));
    if (r) out.push(JSON.stringify(r));
  }
  writeFileSync(join(outDir, basename(file)), out.join("\n") + "\n");
}
