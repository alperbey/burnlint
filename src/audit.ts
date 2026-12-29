import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { looksLikeClaudeCode, readClaudeCode } from "./adapters/claude-code.js";
import { looksLikeCodex, readCodex } from "./adapters/codex.js";
import { isSqlite, looksLikeOpenCodeExport, readOpenCodeDb, readOpenCodeExport } from "./adapters/opencode.js";
import { looksLikeOtlp, readOtlp, type ReadOptions } from "./adapters/otlp.js";
import { cacheWriteTotal, type Finding, type ModelCall, type Run, type Severity } from "./model.js";
import { outcomeId, type Outcomes } from "./outcomes.js";
import { callCost, costAs, LOCAL_PROVIDERS, PriceTable, promptTokens, type Price } from "./pricing.js";
import { defaultConfig, rules, type RuleConfig } from "./rules/index.js";

export interface RunSummary {
  id: string;
  file: string;
  source: string;
  /** OTLP trace id (hex). */
  traceId?: string;
  agent?: string;
  session?: string;
  project?: string;
  /** Time of the first call that has one. */
  started?: string;
  calls: number;
  pricedCalls: number;
  /** Calls that returned an error (not priced). */
  failedCalls: number;
  costUsd: number;
  unpricedModels: string[];
  /** Models of the calls, sorted. */
  models: string[];
  /** Tokens over calls with usage: whole prompts (uncached, cache reads and writes), output, cache reads. */
  promptTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  /** Calls with usage but no cache information: the run's cache share is unknown. */
  cacheUnknownCalls: number;
  /** What the run was, for grouping (see Run.labels); `project` for Claude Code. */
  labels: Record<string, string>;
  notes: string[];
  /** From the outcomes file: did the run's unit of work succeed. Absent when the file has no row for it. */
  pass?: boolean;
}

export interface AuditResult {
  files: number;
  /** Files that should have been readable and weren't, with the reason. */
  skippedFiles: string[];
  /** Files found while scanning a folder that aren't traces (an agent's settings, titles, ...). */
  ignoredFiles: string[];
  runs: RunSummary[];
  findings: Finding[];
  totalCostUsd: number;
  /** What the patterns found cost, trade-offs included. */
  findingsCostUsd: number;
  /** What no-loss fixes would have saved, net of their own cost. Trade-offs are not counted. */
  avoidableUsd: number;
  /** Cost per unit of work, over runs with at least one priced call. null when there are none. */
  perRun: PerRun | null;
  /** Spend per model, highest first. */
  byModel: ModelSpend[];
  /** The model given as `insteadOf`. */
  insteadOf?: string;
  /** The start of the period given as `since`: sessions that started earlier are left out. */
  since?: string;
  /** Runs left out of `perRun` because none of their calls could be priced. */
  excludedRuns: { failed: number; unpriced: number };
  /** Spend and avoidable spend at a stated volume. Only when one was given. */
  projection?: Projection;
  /** Only when an outcomes file was given. */
  outcomes?: OutcomesSummary;
  prices: { source: string; retrieved: string };
}

/**
 * Success and what a success costs. Over every unit of work with an outcome,
 * including runs left out of cost per run (no priced call): those are the
 * likeliest failures.
 */
export interface OutcomesSummary {
  file: string;
  /** Units of work found. */
  runs: number;
  /** Units with a row in the file. */
  known: number;
  passed: number;
  failed: number;
  /** Rows in the file that name no run here (the file may cover other batches). */
  unmatchedRows: number;
  /** passed / known; null when no run has an outcome. */
  successRate: number | null;
  /** Spend on units with an outcome, passed and failed. */
  costUsd: number;
  /** costUsd / passed: what one success costs, failed runs' spend included. null with no passes. */
  costPerSuccessUsd: number | null;
  /** Units with an outcome and calls that couldn't be priced: costPerSuccessUsd is a lower bound. */
  incomplete: number;
}

export interface ModelSpend {
  model: string;
  calls: number;
  /** Calls with usage and a price. */
  pricedCalls: number;
  costUsd: number;
  promptTokens: number;
  cacheReadTokens: number;
  outputTokens: number;
  /**
   * With `insteadOf`: the same tokens at that model's list price, over the
   * priced calls, so it compares with costUsd. Absent for that model itself.
   */
  insteadUsd?: number;
}

/**
 * A run here is a unit of work: a Claude Code or Codex session together with its
 * sub-agents, or one OTLP trace. Sub-agents are part of the task that started
 * them, so they don't count as runs of their own.
 */
