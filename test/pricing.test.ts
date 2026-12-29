import { test } from "node:test";
import assert from "node:assert/strict";
import { audit } from "../src/audit.js";
import { emptyTokens, type ModelCall, type Run, type Tokens } from "../src/model.js";
import { callCost, carriedCost, minCacheableTokens, PriceTable } from "../src/pricing.js";
import { cacheThrash } from "../src/rules/cache-thrash.js";
import { noPromptCache } from "../src/rules/no-prompt-cache.js";
import { defaultConfig } from "../src/rules/types.js";
import { ccAssistant, ccUser, jsonl, tmpFile } from "./helpers.js";

const prices = new PriceTable();
const ctx = { prices, config: defaultConfig };
const near = (got: number | null | undefined, want: number) => assert.ok(got != null && Math.abs(got - want) < 1e-9, `${got} != ${want}`);

const call = (tokens: Partial<Tokens>, extra: Partial<ModelCall> = {}): ModelCall => ({
  id: "c", model: "claude-haiku-5-5", provider: "anthropic", providerSource: "inferred", tokens: { ...emptyTokens(), cacheKnown: true, ...tokens }, ...extra,
});
const runOf = (calls: ModelCall[]): Run => ({ id: "r", source: "test", file: "f", notes: [], turns: calls.map((c, index) => ({ index, call: c, tools: [] })) });

// Haiku 5.5, Anthropic's pricing page (2026-12-29), USD per 1M tokens:
// up to 100k prompt tokens $0.10 in, $0.125/$0.20 write (5m/1h), $0.01 read, $0.50 out; over it, five times each.

test("a prompt over the threshold is billed whole at the long rates, one at it is not", () => {
  near(callCost(call({ input: 100_000, output: 1000 }), prices), (100_000 * 0.1 + 1000 * 0.5) / 1e6);
  near(callCost(call({ input: 100_001, output: 1000 }), prices), (100_001 * 0.5 + 1000 * 2.5) / 1e6);
});

test("prompt length counts cache reads and writes, not output", () => {
  near(
    callCost(call({ input: 1000, cacheRead: 90_000, cacheWrite5m: 6000, cacheWrite1h: 4000, output: 200 }), prices),
    (1000 * 0.5 + 90_000 * 0.05 + 6000 * 0.625 + 4000 * 1 + 200 * 2.5) / 1e6,
  );
  near(callCost(call({ input: 60_000, output: 60_000 }), prices), (60_000 * 0.1 + 60_000 * 0.5) / 1e6);
});

test("other vendors' thresholds: GPT-6.2 Sol over 272k, and none for Opus 5.6", () => {
  const sol = { model: "gpt-6.2-sol", provider: "openai" };
  near(callCost(call({ input: 272_000, output: 1000 }, sol), prices), (272_000 * 2 + 1000 * 10) / 1e6);
  near(callCost(call({ input: 2000, cacheRead: 271_000, output: 1000 }, sol), prices), (2000 * 4 + 271_000 * 0.2 + 1000 * 15) / 1e6);
  near(callCost(call({ input: 900_000 }, { model: "claude-opus-5-6" }), prices), (900_000 * 4) / 1e6);
});

test("a price override holds at any prompt length", () => {
  const own = new PriceTable({ "claude-haiku-5-5": { input: 0.08 } });
  near(callCost(call({ input: 200_000, output: 1000 }), own), (200_000 * 0.08 + 1000 * 0.5) / 1e6);
  assert.ok(prices.lookup("claude-haiku-5-5")!.long, "the bundled table is left as it was");
});

test("carried tokens cost what each later turn was billed at", () => {
  const run = runOf([call({ input: 50_000 }), call({ input: 90_000 }), call({ input: 120_000 })]);
  near(carriedCost(run, 0, 2000, prices), (2000 * (0.125 + 0.01 + 0.05)) / 1e6);
});

test("cache-thrash: a rewrite over the threshold is priced at the long rates, keep-alives by the prompt they resend", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
  const warm = { cacheWrite5m: 95_000 };
  const lost = (min: number) => cacheThrash.check(runOf([call(warm, { ts: at(0) }), call({ cacheWrite5m: 110_000 }, { ts: at(min) })]), ctx)[0]!;
  // Prefix changed: 95k of the 110k had been cached.
  near(lost(1).costUsd, (95_000 * (0.625 - 0.05)) / 1e6);
  // Expired after 10 minutes: two pings of the 95k prompt, under the threshold.
  near(lost(10).avoidableUsd, (95_000 * (0.625 - 0.05) - 2 * 95_000 * 0.01) / 1e6);
});

