// Reads OpenCode sessions: its SQLite database (~/.local/share/opencode/opencode.db)
// or the JSON of one session from `opencode export <session id>`.
//
// Format notes, from real sessions (OpenCode 1.19.6, DeepSeek V4.1 Flash,
// 2026-12-29):
// - Database: `session` (id, parent_id, directory), `message` and `part`, the
//   last two with a JSON `data` column. An export holds the same objects as
//   {info, messages: [{info, parts}]}.
// - One assistant message per model call, with `providerID`, `modelID`,
//   `tokens` and `cost`. `tokens.input` excludes cache reads and writes;
//   `tokens.output` excludes `tokens.reasoning`, which is billed as output:
//   total = input + output + reasoning + cache.read + cache.write.
// - `cost` is OpenCode's own estimate from the provider's prices, 0 when it has
//   none (and on free models). Checked against known token counts.
// - A sub-agent (the `task` tool) is a session of its own with `parent_id`.
// - Tool parts carry the call and its result: tool, callID, state {status,
//   input, output}. `read` lists lines as `N: text` inside <content>.
// - Compaction: a user message with a `compaction` part, then an assistant
//   message with `summary: true`; the calls after it see only the summary.
// - A failed call is an assistant message with `error` and zero tokens.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import type { ModelCall, Run, Tokens, ToolCall, Turn } from "../model.js";
import { emptyTokens } from "../model.js";
import { LOCAL_PROVIDERS } from "../pricing.js";
import { classifyTool, contentKey, estimateTokens, lineKeys, stableKey } from "../tools.js";

type Obj = Record<string, unknown>;

interface Session {
  id: string;
  parent?: string;
  directory?: string;
  /** In order. `parts`: tool and compaction parts; others may be left out. */
  messages: Array<{ info: Obj; parts: Obj[] }>;
}

/** OpenCode's ids for a vendor's own API, as burnlint names the vendor. */
const VENDORS: Record<string, string> = {
  anthropic: "anthropic",
  openai: "openai",
  google: "gcp.gemini",
  "google-vertex": "gcp.vertex_ai",
  "google-vertex-anthropic": "gcp.vertex_ai",
  "amazon-bedrock": "aws.bedrock",
  azure: "azure",
  deepseek: "deepseek",
  xai: "x_ai",
  mistral: "mistral_ai",
  moonshotai: "moonshot_ai",
  zai: "zai",
  alibaba: "qwen",
};

/** Services that resell the vendors' models: a model's list price is a fair stand-in when OpenCode has no price. */
const GATEWAYS = new Set(["opencode", "opencode-go", "openrouter", "github-copilot", "vercel"]);

export const isSqlite = (head: string) => head.startsWith("SQLite format 3\u0000");

