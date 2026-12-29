import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { cacheWriteTotal, type ModelCall, type Run, type Tokens, type Turn } from "./model.js";

/** USD per 1M tokens. */
interface Rates {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite5m: number | null;
  cacheWrite1h: number | null;
}

export interface Price extends Rates {
  provider: string;
  /**
   * Rates of a request whose prompt (cache reads and writes included) is over
   * `above` tokens. They apply to the whole request, not to the part over it.
   */
  long?: Rates & { above: number };
}

interface PriceFile {
  source: string;
  retrieved: string;
  models: Record<string, Price>;
}

const here = dirname(fileURLToPath(import.meta.url));
const bundled: PriceFile = JSON.parse(readFileSync(join(here, "pricing", "prices.json"), "utf8"));

export interface PriceOptions {
  /**
   * Price every call at its vendor's peak rate, whatever the hour. For
   * comparing runs: a run at night isn't a cheaper agent.
   */
  ignoreHour?: boolean;
}

export class PriceTable {
  readonly models: Record<string, Price>;
  /** Models the user gave a price for: that is what they pay, wherever and whenever. */
  private readonly own: Set<string>;
  private readonly ignoreHour: boolean;
  readonly source: string;
  readonly retrieved: string;

  constructor(overrides?: Record<string, Partial<Price>>, opts: PriceOptions = {}) {
    this.own = new Set(Object.keys(overrides ?? {}));
    this.ignoreHour = opts.ignoreHour ?? false;
    // No prototype: a model named "constructor" or "__proto__" is just an unknown model.
    this.models = Object.assign(Object.create(null) as Record<string, Price>, bundled.models);
    for (const [id, p] of Object.entries(overrides ?? {})) {
      // An override is what the user pays at any length: the bundled long-prompt rates go.
      const { long: _, ...known } = this.models[id] ?? emptyPrice();
      this.models[id] = { ...known, ...p } as Price;
    }
    this.source = bundled.source;
    this.retrieved = bundled.retrieved;
  }

  /** The id `model` is listed under. */
  private key(model: string | undefined): string | undefined {
    return model ? modelCandidates(model).find((c) => this.models[c]) : undefined;
  }

  lookup(model: string | undefined): Price | undefined {
    const key = this.key(model);
    return key === undefined ? undefined : this.models[key];
  }

  /**
   * The rates one call is billed at: by the length of its prompt, the hour
   * (DeepSeek), and, through a reseller, at the reseller's price when the
   * source reports it. undefined when unknown, and for local models.
   */
  forCall(call: ModelCall): Price | undefined {
    const key = this.key(call.model);
    if (call.reportedCostUsd === 0 && !(key !== undefined && this.own.has(key))) return FREE;
    if (key === undefined || LOCAL_PROVIDERS.has(call.provider)) return undefined;
    const p = priceAt(this.models[key]!, promptTokens(call.tokens));
    if (this.own.has(key)) return p;
    if (call.reportedCostUsd === null) return undefined;
    if (call.reportedCostUsd !== undefined && call.tokens && !VENDOR_APIS.has(call.provider)) {
      const list = tokensCost(call.tokens, p);
      return list > 0 ? scaled(p, call.reportedCostUsd / list) : undefined;
    }
    return !this.ignoreHour && isOffPeak(call, key) ? scaled(p, OFF_PEAK_RATE) : p;
  }
}

/** A request's whole prompt: uncached input, cache reads and cache writes. 0 when unknown. */
export function promptTokens(t: Tokens | null): number {
  return t ? (t.input ?? 0) + (t.cacheRead ?? 0) + cacheWriteTotal(t) : 0;
}

/** The rates of a request with a prompt of this many tokens. */
export function priceAt(p: Price, prompt: number): Price {
  if (!p.long || prompt <= p.long.above) return p;
  const { above: _, ...rates } = p.long;
  return { provider: p.provider, ...rates };
}

const FREE: Price = { provider: "free", input: 0, output: 0, cacheRead: 0, cacheWrite5m: 0, cacheWrite1h: 0 };

function scaled(p: Price, by: number): Price {
  const x = (n: number | null) => (n == null ? null : n * by);
  return { provider: p.provider, input: x(p.input), output: x(p.output), cacheRead: x(p.cacheRead), cacheWrite5m: x(p.cacheWrite5m), cacheWrite1h: x(p.cacheWrite1h) };
}

// --- price by the hour ------------------------------------------------------

/**
 * DeepSeek's own API, from its pricing page (checked 2026-12-29): "Off-peak
 * rates are half of the peak rates. Peak hours are 01:00 - 04:00 and 06:00 -
 * 10:00 UTC, Monday through Friday, excluding Chinese public holidays", since
 * 2026-08-16 16:00 UTC. The bundled prices are the peak ones (a test holds them
 * to that). Chinese public holidays aren't known here: priced as peak.
 */
const OFF_PEAK_RATE = 0.5;
const OFF_PEAK_SINCE = Date.UTC(2026, 7, 16, 16);