test("no-prompt-cache: each call at its own prompt length", () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
  const f = noPromptCache.check(runOf([call({ input: 90_000, cacheRead: 0 }, { ts: at(0) }), call({ input: 120_000, cacheRead: 0 }, { ts: at(1) })]), ctx)[0]!;
  near(f.costUsd, (90_000 * (0.5 - 0.05)) / 1e6);
  near(f.avoidableUsd, (90_000 * (0.5 - 0.05) - 90_000 * (0.125 - 0.1) - 30_000 * (0.625 - 0.5)) / 1e6);
});

test("a Claude Code session on Haiku 5.5 that crosses the threshold", () => {
  const usage = (read: number, write: number) => ({ input_tokens: 10, output_tokens: 100, cache_read_input_tokens: read, cache_creation_input_tokens: write });
  const file = tmpFile("s.jsonl", jsonl([
    ccUser("go"),
    ccAssistant({ id: "a", model: "claude-haiku-5-5", usage: usage(0, 80_000) }),
    ccAssistant({ id: "b", model: "claude-haiku-5-5", usage: usage(80_000, 30_000) }),
  ]));
  near(audit([file], { prices }).totalCostUsd, (10 * 0.1 + 100 * 0.5 + 80_000 * 0.125 + 10 * 0.5 + 100 * 2.5 + 80_000 * 0.05 + 30_000 * 0.625) / 1e6);
});

test("every priced Claude model has a known minimum cacheable prompt, or no-prompt-cache is silent on it", () => {
  const missing = Object.keys(prices.models).filter((m) => m.startsWith("claude-") && minCacheableTokens(m) === undefined);
  assert.deepEqual(missing, [], "add them to MIN_CACHEABLE from Anthropic's prompt caching page");
  assert.equal(minCacheableTokens("claude-opus-5-6"), 512);
});

// DeepSeek's pricing page (2026-12-29), peak: $0.30 in, $0.006 cached, $1.20 out (flash); $1.32, $0.044, $3.96 (v4-pro).
// If this fails after a price refresh, check whether the source switched to off-peak rates: the halving would then be wrong.
test("DeepSeek's bundled prices are the peak ones", () => {
  for (const m of ["deepseek-flash", "deepseek-v4-flash"]) assert.deepEqual([prices.lookup(m)!.input, prices.lookup(m)!.cacheRead, prices.lookup(m)!.output], [0.3, 0.006, 1.2]);
  const pro = prices.lookup("deepseek-v4-pro")!;
  assert.deepEqual([pro.input, pro.cacheRead, pro.output], [1.32, 0.044, 3.96]);
});

test("DeepSeek costs half outside 01-04 and 06-10 UTC on weekdays", () => {
  const cost = (ts: string | undefined, extra: Partial<ModelCall> = {}, p = prices) => callCost(call({ input: 1e6 }, { model: "deepseek-flash", provider: "deepseek", ts, ...extra }), p);
  // 2026-12-29 is a Tuesday, 2026-12-27 a Sunday.
  for (const peak of ["2026-12-29T01:00:00Z", "2026-12-29T03:59:59Z", "2026-12-29T06:00:00Z", "2026-12-29T09:59:59Z", "2026-12-29T12:30:00+03:00"]) near(cost(peak), 0.3);
  for (const off of ["2026-12-29T00:59:59Z", "2026-12-29T04:00:00Z", "2026-12-29T10:00:00Z", "2026-12-29T23:00:00Z", "2026-12-27T07:00:00Z"]) near(cost(off), 0.15);
  near(cost(undefined), 0.3);
  near(cost("not a time"), 0.3);
  near(cost("2026-08-16T15:59:00Z"), 0.3); // a Sunday, before off-peak prices existed
  const night = "2026-12-29T20:00:00Z";
  near(cost(night, { provider: "openrouter" }), 0.3);
  near(cost(night, { model: "claude-haiku-5-5", provider: "anthropic", tokens: { ...emptyTokens(), input: 1000 } }), 0.0001);
  near(cost(night, {}, new PriceTable({ "deepseek-flash": { input: 0.2 } })), 0.2);
  near(cost(night, {}, new PriceTable(undefined, { ignoreHour: true })), 0.3);
});

test("Claude Code's 1M-context suffix doesn't hide the model", () => {
  assert.equal(prices.lookup("deepseek-v4-pro[1m]"), prices.lookup("deepseek-v4-pro"));
});
