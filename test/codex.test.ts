import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { looksLikeCodex, readCodex, splitExecOutput } from "../src/adapters/codex.js";
import { audit, loadRuns } from "../src/audit.js";
import { PriceTable } from "../src/pricing.js";
import { jsonl, tmpFile } from "./helpers.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const dir = join(root, "fixtures", "codex");
const file = (thread: string) => join(dir, readdirSync(dir).find((f) => f.includes(thread))!);

// Codex CLI 0.172.0, gpt-5.4-mini (redacted by scripts/redact-codex.mjs). Each
// thread's totals, summed from its token_usage_record lines by a separate
// script when the sessions were captured, and equal to the final
// thread_token_usage in each file (see NOTES.md, 2026-11-29).
const THREADS = {
  a_d: { id: "01a222a0-a674-7b31-a5a4-ee45bfda5205", calls: 3, input: 26_479 + 14_670, cached: 11_776 + 11_776, output: 221 + 49 },
  b: { id: "01a222a1-402a-72c2-87e5-afe236c31c72", calls: 3, input: 37_353, cached: 36_096, output: 359 },
  c_g: { id: "01a222a1-78ee-7b80-b69a-40ec6ea37407", calls: 3, input: 36_395, cached: 23_808, output: 211 },
  e: { id: "01a222a1-c65d-70f0-9c0a-2a1461069aa6", calls: 4, input: 48_532, cached: 35_968, output: 318 },
  e_sub: { id: "01a222a1-d9f2-7810-9058-5a12412bcd85", calls: 2, input: 19_953, cached: 14_592, output: 160 },
  f: { id: "01a226d7-d21e-71c3-b88c-59531111cde0", calls: 2, input: 25_487, cached: 11_776, output: 278 },
};

test("codex: tokens per thread equal the usage records, and cost equals list prices", () => {
  const prices = new PriceTable();
  const r = audit([dir], { prices, rules: false });
  assert.equal(r.runs.length, 6);
  for (const [name, t] of Object.entries(THREADS)) {
    const s = r.runs.find((x) => x.id === t.id);
    assert.ok(s, name);
    assert.equal(s.source, "codex");
    assert.equal(s.pricedCalls, t.calls, name);
    assert.equal(s.promptTokens, t.input, name);
    assert.equal(s.cacheReadTokens, t.cached, name);
    assert.equal(s.outputTokens, t.output, name);
  }
  // gpt-5.4-mini per million: $0.75 uncached input, $0.075 cached, $4.50 output (reasoning included).
  assert.deepEqual(
    [prices.lookup("gpt-5.4-mini")?.input, prices.lookup("gpt-5.4-mini")?.cacheRead, prices.lookup("gpt-5.4-mini")?.output],
    [0.75, 0.075, 4.5],
  );
  const input = 208_869, cached = 145_792, output = 1_596;
  const expected = ((input - cached) * 0.75 + cached * 0.075 + output * 4.5) / 1e6;
  assert.ok(Math.abs(r.totalCostUsd - expected) < 1e-12, `${r.totalCostUsd} != ${expected}`);
});

test("codex: a sub-agent's thread counts in its parent's session; a resume stays one run", () => {
  const r = audit([dir], { rules: false });
  const sub = r.runs.find((x) => x.id === THREADS.e_sub.id)!;
  assert.equal(sub.session, THREADS.e.id);
  assert.ok(sub.agent);
  assert.equal(r.runs.find((x) => x.id === THREADS.e.id)!.agent, undefined);
  assert.equal(r.perRun?.count, 5);
  const resumed = readCodex(file(THREADS.a_d.id))[0]!;
  // Two prompts, a and d (the resume): each one's first call follows human input, nothing else does.
  assert.deepEqual(resumed.turns.map((t) => !!t.humanInputBefore), [true, false, true]);
});

