import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { audit, loadRuns } from "../src/audit.js";
import { PriceTable } from "../src/pricing.js";
import { cacheThrash } from "../src/rules/cache-thrash.js";
import { defaultConfig } from "../src/rules/types.js";
import { tmpFile } from "./helpers.js";

const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "fixtures", "opencode");
const file = (id: string) => join(dir, `${id}.json`);
const sqlite = process.getBuiltinModule?.("node:sqlite");

// OpenCode 1.19.6, DeepSeek V4.1 Flash (free) through OpenCode's gateway, 2026-12-29
// (redacted by scripts/redact-opencode.mjs). Totals summed from the database with SQL.
const FIX = { id: "ses_d3eaa92b2ffeCTD1ZVeN3cLF6A", calls: 5, input: 7367, output: 414, reasoning: 50, cached: 35_328 };
const PARENT = { id: "ses_d3eaa92b3ffeP8jyolJAIS4wKX", calls: 2, input: 6332, output: 138, reasoning: 29, cached: 9728 };
const SUB = { id: "ses_d3eaa85d9ffeSAJ7OJiXV0T3Yd", calls: 3, input: 4383, output: 180, reasoning: 62, cached: 7168 };
const LONG = { id: "ses_d3ea7f916ffeGYh63NvlN9Nkep", calls: 6, input: 14_044, output: 455, reasoning: 170, cached: 27_520 };
/** Its model was a local stand-in answering with known counts: 10,000 prompt (4,000 cached), 500 output (200 reasoning). */
const PRICED = "ses_d3ea736efffeyDUmTvC0cXBG7Z";
const FAILED = "ses_d3ea76ab9ffenLoGlZsnY0gziv";

test("opencode: tokens equal the database's, reasoning counted as output", () => {
  const r = audit([dir], { rules: false });
  assert.equal(r.runs.length, 6);
  for (const t of [FIX, PARENT, SUB, LONG]) {
    const s = r.runs.find((x) => x.id === t.id)!;
    assert.deepEqual(
      [s.source, s.calls, s.promptTokens, s.cacheReadTokens, s.outputTokens],
      ["opencode", t.calls, t.input + t.cached, t.cached, t.output + t.reasoning],
    );
  }
});

test("opencode: each call's parts add up to the total OpenCode recorded", () => {
  for (const f of readdirSync(dir)) {
    const raw = JSON.parse(readFileSync(join(dir, f), "utf8")) as { messages: Array<{ info: { id: string; tokens?: { total?: number } } }> };
    for (const t of loadRuns(join(dir, f))![0]!.turns) {
      const total = raw.messages.find((m) => m.info.id === t.call.id)!.info.tokens!.total;
      const k = t.call.tokens;
      if (total === undefined) assert.equal(k, null);
      else assert.equal(k!.input! + k!.output! + k!.cacheRead! + k!.cacheWriteOther!, total);
    }
  }
});

test("opencode: a gateway's calls cost what OpenCode says, a free model nothing, a failed call is unknown", () => {
  const cost = (id: string, prices?: PriceTable) => audit([file(id)], { prices, rules: false }).runs[0]!;
  // $0.12 / $0.0024 / $0.48 per million, set in OpenCode's config for that model.
  assert.ok(Math.abs(cost(PRICED).costUsd - (6000 * 0.12 + 4000 * 0.0024 + 500 * 0.48) / 1e6) < 1e-12);
  assert.deepEqual([cost(FIX.id).costUsd, cost(FIX.id).pricedCalls], [0, 5]);
  assert.deepEqual([cost(FAILED).pricedCalls, cost(FAILED).failedCalls], [0, 1]);
  // The user's own price wins over both.
  const own = new PriceTable({ "cheap-1": { input: 1, output: 0, cacheRead: 0 }, "deepseek-v4.1-flash-free": { input: 1, output: 0, cacheRead: 0 } });
  assert.ok(Math.abs(cost(PRICED, own).costUsd - 0.006) < 1e-12);
  assert.ok(Math.abs(cost(FIX.id, own).costUsd - FIX.input / 1e6) < 1e-12);
});

/** An export with one call, changed. */
function oneCall(info: object): string {
  const d = JSON.parse(readFileSync(file(PRICED), "utf8")) as { messages: Array<{ info: { role: string } }> };
  Object.assign(d.messages.find((m) => m.info.role === "assistant")!.info, info);
  return tmpFile("s.json", JSON.stringify(d));
}