/** An export is pretty-printed JSON that starts with the session's info. */
export function looksLikeOpenCodeExport(head: string): boolean {
  return /^\s*\{\s*"info"\s*:\s*\{\s*"id"\s*:\s*"ses_/.test(head);
}

export function readOpenCodeExport(file: string): Run[] {
  const d = JSON.parse(readFileSync(file, "utf8")) as { info?: Obj; messages?: unknown };
  const id = str(d.info?.id);
  if (!id) return [];
  const messages = (Array.isArray(d.messages) ? d.messages : []).flatMap((m) => {
    const { info, parts } = (m ?? {}) as { info?: Obj; parts?: unknown };
    return info ? [{ info, parts: (Array.isArray(parts) ? parts : []) as Obj[] }] : [];
  });
  return toRuns([{ id, parent: str(d.info!.parentID), directory: str(d.info!.directory), messages }], file);
}

/** null when the database isn't OpenCode's. Opened read-only; OpenCode may be running. */
export function readOpenCodeDb(file: string): Run[] | null {
  const sqlite = loadSqlite();
  if (!sqlite)
    throw new Error(
      `OpenCode's database needs Node 22.13 or newer, this is ${process.version}; or save one session with "opencode export <session id> > session.json"`,
    );
  const db = new sqlite.DatabaseSync(file, { readOnly: true });
  try {
    const tables = new Set(db.prepare("select name from sqlite_master where type = 'table'").all().map((r) => r.name));
    if (!["session", "message", "part"].every((t) => tables.has(t))) return null;
    // Only what the reader uses leaves the database: no message text.
    const messages = db.prepare("select id, data from message where session_id = ? order by time_created, id");
    const parts = db.prepare(
      "select message_id, data from part where session_id = ? and json_extract(data, '$.type') in ('tool', 'compaction') order by id",
    );
    // One read transaction: a session being written stays consistent.
    db.exec("begin");
    const sessions = db
      .prepare("select id, parent_id, directory from session order by time_created, id")
      .all()
      .map((s): Session => {
        const byMessage = new Map<unknown, Obj[]>();
        for (const p of parts.all(s.id!)) {
          if (!byMessage.has(p.message_id)) byMessage.set(p.message_id, []);
          byMessage.get(p.message_id)!.push(JSON.parse(String(p.data)) as Obj);
        }
        return {
          id: String(s.id),
          parent: str(s.parent_id),
          directory: str(s.directory),
          messages: messages.all(s.id!).map((m) => ({ info: { ...(JSON.parse(String(m.data)) as Obj), id: m.id }, parts: byMessage.get(m.id) ?? [] })),
        };
      });
    return toRuns(sessions, file);
  } finally {
    db.close();
  }
}

/** node:sqlite, without the "experimental" warning Node prints when it loads. undefined where it doesn't exist. */
function loadSqlite(): typeof import("node:sqlite") | undefined {
  const emit = process.emitWarning;
  process.emitWarning = (() => {}) as typeof process.emitWarning;
  try {
    return process.getBuiltinModule?.("node:sqlite");
  } catch {
    return undefined;
  } finally {
    process.emitWarning = emit;
  }
}

function toRuns(sessions: Session[], file: string): Run[] {
  const parentOf = new Map(sessions.map((s) => [s.id, s.parent]));
  /** The session a person started: a sub-agent may start its own. */
  const root = (id: string) => {
    const seen = new Set<string>();
    let at = id;
    for (let up = parentOf.get(at); up && !seen.has(up); up = parentOf.get(at)) seen.add((at = up));
    return at;
  };
  return sessions.map((s) => toRun(s, root(s.id), file)).filter((r) => r.turns.length);
}

function toRun(s: Session, session: string, file: string): Run {
  const turns: Turn[] = [];
  let humanPending = false;
  let compacted = false;
  let failed = 0;
  let noUsage = 0;
  let agent: string | undefined;
  const noPrice = new Set<string>();

  for (const { info, parts } of s.messages) {
    if (info.role === "user") {
      if (parts.some((p) => p.type === "compaction")) compacted = true;
      else humanPending = true;
      continue;
    }
    if (info.role !== "assistant") continue;
    const tokens = parseTokens(info.tokens);
    const isFailed = !tokens && !!info.error;
    if (isFailed) failed++;
    else if (!tokens) noUsage++;
    const call: ModelCall = {
      id: str(info.id) ?? `${s.id}:${turns.length}`,
      ts: time(info),
      model: str(info.modelID),
      ...providerAndCost(info),
      tokens,
      failed: isFailed || undefined,
    };
    if (tokens && call.reportedCostUsd === null) noPrice.add(call.provider);
    turns.push({
      index: turns.length,
      humanInputBefore: humanPending || undefined,
      contextReplacedBefore: compacted || undefined,
      call,
      tools: parts.filter((p) => p.type === "tool").map((p, i) => toTool(p, `${call.id}:${i}`, call.ts)),
    });
    humanPending = false;
    // The summary is asked for with a prompt of its own, and what follows starts from the summary: two resets.
    compacted = info.summary === true;
    if (!compacted) agent ??= str(info.agent);
  }

  const notes: string[] = [];
  if (noUsage) notes.push(`${noUsage} of ${turns.length} model call(s) have no usage data (not priced)`);
  if (failed) notes.push(`${failed} of ${turns.length} model call(s) failed or were interrupted (not priced)`);
  for (const p of noPrice) notes.push(`OpenCode has no price for provider ${p}: its calls are not priced (add the model with --prices)`);

  const run: Run = { id: s.id, source: "opencode", file, agent: s.parent ? agent ?? "sub-agent" : undefined, session, turns, notes };
  if (s.parent && session === s.id) run.session = s.parent; // an export of a sub-agent alone
  if (s.directory) run.project = basename(s.directory.replace(/[\\/]+$/, "")) || s.directory;
  return run;
}

function providerAndCost(info: Obj): Pick<ModelCall, "provider" | "providerSource" | "reportedCostUsd"> {
  const id = str(info.providerID)?.toLowerCase();
  if (!id) return { provider: "unknown", providerSource: "unknown" };
  const provider = VENDORS[id] ?? id;
  const cost = typeof info.cost === "number" && info.cost > 0 ? info.cost : undefined;
  let reportedCostUsd: number | null | undefined = cost;
  if (cost === undefined && !VENDORS[id]) {
    if (id === "opencode" && /-free$/.test(str(info.modelID) ?? "")) reportedCostUsd = 0;
    // A provider the user set up: what it charges isn't known, and the model's name doesn't say.
    else if (!GATEWAYS.has(id) && !LOCAL_PROVIDERS.has(id)) reportedCostUsd = null;
  }
  return { provider, providerSource: "reported", ...(reportedCostUsd !== undefined ? { reportedCostUsd } : {}) };
}

function toTool(p: Obj, fallbackId: string, callTs: string | undefined): ToolCall {
  const state = (p.state ?? {}) as Obj;
  const name = str(p.tool) ?? "unknown";
  const input = state.input;
  const { kind, target } = classifyTool(name, input);
  const start = (state.time as Obj | undefined)?.start;
  const tool: ToolCall = {
    id: str(p.callID) ?? fallbackId,
    ts: iso(start) ?? callTs,
    name,
    input,
    inputKey: input === undefined ? undefined : stableKey(input),
    kind,
    target,
  };
  if (state.status === "error") tool.isError = true;
  if (state.status === "completed" && typeof state.output === "string") {
    tool.isError = false;
    tool.resultTokens = estimateTokens(state.output);
    tool.resultKey = contentKey(state.output);
    if (kind === "read") tool.lineKeys = readLines(state.output);
  }
  return tool;
}

/** `read` output: "<content>\n1: first\n2: second\n\n(End of file ...)". */
function readLines(output: string): Map<number, string> | undefined {
  const at = output.indexOf("<content>\n");
  return at < 0 ? undefined : lineKeys(output.slice(at + "<content>\n".length).replace(/^(\d+): /gm, "$1\t"));
}

/** null when the call carries no usage (failed, interrupted or still running: all zeros). */
function parseTokens(v: unknown): Tokens | null {
  if (!v || typeof v !== "object") return null;
  const u = v as Obj;
  const cache = (u.cache ?? {}) as Obj;
  const t = emptyTokens();
  const output = num(u.output);
  t.input = num(u.input);
  t.reasoning = num(u.reasoning);
  t.output = output == null ? null : output + (t.reasoning ?? 0);
  t.cacheRead = num(cache.read);
  t.cacheWriteOther = num(cache.write);
  t.cacheKnown = t.cacheRead != null;
  return (t.input ?? 0) + (t.output ?? 0) + (t.cacheRead ?? 0) + (t.cacheWriteOther ?? 0) === 0 ? null : t;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const iso = (ms: unknown) => (typeof ms === "number" && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : undefined);
const time = (info: Obj) => iso((info.time as Obj | undefined)?.created);