test("codex: a refused call is failed and unpriced; an interrupted turn is noted", () => {
  const c = readCodex(file(THREADS.c_g.id))[0]!;
  assert.equal(c.turns.length, 4);
  const last = c.turns[3]!.call;
  assert.equal(last.failed, true);
  assert.equal(last.tokens, null);
  assert.equal(last.model, "gpt-nonexistent-model");
  assert.ok(c.notes.some((n) => /1 of 4 model call\(s\) failed/.test(n)));
  assert.equal(c.turns[3]!.humanInputBefore, true);

  const f = readCodex(file(THREADS.f.id))[0]!;
  assert.ok(f.notes.some((n) => /interrupted/.test(n)));
  assert.equal(f.turns.length, 2);
  assert.ok(f.turns.every((t) => t.call.tokens && !t.call.failed));

  const r = audit([dir], { rules: false });
  assert.equal(r.runs.find((x) => x.id === THREADS.c_g.id)!.failedCalls, 1);
  assert.equal(r.perRun?.incomplete, 1);
});

test("codex: tools belong to the call that asked for them; exec_command is a shell tool, compared on its output only", () => {
  const b = readCodex(file(THREADS.b.id))[0]!;
  assert.deepEqual(b.turns.map((t) => t.tools.length), [1, 1, 0]);
  const c = readCodex(file(THREADS.c_g.id))[0]!;
  const [r1, r2] = c.turns.flatMap((t) => t.tools);
  assert.equal(r1!.name, "exec_command");
  assert.equal(r1!.kind, "shell");
  assert.equal(r1!.isError, false);
  // Session c read one file twice: the headers differ (chunk id, wall time), the output doesn't.
  assert.equal(r1!.resultKey, r2!.resultKey);
  const e = readCodex(file(THREADS.e.id))[0]!;
  assert.deepEqual(e.turns.flatMap((t) => t.tools.map((x) => x.name)), ["spawn_agent", "spawn_agent", "wait_agent"]);
  assert.ok(e.turns.flatMap((t) => t.tools).every((x) => x.kind === "other" && x.isError === undefined));
});

test("codex: a turn that errors after calls that went through keeps them and adds a failed one", () => {
  const env = (type: string, payload: object) => ({ timestamp: "2026-11-28T14:48:02.000Z", type, payload });
  const usage = { input_tokens: 1000, cached_input_tokens: 0, output_tokens: 10 };
  const f = tmpFile("r.jsonl", jsonl([
    env("session_meta", { session_id: "s", id: "s", cwd: "/w", cli_version: "0.172.0", model_provider: "openai" }),
    env("event_msg", { type: "task_started", turn_id: "t1" }),
    env("turn_context", { turn_id: "t1", model: "gpt-5.4-mini" }),
    env("token_usage_record", { turn_id: "t1", response_id: "resp_1", usage }),
    env("token_usage_record", { turn_id: "t1", response_id: "resp_1", usage }),
    env("token_usage_record", { turn_id: "t1", response_id: "resp_2", usage }),
    env("event_msg", { type: "task_complete", turn_id: "t1", error: { message: "x", codex_error_info: "other" } }),
  ]));
  const run = readCodex(f)[0]!;
  assert.deepEqual(run.turns.map((t) => [t.call.id, !!t.call.failed, t.call.model]), [
    ["resp_1", false, "gpt-5.4-mini"],
    ["resp_2", false, "gpt-5.4-mini"],
    ["t1:failed", true, "gpt-5.4-mini"],
  ]);
  assert.equal(run.turns[0]!.call.tokens?.input, 1000);
});

test("codex: exec output header gives the exit code; output without one is kept whole", () => {
  const out = "Chunk ID: 1a2b\nWall time: 0.0123 seconds\nProcess exited with code 2\nOriginal token count: 5\nOutput:\nno such file\n";
  assert.deepEqual(splitExecOutput(out), { body: "no such file\n", exitCode: 2 });
  assert.deepEqual(splitExecOutput('{"agent_id":"x"}'), { body: '{"agent_id":"x"}', exitCode: null });
});

test("codex: recognized by its first line, and only by it", () => {
  for (const f of readdirSync(dir)) assert.ok(looksLikeCodex(readFileSync(join(dir, f), "utf8")), f);
  for (const other of ["claude-code-session.jsonl", "otel-deepseek-via-openai.json"]) {
    assert.equal(looksLikeCodex(readFileSync(join(root, "fixtures", other), "utf8")), false, other);
  }
  // A first line larger than the sniffed head: cli_version comes before the instructions.
  const meta = { timestamp: "2026-11-28T14:48:02.000Z", ordinal: 0, type: "session_meta", payload: { session_id: "s", id: "s", cwd: "/w", cli_version: "0.172.0", base_instructions: { text: "x".repeat(100_000) } } };
  const big = tmpFile("big.jsonl", jsonl([meta]));
  assert.deepEqual(loadRuns(big), []);
  assert.ok(looksLikeCodex(readFileSync(big, "utf8").slice(0, 65536)));
});