test("opencode: list price from a vendor or a known gateway, none from a provider of the user's own", () => {
  const cost = (info: object) => audit([oneCall(info)], { rules: false }).runs[0]!;
  const list = (6000 * 3 + 4000 * 0.3 + 500 * 15) / 1e6; // claude-sonnet-4-5
  const model = { modelID: "claude-sonnet-4-5", cost: 0 };
  assert.ok(Math.abs(cost({ ...model, providerID: "anthropic" }).costUsd - list) < 1e-12);
  assert.ok(Math.abs(cost({ ...model, providerID: "openrouter" }).costUsd - list) < 1e-12);
  const mine = cost({ ...model, providerID: "my-proxy" });
  assert.equal(mine.pricedCalls, 0);
  assert.match(mine.notes.join(), /no price for provider my-proxy/);
  assert.equal(cost({ ...model, providerID: "ollama" }).pricedCalls, 0);
  // The vendor's own API: the bundled price, not OpenCode's estimate. A model without one: the estimate.
  assert.ok(Math.abs(cost({ ...model, providerID: "anthropic", cost: 9 }).costUsd - list) < 1e-12);
  assert.equal(cost({ modelID: "not-in-the-table", providerID: "anthropic", cost: 9 }).costUsd, 9);
});

test("opencode: a sub-agent counts in the session that started it", () => {
  const r = audit([file(PARENT.id), file(SUB.id)], { rules: false });
  assert.equal(r.perRun?.count, 1);
  const sub = r.runs.find((x) => x.id === SUB.id)!;
  assert.deepEqual([sub.session, sub.agent, sub.project], [PARENT.id, "explore", "work2"]);
  assert.equal(r.runs.find((x) => x.id === PARENT.id)!.agent, undefined);
});

test("opencode: prompts, compaction and tool results", () => {
  const long = loadRuns(file(LONG.id))![0]!;
  assert.deepEqual(long.turns.map((t) => !!t.humanInputBefore), [true, false, false, true, false, true]);
  // Call 4 writes the summary with a prompt of its own, call 5 starts from the summary.
  assert.deepEqual(long.turns.map((t) => !!t.contextReplacedBefore), [false, false, false, false, true, true]);
  const fix = loadRuns(file(FIX.id))![0]!;
  const tools = fix.turns.flatMap((t) => t.tools);
  assert.deepEqual(tools.map((t) => [t.name, t.kind]), [
    ["bash", "shell"], ["glob", "other"], ["read", "read"], ["read", "read"], ["read", "read"], ["edit", "write"], ["bash", "shell"],
  ]);
  assert.equal(tools[2]!.target, "/home/user/work/cart.js");
  assert.equal(tools[2]!.lineKeys?.size, 5);
});

test("opencode: a file read twice is found; a compaction isn't a lost cache", () => {
  const r = audit([dir]);
  assert.deepEqual(r.findings.map((f) => [f.rule, f.runId, f.costUsd]), [["reread-unchanged", LONG.id, 0]]);
  // The same session on Claude, writing its cache: the summary call reads none of it, by design.
  const long = loadRuns(file(LONG.id))![0]!;
  for (const t of long.turns) {
    Object.assign(t.call, { model: "claude-sonnet-4-5", provider: "anthropic", reportedCostUsd: undefined });
    Object.assign(t.call.tokens!, { cacheWriteOther: t.call.tokens!.input, input: 0 });
  }
  const at = cacheThrash.check(long, { prices: new PriceTable(), config: defaultConfig }).flatMap((f) => f.turns);
  assert.ok(!at.includes(4) && !at.includes(5), at.join());
});