function isOffPeak(call: ModelCall, model: string): boolean {
  if (call.provider !== "deepseek" || !/^deepseek-(flash|v4)/.test(model) || !call.ts) return false;
  const at = new Date(call.ts);
  if (!(at.getTime() >= OFF_PEAK_SINCE)) return false; // also an unreadable time
  const day = at.getUTCDay();
  const hour = at.getUTCHours();
  return day === 0 || day === 6 || !((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
}

function emptyPrice(): Price {
  return { provider: "unknown", input: null, output: null, cacheRead: null, cacheWrite5m: null, cacheWrite1h: null };
}

/** Name variants to try, most specific first. */
export function modelCandidates(model: string): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    if (s && !out.includes(s)) out.push(s);
  };
  // Claude Code's 1M-context suffix: deepseek-v4-pro[1m]
  let m = model.trim().toLowerCase().replace(/\[1m\]$/, "");
  push(m);
  // provider/model and bedrock-style prefixes
  if (m.includes("/")) push((m = m.split("/").pop()!));
  m = m.replace(/^(global|us|eu|apac)\./, "").replace(/^anthropic\./, "");
  push(m);
  // trailing date stamps: -20250929, -2025-09-29, @20250929
  push(m.replace(/[-@]\d{8}$/, "").replace(/-\d{4}-\d{2}-\d{2}$/, ""));
  // bedrock version suffix: -v1:0
  push(m.replace(/-v\d+(:\d+)?$/, ""));
  return out;
}

/**
 * Providers that run a model on the user's machine (Codex CLI's ids). Their
 * calls have no vendor price: a model name found in the table would price them
 * at another vendor's API rates.
 */
export const LOCAL_PROVIDERS: ReadonlySet<string> = new Set(["ollama", "lmstudio", "oss"]);

/**
 * Vendors' own APIs, whose list prices are bundled. Any other provider resells
 * at prices of its own, so what the source reports for it comes first.
 */
const VENDOR_APIS: ReadonlySet<string> = new Set([
  "anthropic", "openai", "deepseek", "gcp.gemini", "gcp.vertex_ai", "aws.bedrock", "azure", "x_ai", "mistral_ai", "moonshot_ai", "zai", "qwen",
]);

/** Cost of one model call in USD. null if the call has no usage or no price (local models never have one). */
export function callCost(call: ModelCall, prices: PriceTable): number | null {
  if (!call.tokens) return null;
  const p = prices.forCall(call);
  if (p) return tokensCost(call.tokens, p);
  return LOCAL_PROVIDERS.has(call.provider) ? null : (call.reportedCostUsd ?? null);
}

/**
 * What a call's tokens would have cost on another model, at list price. The
 * same tokens: the other model may have needed more or fewer.
 */
export function costAs(tokens: Tokens, p: Price): number {
  return tokensCost(tokens, priceAt(p, promptTokens(tokens)));
}

export function tokensCost(t: Tokens, p: Price): number {
  const per = (n: number | null, rate: number | null) => ((n ?? 0) * (rate ?? 0)) / 1e6;
  const write5m = p.cacheWrite5m ?? p.input;
  const write1h = p.cacheWrite1h ?? write5m;
  return (
    per(t.input, p.input) +
    per(t.output, p.output) +
    per(t.cacheRead, p.cacheRead ?? p.input) +
    per(t.cacheWrite5m, write5m) +
    per(t.cacheWrite1h, write1h) +
    per(t.cacheWriteOther, write5m)
  );
}

/**
 * Estimated cost of `tokens` extra tokens entering context at `turnIndex` and
 * being carried through every later turn, up to the next context reset. First
 * time: written to cache (or billed as input); later turns: cache read. Each
 * turn at the rates its own prompt length was billed at. That the prompt would
 * have been shorter without them, maybe under a long-prompt threshold, isn't
 * counted.
 */
export function carriedCost(run: Run, turnIndex: number, tokens: number, prices: PriceTable): number | null {
  const turn = run.turns[turnIndex];
  if (!turn) return null;
  const p = prices.lookup(turn.call.model) ?? prices.forCall(turn.call); // a free model isn't in the table
  if (!p || p.input == null) return null;
  const at = (t: Turn) => (t.call.model === turn.call.model && prices.forCall(t.call)) || priceAt(p, promptTokens(t.call.tokens));
  const first = at(turn);
  let rate = first.cacheWrite5m ?? first.input!;
  for (let i = turnIndex + 1; i < run.turns.length && !run.turns[i]!.contextReplacedBefore; i++) {
    const later = at(run.turns[i]!);
    rate += later.cacheRead ?? later.input!;
  }
  return (tokens * rate) / 1e6;
}

// --- prompt caching ---------------------------------------------------------

/**
 * Providers whose models cache only when the request asks for it
 * (`cache_control`). Others cache on their own (OpenAI, DeepSeek, Gemini
 * implicit) or weren't checked. Bedrock is left out: its minimums are
 * documented by AWS, not in the table below.
 */
const EXPLICIT_CACHE_PROVIDERS = new Set(["anthropic", "gcp.vertex_ai"]);