test("codex: outcomes name the session by its root thread id, sub-agent included", () => {
  const outcomes = { file: "o.jsonl", rows: new Map([[THREADS.e.id, true], [THREADS.b.id, false]]) };
  const r = audit([dir], { rules: false, outcomes });
  assert.equal(r.outcomes?.known, 2);
  assert.equal(r.outcomes?.passed, 1);
  const e = r.runs.filter((x) => x.session === THREADS.e.id);
  assert.ok(Math.abs(r.outcomes!.costUsd - [...e, r.runs.find((x) => x.id === THREADS.b.id)!].reduce((s, x) => s + x.costUsd, 0)) < 1e-12);
});

const env = (type: string, payload: object) => ({ timestamp: "2026-11-28T14:48:02.000Z", type, payload });
const usage = { input_tokens: 10_000, cached_input_tokens: 4_000, output_tokens: 100 };

test("codex: a file with no usage records still counts its turns, unpriced, and says why", () => {
  const f = tmpFile("old.jsonl", jsonl([
    env("session_meta", { session_id: "s", id: "s", cwd: "/w", cli_version: "0.9.0", model_provider: "openai" }),
    env("event_msg", { type: "task_started", turn_id: "t1" }),
    env("turn_context", { turn_id: "t1", model: "gpt-5.4-mini" }),
    env("event_msg", { type: "token_count", info: { last_token_usage: usage } }),
    env("event_msg", { type: "task_complete", turn_id: "t1" }),
    env("event_msg", { type: "task_started", turn_id: "t2" }),
    env("event_msg", { type: "turn_aborted", turn_id: "t2" }),
  ]));
  const run = readCodex(f)[0]!;
  assert.deepEqual(run.turns.map((t) => [t.call.id, t.call.tokens]), [["t1:nousage", null], ["t2:nousage", null]]);
  assert.ok(run.notes.some((n) => /no per-call usage records \(Codex CLI 0\.9\.0\): 2 turn\(s\) counted, not priced/.test(n)));
  const r = audit([f], { rules: false });
  assert.equal(r.excludedRuns.unpriced, 1);
  assert.equal(r.totalCostUsd, 0);
});

test("codex: a model run locally is never priced at a vendor's rates", () => {
  const f = tmpFile("local.jsonl", jsonl([
    env("session_meta", { session_id: "s", id: "s", cwd: "/w", cli_version: "0.172.0", model_provider: "ollama" }),
    env("event_msg", { type: "task_started", turn_id: "t1" }),
    env("turn_context", { turn_id: "t1", model: "mistral-small" }),
    env("token_usage_record", { turn_id: "t1", response_id: "r1", usage }),
  ]));
  assert.ok(new PriceTable().lookup("mistral-small"), "the name alone has a vendor price");
  const r = audit([f], { rules: false });
  const s = r.runs[0]!;
  assert.equal(s.pricedCalls, 0);
  assert.deepEqual(s.unpricedModels, []);
  assert.equal(r.excludedRuns.unpriced, 1);
  assert.ok(readCodex(f)[0]!.notes.some((n) => /run locally \(ollama\): not priced/.test(n)));
});

test("codex: usage with no turn_context is noted, not passed off as missing usage", () => {
  const f = tmpFile("nomodel.jsonl", jsonl([
    env("session_meta", { session_id: "s", id: "s", cwd: "/w", cli_version: "0.172.0", model_provider: "openai" }),
    env("event_msg", { type: "task_started", turn_id: "t1" }),
    env("token_usage_record", { turn_id: "t1", response_id: "r1", usage }),
  ]));
  const run = readCodex(f)[0]!;
  assert.ok(run.notes.some((n) => /1 model call\(s\) have no model/.test(n)));
  assert.ok(!run.notes.some((n) => /no usage data/.test(n)));
});