test("opencode: the database reads the same as the exports", { skip: !sqlite && "no node:sqlite" }, () => {
  const path = tmpFile("opencode.db", "");
  const db = new sqlite!.DatabaseSync(path);
  // The columns the reader uses, as OpenCode 1.19.6 declares them.
  db.exec(`create table session (id text primary key, parent_id text, directory text not null, time_created integer not null);
    create table message (id text primary key, session_id text not null, time_created integer not null, data text not null);
    create table part (id text primary key, message_id text not null, session_id text not null, data text not null);`);
  for (const f of readdirSync(dir)) {
    const { info, messages } = JSON.parse(readFileSync(join(dir, f), "utf8"));
    db.prepare("insert into session values (?, ?, ?, ?)").run(info.id, info.parentID ?? null, info.directory, messages[0].info.time.created);
    messages.forEach(({ info: { id, sessionID, ...data }, parts }: any) => {
      db.prepare("insert into message values (?, ?, ?, ?)").run(id, sessionID, data.time.created, JSON.stringify(data));
      parts.forEach((p: object, i: number) => db.prepare("insert into part values (?, ?, ?, ?)").run(`${id}_${i}`, id, sessionID, JSON.stringify(p)));
    });
  }
  db.close();
  const strip = (rs: ReturnType<typeof loadRuns>) => rs!.map((r) => ({ ...r, file: "" })).sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(strip(loadRuns(path)), strip(readdirSync(dir).flatMap((f) => loadRuns(join(dir, f))!)));
  // Another program's database is not a trace.
  const other = tmpFile("other.db", "");
  const o = new sqlite!.DatabaseSync(other);
  o.exec("create table t (x)");
  o.close();
  assert.equal(loadRuns(other), null);
  assert.equal(audit([other]).skippedFiles.length, 1);
});

test("--instead-of: the same tokens at another model's price, per model", () => {
  const r = audit([dir], { rules: false, insteadOf: "claude-opus-5-6" });
  const row = (m: string) => r.byModel.find((x) => x.model === m)!;
  // Opus 5.6: $4 in, $0.20... taken from the table, applied by hand.
  const p = new PriceTable().lookup("claude-opus-5-6")!;
  const want = (input: number, cached: number, output: number) => (input * p.input! + cached * p.cacheRead! + output * p.output!) / 1e6;
  assert.ok(Math.abs(row("cheap-1").insteadUsd! - want(6000, 4000, 500)) < 1e-12);
  const all = [FIX, PARENT, SUB, LONG];
  const sum = (k: "input" | "cached" | "output" | "reasoning") => all.reduce((s, t) => s + t[k], 0);
  assert.ok(Math.abs(row("deepseek-v4.1-flash-free").insteadUsd! - want(sum("input"), sum("cached"), sum("output") + sum("reasoning"))) < 1e-12);
  assert.equal(row("deepseek-flash").insteadUsd, undefined, "a failed call has no tokens to price");
  assert.equal(audit([file(PRICED)], { insteadOf: "cheap-1", prices: new PriceTable({ "cheap-1": { input: 1 } }) }).byModel[0]!.insteadUsd, undefined);
  assert.throws(() => audit([dir], { insteadOf: "no-such-model" }), /no price for no-such-model/);
});

test("--since keeps sessions by their start, sub-agents with their parent", () => {
  const all = audit([dir], { rules: false });
  const start = (id: string) => Date.parse(all.runs.find((r) => r.id === id)!.started!);
  assert.ok(start(SUB.id) > start(PARENT.id));
  // Between the two: the parent started before, so its sub-agent goes too.
  const r = audit([dir], { since: new Date(start(PARENT.id) + 1) });
  assert.deepEqual(r.runs.map((x) => x.id).sort(), [LONG.id, PRICED, FAILED].sort());
  assert.ok(Math.abs(r.byModel.reduce((s, m) => s + m.promptTokens, 0) - (LONG.input + LONG.cached + 10_000)) < 1);
});

test("opencode: a paid session on DeepSeek's own API, off-peak, costs what OpenCode recorded", () => {
  // 2026-12-29, 11:22 UTC, a Tuesday: $0.15 in, $0.003 cached, $0.60 out. Sums from the database: 9,165 / 41,344 / 991.
  const f = join(dir, "..", "opencode-deepseek.json");
  const cost = (prices?: PriceTable) => audit([f], { prices, rules: false }).runs[0]!;
  assert.ok(Math.abs(cost().costUsd - 0.002093382) < 1e-12);
  assert.deepEqual([cost().promptTokens, cost().cacheReadTokens, cost().outputTokens], [9165 + 41_344, 41_344, 991]);
  assert.ok(Math.abs(cost(new PriceTable(undefined, { ignoreHour: true })).costUsd - 2 * 0.002093382) < 1e-12);
});