export interface PerRun {
  count: number;
  meanUsd: number;
  medianUsd: number;
  /** Nearest-rank 90th percentile. */
  p90Usd: number;
  maxUsd: number;
  avoidableUsd: number;
  /** Avoidable spend as a share of all spend, 0-1. */
  avoidableShare: number;
  /** Counted runs with calls that couldn't be priced (failed or no usage): their cost is a lower bound. */
  incomplete: number;
}

export interface Projection {
  runsPerMonth: number;
  spendUsd: number;
  avoidableUsd: number;
}

export interface AuditOptions {
  prices?: PriceTable;
  config?: Partial<RuleConfig>;
  /** Only run these rule ids. */
  only?: string[];
  /** false: price runs without running any rule. */
  rules?: boolean;
  /** Expected volume, to project spend and avoidable spend to a month. */
  runsPerMonth?: number;
  /** Pass/fail per run, from the user. */
  outcomes?: Outcomes;
  /** Only units of work whose first call is at or after this time. A unit with no time in its trace is kept. */
  since?: Date;
  /** Also price every other model's tokens as this model. Must have a price. */
  insteadOf?: string;
  /** Label keys to keep although they look like content (named by the user for grouping). */
  allowLabels?: string[];
}

const SEVERITY_RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1, info: 0 };
export const severityRank = (s: Severity) => SEVERITY_RANK[s];

/**
 * Trace files under `paths`. A named path that can't be read throws. Inside a
 * scanned folder, a sub-folder or trace file that can't be read (a dangling
 * symlink, no permission) is added to `unreadable` and the scan goes on.
 */
export function collectFiles(paths: string[], unreadable: string[] = []): string[] {
  const out: string[] = [];
  const isTrace = (p: string, named = false) =>
    [".jsonl", ".json"].includes(extname(p)) || (extname(p) === ".db" && (named || basename(p).startsWith("opencode")));
  const reason = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
  const walk = (p: string, named: boolean) => {
    let st;
    try {
      st = statSync(p);
    } catch (e) {
      if (named) throw e;
      if (isTrace(p)) unreadable.push(`${p} (${reason(e)})`);
      return;
    }
    if (st.isDirectory()) {
      let names: string[];
      try {
        names = readdirSync(p).sort();
      } catch (e) {
        if (named) throw e;
        unreadable.push(`${p} (${reason(e)})`);
        return;
      }
      for (const name of names) walk(join(p, name), false);
    } else if (isTrace(p, named)) {
      out.push(p);
    }
  };
  for (const p of paths) walk(p, true);
  return out;
}

