// Reads Codex CLI rollout files (~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<thread id>.jsonl).
//
// Format notes, from real files (Codex CLI 0.172.0, gpt-5.4-mini, 2026-11-28/29):
// - Every line is {timestamp, ordinal, type, payload}. The first is
//   `session_meta`: the thread id, the session id (a sub-agent's is its
//   parent's thread id), cwd, cli_version, model_provider.
// - One file per thread. A sub-agent gets its own file; a resume appends to
//   the same file, so one file can hold several turns days apart.
// - A model call's response items (reasoning, message, function_call) come
//   first, then one `token_usage_record` for it: `usage` is that call, keyed
//   by `response_id`; `turn_token_usage` and `thread_token_usage` are running
//   totals and are never summed. `event_msg/token_count` repeats the same
//   numbers and is not read.
// - `usage.input_tokens` includes `cached_input_tokens`; `output_tokens`
//   includes `reasoning_output_tokens`. `cache_write_input_tokens` was 0 on
//   every call (OpenAI's cache is automatic).
// - The model is in the turn's `turn_context`, joined by turn_id.
// - Tools: `function_call` (call_id, name, arguments as a JSON string) and
//   `function_call_output` (call_id, output text). Everything the agent does
//   to files goes through the shell tool `exec_command`; its output starts
//   with a header (Chunk ID, Wall time, exit code, token count) that differs
//   between identical runs, then `Output:` and the command's output.
// - Human input: a `user` message whose content provenance is `user`.
//   Messages the harness injects carry `harness` or `tool`.
// - A failed call (model refused) is a `task_complete` with `error` and no
//   usage record. An interrupted turn ends with `turn_aborted` instead; a call
//   in flight at that moment leaves no record.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ModelCall, Run, Tokens, ToolCall, Turn } from "../model.js";
import { emptyTokens } from "../model.js";
import { LOCAL_PROVIDERS, resolveProvider } from "../pricing.js";
import { classifyTool, contentKey, estimateTokens, stableKey } from "../tools.js";

interface Line {
  timestamp?: string;
  type?: string;
  payload?: Record<string, unknown>;
}

/**
 * The first line of a rollout is `session_meta`. It can be larger than the
 * sniffed head (it carries the base instructions), so this checks the
 * envelope and `cli_version`, which Codex writes before the instructions.
 */
export function looksLikeCodex(head: string): boolean {
  if (!/^\{"timestamp":"[^"]*",("ordinal":\d+,)?"type":"session_meta","payload":\{/.test(head)) return false;
  const firstLine = head.split("\n", 1)[0]!;
  return /"cli_version":"[^"]+"/.test(firstLine);
}