export function cachesOnlyWhenAsked(provider: string): boolean {
  return EXPLICIT_CACHE_PROVIDERS.has(provider);
}

/**
 * Shortest prompt a model will cache, in tokens; shorter prompts are processed
 * without caching and no error is returned. From Anthropic's prompt caching
 * page (Claude API, Claude Platform on AWS, Google Cloud, Foundry), checked
 * 2026-12-29.
 */
const MIN_CACHEABLE: Record<string, number> = {
  "claude-fable-5-2": 512,
  "claude-mythos-5-2": 512,
  "claude-fable-5-1": 512,
  "claude-mythos-5-1": 512,
  "claude-opus-5-6": 512,
  "claude-opus-5-5": 512,
  "claude-opus-5": 512,
  "claude-sonnet-5-6": 512,
  "claude-sonnet-5-5": 512,
  "claude-fable-5": 512,
  "claude-mythos-5": 512,
  "claude-haiku-5-5": 512,
  "claude-mythos-preview": 2048,
  "claude-opus-4-7": 2048,
  "claude-opus-4-6": 4096,
  "claude-opus-4-5": 4096,
  "claude-opus-4-8": 1024,
  "claude-sonnet-5": 1024,
  "claude-sonnet-4-6": 1024,
  "claude-sonnet-4-5": 1024,
  "claude-opus-4-1": 1024,
  "claude-opus-4": 1024,
  "claude-sonnet-4": 1024,
  "claude-haiku-4-5": 4096,
};

/** Minimum cacheable prompt for a model; undefined when not known. */
export function minCacheableTokens(model: string | undefined): number | undefined {
  if (!model) return undefined;
  for (const candidate of modelCandidates(model)) {
    const n = MIN_CACHEABLE[candidate];
    if (n !== undefined) return n;
  }
  return undefined;
}

// --- provider inference -----------------------------------------------------

const MODEL_PREFIXES: Array<[RegExp, string]> = [
  [/^claude|anthropic/, "anthropic"],
  [/^(gpt|o\d|chatgpt|codex|text-embedding)/, "openai"],
  [/^gemini|^gemma/, "gcp.gemini"],
  [/^deepseek/, "deepseek"],
  [/^qwen|^qwq/, "qwen"],
  [/^grok/, "x_ai"],
  [/^(kimi|moonshot)/, "moonshot_ai"],
  [/^glm/, "zai"],
  [/^(mistral|codestral|devstral|magistral)/, "mistral_ai"],
];

const HOSTS: Array<[RegExp, string]> = [
  [/(^|\.)anthropic\.com$/, "anthropic"],
  [/(^|\.)openai\.com$/, "openai"],
  [/(^|\.)deepseek\.com$/, "deepseek"],
  [/generativelanguage\.googleapis\.com$/, "gcp.gemini"],
  [/aiplatform\.googleapis\.com$/, "gcp.vertex_ai"],
  [/dashscope.*\.aliyuncs\.com$/, "qwen"],
  [/(^|\.)x\.ai$/, "x_ai"],
  [/(^|\.)moonshot\.(ai|cn)$/, "moonshot_ai"],
  [/(^|\.)mistral\.ai$/, "mistral_ai"],
  [/(^|\.)bigmodel\.cn$|(^|\.)z\.ai$/, "zai"],
];

export function providerFromModel(model: string | undefined): string | undefined {
  if (!model) return undefined;
  const m = model.toLowerCase().split("/").pop()!.replace(/^(global|us|eu|apac)\./, "");
  for (const [re, p] of MODEL_PREFIXES) if (re.test(m)) return p;
  return undefined;
}

export function providerFromHost(host: string | undefined): string | undefined {
  if (!host) return undefined;
  const h = host.toLowerCase().replace(/^https?:\/\//, "").split(/[/:]/)[0]!;
  for (const [re, p] of HOSTS) if (re.test(h)) return p;
  return undefined;
}

/**
 * Decide the provider of a call. The server address is the strongest signal,
 * then the model name, then whatever the instrumentation reported. Calls made
 * through an OpenAI-compatible client are often reported as "openai".
 */
export function resolveProvider(opts: {
  reported?: string;
  model?: string;
  host?: string;
}): { provider: string; source: ModelCall["providerSource"]; reported?: string } {
  const inferred = providerFromHost(opts.host) ?? providerFromModel(opts.model);
  const reported = opts.reported?.toLowerCase();
  if (inferred && reported && !sameProvider(inferred, reported)) {
    return { provider: inferred, source: "relabeled", reported };
  }
  if (reported) return { provider: reported, source: "reported" };
  if (inferred) return { provider: inferred, source: "inferred" };
  return { provider: "unknown", source: "unknown" };
}

function sameProvider(a: string, b: string): boolean {
  const norm = (s: string) => s.replace(/^gcp\./, "").replace(/_ai$/, "");
  // Hosting platforms legitimately serve other vendors' models.
  if (/^(aws\.bedrock|azure|gcp\.vertex_ai|openrouter)/.test(b)) return true;
  return norm(a) === norm(b) || (norm(a) === "gemini" && b.startsWith("gcp."));
}