function head(file: string, bytes = 65536): string {
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(bytes);
    const n = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

export function loadRuns(file: string, opts: ReadOptions = {}): Run[] | null {
  const text = head(file);
  if (isSqlite(text)) return readOpenCodeDb(file);
  if (looksLikeOpenCodeExport(text)) return readOpenCodeExport(file);
  if (looksLikeOtlp(text)) return readOtlp(file, opts);
  if (looksLikeCodex(text)) return readCodex(file);
  if (looksLikeClaudeCode(text.split("\n").slice(0, 20))) return readClaudeCode(file);
  return null;
}

export function audit(paths: string[], opts: AuditOptions = {}): AuditResult {
  const prices = opts.prices ?? new PriceTable();
  const config = { ...defaultConfig, ...opts.config };
  const active = opts.rules === false ? [] : opts.only?.length ? rules.filter((r) => opts.only!.includes(r.id)) : rules;

  const skippedFiles: string[] = [];
  let files = collectFiles(paths, skippedFiles);
  // A log last written before `since` holds nothing that started after it. (A database's file time can lag its write-ahead log.)
  if (opts.since) files = files.filter((f) => extname(f) === ".db" || statSync(f).mtimeMs >= opts.since!.getTime());
  const named = new Set(paths.filter((p) => statSync(p).isFile()));
  const ignoredFiles: string[] = [];
  let summaries: RunSummary[] = [];
  let findings: Finding[] = [];
  /** Spend per model of each run, by run id. */
  const spend = new Map<string, Map<string, ModelSpend>>();
  const instead = opts.insteadOf === undefined ? undefined : prices.lookup(opts.insteadOf);
  if (opts.insteadOf !== undefined && !instead) throw new Error(`no price for ${opts.insteadOf}`);

  for (const file of files) {
    let runs: Run[] | null;
    try {
      runs = loadRuns(file, { allowLabels: opts.allowLabels });
    } catch (e) {
      skippedFiles.push(`${file} (${(e as Error).message})`);
      continue;
    }
    if (!runs) {
      if (named.has(file)) skippedFiles.push(`${file} (unrecognized format)`);
      else ignoredFiles.push(file);
      continue;
    }
    for (const run of runs) {
      let cost = 0;
      let priced = 0;
      let failed = 0;
      const unpriced = new Set<string>();
      const models = new Set<string>();
      const byModel = new Map<string, ModelSpend>();
      const tok = { prompt: 0, output: 0, cacheRead: 0, cacheUnknown: 0 };
      for (const t of run.turns) {
        if (t.call.model) models.add(t.call.model);
        const k = t.call.tokens;
        if (k) {
          tok.prompt += (k.input ?? 0) + (k.cacheRead ?? 0) + cacheWriteTotal(k);
          tok.output += k.output ?? 0;
          tok.cacheRead += k.cacheRead ?? 0;
          if (!k.cacheKnown) tok.cacheUnknown++;
        }
        const c = callCost(t.call, prices);
        if (t.call.model) addSpend(byModel, t.call, c, prices, instead);
        if (c != null) {
          cost += c;
          priced++;
        } else if (t.call.failed) {
          failed++;
        } else if (t.call.tokens && t.call.model && !(t.call.provider && LOCAL_PROVIDERS.has(t.call.provider))) {
          unpriced.add(t.call.model);
        }
      }
      const started = run.turns.find((t) => t.call.ts)?.call.ts;
      summaries.push({
        id: run.id,
        file: run.file,
        source: run.source,
        ...(run.traceId ? { traceId: run.traceId } : {}),
        agent: run.agent,
        session: run.session,
        project: run.project,
        ...(started ? { started } : {}),
        calls: run.turns.length,
        pricedCalls: priced,
        failedCalls: failed,
        costUsd: cost,
        unpricedModels: [...unpriced],
        models: [...models].sort(),
        promptTokens: tok.prompt,
        outputTokens: tok.output,
        cacheReadTokens: tok.cacheRead,
        cacheUnknownCalls: tok.cacheUnknown,
        labels: { ...run.labels, ...(run.project ? { project: run.project } : {}) },
        notes: run.notes,
      });
      spend.set(run.id, byModel);
      for (const rule of active) findings.push(...rule.check(run, { prices, config }));
    }
  }

  if (opts.since) {
    const old = unitsBefore(summaries, opts.since);
    summaries = summaries.filter((r) => !old.has(unitOf(r)));
    const kept = new Set(summaries.map((r) => r.id));
    findings = findings.filter((f) => kept.has(f.runId));
  }
  findings.sort(
    (a, b) =>
      severityRank(b.severity) - severityRank(a.severity) ||
      (b.avoidableUsd ?? -Infinity) - (a.avoidableUsd ?? -Infinity) ||
      (b.costUsd ?? -1) - (a.costUsd ?? -1),
  );

  const outcomes = opts.outcomes ? outcomesOf(summaries, opts.outcomes) : undefined;
  const totalCostUsd = summaries.reduce((s, r) => s + r.costUsd, 0);
  const avoidableUsd = findings.reduce((s, f) => s + (f.avoidableUsd ?? 0), 0);
  const { perRun, excludedRuns } = perRunCosts(summaries, totalCostUsd, avoidableUsd);
  const n = opts.runsPerMonth;
  return {
    files: files.length,
    skippedFiles,
    ignoredFiles,
    runs: summaries,
    findings,
    totalCostUsd,
    findingsCostUsd: findings.reduce((s, f) => s + (f.costUsd ?? 0), 0),
    avoidableUsd,
    perRun,
    byModel: mergeSpend(summaries.map((r) => spend.get(r.id)!)),
    ...(opts.insteadOf !== undefined ? { insteadOf: opts.insteadOf } : {}),
    ...(opts.since ? { since: opts.since.toISOString() } : {}),
    excludedRuns,
    ...(n != null && perRun ? { projection: { runsPerMonth: n, spendUsd: perRun.meanUsd * n, avoidableUsd: perRun.avoidableUsd * n } } : {}),
    ...(outcomes ? { outcomes } : {}),
    prices: { source: prices.source, retrieved: prices.retrieved },
  };
}

/** Units of work whose first call was before `since`: a sub-agent goes with the session that started it. */
function unitsBefore(summaries: RunSummary[], since: Date): Set<string> {
  return new Set(
    unitsOf(summaries)
      .filter((rs) => Math.min(...rs.map((r) => Date.parse(r.started ?? "")).filter((at) => !Number.isNaN(at))) < since.getTime())
      .map((rs) => unitOf(rs[0]!)),
  );
}

function mergeSpend(runs: Array<Map<string, ModelSpend>>): ModelSpend[] {
  const all = new Map<string, ModelSpend>();
  for (const [model, s] of runs.flatMap((m) => [...m])) {
    const sum = all.get(model);
    if (!sum) {
      all.set(model, { ...s });
      continue;
    }
    for (const k of ["calls", "pricedCalls", "costUsd", "promptTokens", "cacheReadTokens", "outputTokens"] as const) sum[k] += s[k];
    if (s.insteadUsd !== undefined) sum.insteadUsd = (sum.insteadUsd ?? 0) + s.insteadUsd;
  }
  return [...all.values()].sort((a, b) => b.costUsd - a.costUsd || b.promptTokens - a.promptTokens);
}

function addSpend(spend: Map<string, ModelSpend>, call: ModelCall, cost: number | null, prices: PriceTable, instead: Price | undefined): void {
  const model = call.model!;
  let s = spend.get(model);
  if (!s) spend.set(model, (s = { model, calls: 0, pricedCalls: 0, costUsd: 0, promptTokens: 0, cacheReadTokens: 0, outputTokens: 0 }));
  s.calls++;
  const t = call.tokens;
  if (!t) return;
  s.promptTokens += promptTokens(t);
  s.cacheReadTokens += t.cacheRead ?? 0;
  s.outputTokens += t.output ?? 0;
  if (cost == null) return;
  s.pricedCalls++;
  s.costUsd += cost;
  // The same model under another name (a date stamp, a vendor prefix) isn't another model.
  if (instead && prices.lookup(model) !== instead) s.insteadUsd = (s.insteadUsd ?? 0) + costAs(t, instead);
}

/** The unit a run summary belongs to: its session (sub-agents share their parent's), else itself. */
export const unitOf = (r: RunSummary) => r.session ?? r.id;

/** Run summaries gathered into units of work, in first-seen order. */
export function unitsOf(summaries: RunSummary[]): RunSummary[][] {
  const units = new Map<string, RunSummary[]>();
  for (const r of summaries) {
    if (!units.has(unitOf(r))) units.set(unitOf(r), []);
    units.get(unitOf(r))!.push(r);
  }
  return [...units.values()];
}

/**
 * Runs with no priced call are left out: a run that failed before its first
 * answer would otherwise count as a $0 run and pull the median down. They are
 * counted separately, as failed (a call returned an error) or unpriced.
 */
function perRunCosts(
  summaries: RunSummary[],
  total: number,
  avoidable: number,
): { perRun: PerRun | null; excludedRuns: AuditResult["excludedRuns"] } {
  const sum = (rs: RunSummary[], f: (r: RunSummary) => number) => rs.reduce((s, r) => s + f(r), 0);
  const all = unitsOf(summaries).map((rs) => ({
    cost: sum(rs, (r) => r.costUsd),
    calls: sum(rs, (r) => r.calls),
    priced: sum(rs, (r) => r.pricedCalls),
    failed: sum(rs, (r) => r.failedCalls),
  }));
  const counted = all.filter((u) => u.priced > 0);
  const excluded = all.filter((u) => u.priced === 0);
  const excludedRuns = { failed: excluded.filter((u) => u.failed > 0).length, unpriced: excluded.filter((u) => u.failed === 0).length };
  if (!counted.length) return { perRun: null, excludedRuns };
  const costs = counted.map((u) => u.cost).sort((a, b) => a - b);
  const count = costs.length;
  const mid = count >> 1;
  return {
    perRun: {
      count,
      meanUsd: total / count,
      medianUsd: count % 2 ? costs[mid]! : (costs[mid - 1]! + costs[mid]!) / 2,
      p90Usd: costs[Math.ceil(0.9 * count) - 1]!,
      maxUsd: costs[count - 1]!,
      avoidableUsd: avoidable / count,
      avoidableShare: total > 0 ? avoidable / total : 0,
      incomplete: counted.filter((u) => u.priced < u.calls).length,
    },
    excludedRuns,
  };
}

/** Marks each run with its unit's outcome and sums success and its cost over units. */
function outcomesOf(summaries: RunSummary[], o: Outcomes): OutcomesSummary {
  const matched = new Set<string>();
  for (const r of summaries) {
    const id = outcomeId(r);
    const pass = o.rows.get(id);
    if (pass === undefined) continue;
    r.pass = pass;
    matched.add(id);
  }
  let known = 0;
  let passed = 0;
  let costUsd = 0;
  let incomplete = 0;
  const units = unitsOf(summaries);
  for (const rs of units) {
    const pass = rs.find((r) => r.pass !== undefined)?.pass;
    if (pass === undefined) continue;
    known++;
    if (pass) passed++;
    costUsd += rs.reduce((s, r) => s + r.costUsd, 0);
    if (rs.some((r) => r.pricedCalls < r.calls)) incomplete++;
  }
  return {
    file: o.file,
    runs: units.length,
    known,
    passed,
    failed: known - passed,
    unmatchedRows: o.rows.size - matched.size,
    successRate: known ? passed / known : null,
    costUsd,
    costPerSuccessUsd: passed ? costUsd / passed : null,
    incomplete,
  };
}