export function readCodex(file: string): Run[] {
  const lines: Line[] = [];
  let bad = 0;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    if (!raw.trim()) continue;
    try {
      lines.push(JSON.parse(raw) as Line);
    } catch {
      bad++;
    }
  }
  const meta = lines.find((l) => l.type === "session_meta")?.payload;
  if (!meta) return [];
  const threadId = str(meta.id) ?? basename(file, ".jsonl");
  const providerId = str(meta.model_provider);
  // Codex's ids for a model run locally: the call keeps that provider (never relabeled from the model name), so it isn't priced.
  const local = !!providerId && LOCAL_PROVIDERS.has(providerId);
  // Seen on 0.172.0. A file without any (older versions, unverified) still counts its turns, unpriced.
  const hasUsageRecords = lines.some((l) => l.type === "token_usage_record");

  const modelOfTurn = new Map<string, string>();
  for (const l of lines) {
    if (l.type !== "turn_context") continue;
    const turnId = str(l.payload?.turn_id);
    const model = str(l.payload?.model);
    if (turnId && model) modelOfTurn.set(turnId, model);
  }

  const turns: Turn[] = [];
  const toolsById = new Map<string, ToolCall>();
  const seenResponses = new Set<string>();
  /** Tools the model asked for since the last usage record: they belong to the next call. */
  let pendingTools: ToolCall[] = [];
  let humanPending = false;
  let currentTurn: string | undefined;
  let failed = 0;
  let interrupted = 0;
  let callsThisTurn = 0;

  const addCall = (id: string, ts: string | undefined, turnId: string | undefined, tokens: Tokens | null, isFailed = false) => {
    const model = turnId ? modelOfTurn.get(turnId) : undefined;
    const prov = local ? { provider: providerId!.toLowerCase(), source: "reported" as const, reported: undefined } : resolveProvider({ model });
    const call: ModelCall = { id, ts, model, provider: prov.provider, providerSource: prov.source, tokens, failed: isFailed || undefined };
    if (prov.reported) call.reportedProvider = prov.reported;
    turns.push({ index: turns.length, humanInputBefore: humanPending || undefined, call, tools: pendingTools });
    humanPending = false;
    pendingTools = [];
    callsThisTurn++;
  };
  /** Without usage records, a turn that ended is one call of unknown usage. */
  const endTurn = (turnId: string | undefined, ts: string | undefined) => {
    if (!hasUsageRecords && callsThisTurn === 0) addCall(`${turnId ?? threadId}:nousage`, ts, turnId, null);
  };

  for (const l of lines) {
    const p = l.payload ?? {};
    const kind = l.type === "response_item" || l.type === "event_msg" ? `${l.type}/${str(p.type) ?? ""}` : l.type;
    switch (kind) {
      case "event_msg/task_started":
        currentTurn = str(p.turn_id);
        callsThisTurn = 0;
        break;
      case "response_item/message":
        if (p.role === "user" && provenances(p).includes("user")) humanPending = true;
        break;
      case "response_item/function_call": {
        const name = str(p.name) ?? "unknown";
        const input = parseArgs(p.arguments);
        const { kind: toolKind, target } = classifyTool(name, input);
        const id = str(p.call_id) ?? str(p.id) ?? `${threadId}:tool${toolsById.size}`;
        if (toolsById.has(id)) break;
        const tool: ToolCall = { id, ts: l.timestamp, name, input, inputKey: input === undefined ? undefined : stableKey(input), kind: toolKind, target };
        toolsById.set(id, tool);
        pendingTools.push(tool);
        break;
      }
      case "response_item/function_call_output": {
        const tool = toolsById.get(str(p.call_id) ?? "");
        const out = p.output;
        if (!tool || typeof out !== "string") break;
        const { body, exitCode } = splitExecOutput(out);
        tool.resultTokens = estimateTokens(out);
        tool.resultKey = contentKey(body);
        if (exitCode != null) tool.isError = exitCode !== 0;
        break;
      }
      case "token_usage_record": {
        const responseId = str(p.response_id) ?? `${threadId}:call${turns.length}`;
        if (seenResponses.has(responseId)) break;
        seenResponses.add(responseId);
        const turnId = str(p.turn_id) ?? currentTurn;
        addCall(responseId, l.timestamp, turnId, parseUsage(p.usage as Record<string, unknown> | undefined));
        break;
      }
      case "event_msg/task_complete":
        // A refused or broken call (unknown model, auth, quota, a dropped stream) ends the turn with an
        // error and no usage record, after any calls that went through.
        if (p.error && typeof p.error === "object") {
          failed++;
          addCall(`${str(p.turn_id) ?? currentTurn ?? threadId}:failed`, l.timestamp, str(p.turn_id) ?? currentTurn, null, true);
        } else endTurn(str(p.turn_id) ?? currentTurn, l.timestamp);
        break;
      case "event_msg/turn_aborted":
        interrupted++;
        endTurn(str(p.turn_id) ?? currentTurn, l.timestamp);
        break;
    }
  }

  const notes: string[] = [];
  const noUsage = turns.filter((t) => !t.call.tokens && !t.call.failed).length;
  if (!hasUsageRecords && noUsage)
    notes.push(`no per-call usage records (Codex CLI ${str(meta.cli_version) ?? "?"}): ${noUsage} turn(s) counted, not priced`);
  else if (noUsage) notes.push(`${noUsage} of ${turns.length} model call(s) have no usage data (not priced)`);
  const noModel = turns.filter((t) => t.call.tokens && !t.call.model).length;
  if (noModel) notes.push(`${noModel} model call(s) have no model (no turn_context for their turn): not priced`);
  if (local) notes.push(`model run locally (${providerId}): not priced`);
  if (failed) notes.push(`${failed} of ${turns.length} model call(s) failed: the turn ended with an error and no usage record (not priced)`);
  if (interrupted) notes.push(`${interrupted} turn(s) interrupted: a call in flight at that moment isn't in the log, and may have been billed`);
  if (bad) notes.push(`${bad} unparseable line(s) skipped`);

  const sub = str(meta.thread_source) === "subagent" || !!(meta.source && typeof meta.source === "object");
  const run: Run = {
    id: threadId,
    source: "codex",
    file,
    agent: sub ? str(meta.agent_nickname) ?? "sub-agent" : undefined,
    session: str(meta.session_id) ?? threadId,
    turns,
    notes,
  };
  const cwd = str(meta.cwd);
  if (cwd) run.project = basename(cwd.replace(/[\\/]+$/, "")) || cwd;
  return turns.length ? [run] : [];
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Provenance types of a message's content items: `user` for a person, `harness` or `tool` for injected text. */
function provenances(p: Record<string, unknown>): string[] {
  const meta = p.internal_chat_message_metadata_passthrough as Record<string, unknown> | undefined;
  const items = Array.isArray(meta?.content_item_metadata) ? (meta.content_item_metadata as unknown[]) : [];
  return items.map((m) => str((m as { provenance?: { type?: unknown } } | null)?.provenance?.type) ?? "");
}

function parseArgs(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

/**
 * exec_command output: a header (Chunk ID and Wall time change between
 * identical runs), then "Output:" and the command's output. The body is what
 * repeats compare; the exit code is only in the header.
 */
export function splitExecOutput(out: string): { body: string; exitCode: number | null } {
  const m = /^(?:[A-Z][\w ]*: .*\n|Process exited with code -?\d+\n)*Output:\n/.exec(out);
  if (!m) return { body: out, exitCode: null };
  const code = /^Process exited with code (-?\d+)$/m.exec(m[0]);
  return { body: out.slice(m[0].length), exitCode: code ? Number(code[1]) : null };
}

/** Codex usage object -> Tokens. input_tokens includes cache reads (and writes, if any). null with no usage at all. */
export function parseUsage(u: Record<string, unknown> | undefined): Tokens | null {
  if (!u) return null;
  const input = num(u.input_tokens);
  const cached = num(u.cached_input_tokens);
  const written = num(u.cache_write_input_tokens);
  const t = emptyTokens();
  t.input = input == null ? null : Math.max(0, input - (cached ?? 0) - (written ?? 0));
  t.cacheRead = cached;
  t.cacheWriteOther = written;
  t.output = num(u.output_tokens);
  t.reasoning = num(u.reasoning_output_tokens);
  t.cacheKnown = cached != null;
  if ((input ?? 0) + (t.output ?? 0) === 0) return null;
  return t;
}
