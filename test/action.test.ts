// The GitHub Action's script (action/diff.sh), run with bash against the built
// CLI, a fake `gh` that records its calls, and GitHub's environment files.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ccAssistant, ccUser, jsonl } from "./helpers.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const script = join(root, "action", "diff.sh");
const cli = join(root, "dist", "cli.js");

/** Claude Code sessions, one file each, in one project: `cost` scales every call's usage. */
function sessions(dir: string, scales: number[]): string {
  mkdirSync(dir, { recursive: true });
  scales.forEach((k, i) => {
    const sid = `${dir.split("/").pop()}-${i}`;
    const lines = [
      ccUser("go"),
      ccAssistant({ id: `m${i}`, usage: { input_tokens: Math.round(1000 * k), output_tokens: Math.round(200 * k), cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } }),
    ].map((l) => ({ ...l, sessionId: sid, cwd: "/w/proj" }));
    writeFileSync(join(dir, `${sid}.jsonl`), jsonl(lines));
  });
  return dir;
}

interface Ctx { dir: string; base: string; head: string; same: string }
function setup(): Ctx {
  const dir = mkdtempSync(join(tmpdir(), "burnlint-action-"));
  return {
    dir,
    base: sessions(join(dir, "base"), [1, 1.02, 0.98, 1.01, 0.99]),
    head: sessions(join(dir, "head"), [2, 2.04, 1.96, 2.02, 1.98]),
    same: sessions(join(dir, "same"), [1, 1.02, 0.98, 1.01, 0.99]),
  };
}

/** Runs the script; `gh` is a fake that logs its arguments and request bodies, and lists `existingId` as a comment ("fail": the listing fails). */
function runAction(c: Ctx, env: Record<string, string>, existingId = "") {
  const bin = join(c.dir, "bin");
  mkdirSync(bin, { recursive: true });
  const log = join(c.dir, "gh.log");
  writeFileSync(log, "");
  writeFileSync(
    join(bin, "gh"),
    `#!/usr/bin/env bash
echo "gh $*" >> "${log}"
for a in "$@"; do case "$a" in body=@*) echo "--- body" >> "${log}"; cat "\${a#body=@}" >> "${log}";; esac; done
case "$*" in *--paginate*) [ "${existingId}" = fail ] && exit 1; [ -n "${existingId}" ] && echo "${existingId}";; esac
exit 0
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const out = join(c.dir, "github_output");
  const summary = join(c.dir, "summary.md");
  const event = join(c.dir, "event.json");
  writeFileSync(out, "");
  writeFileSync(summary, "");
  writeFileSync(event, JSON.stringify({ pull_request: { number: 7 } }));
  const r = spawnSync("bash", [script], {
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      RUNNER_TEMP: c.dir,
      GITHUB_OUTPUT: out,
      GITHUB_STEP_SUMMARY: summary,
      GITHUB_EVENT_NAME: "pull_request",
      GITHUB_EVENT_PATH: event,
      GITHUB_REPOSITORY: "o/r",
      BURNLINT_CLI: cli,
      BURNLINT_VERSION: "0.0.0",
      BURNLINT_BASE: c.base,
      BURNLINT_HEAD: c.head,
      ...env,
    },
  });
  return { ...r, gh: readFileSync(log, "utf8"), output: readFileSync(out, "utf8"), summary: readFileSync(summary, "utf8") };
}

test("action: a failed gate is reported in the summary and a new comment, then fails the step", () => {
  const c = setup();
  const r = runAction(c, { BURNLINT_FAIL_ABOVE: "10" });
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /burnlint: cost per run rose 100\.0%, above 10%/);
  assert.match(r.output, /^exit-code=1$/m);
  assert.match(r.summary, /^### burnlint diff: gate failed$/m);
  assert.match(r.summary, /^- \*\*Failed:\*\* cost per run rose 100\.0%/m);
  assert.match(r.gh, /^gh api repos\/o\/r\/issues\/7\/comments --paginate/m);
  assert.match(r.gh, /^gh api repos\/o\/r\/issues\/7\/comments -F body=@/m);
  assert.match(r.gh, /--- body\n<!-- burnlint diff -->\n### burnlint diff: gate failed/);
  assert.doesNotMatch(r.gh, /PATCH/);
});

test("action: a later run updates its own comment; a passing gate exits 0", () => {
  const c = setup();
  const r = runAction(c, { BURNLINT_HEAD: c.same, BURNLINT_FAIL_ABOVE: "10" }, "42");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.gh, /^gh api -X PATCH repos\/o\/r\/issues\/comments\/42 -F body=@/m);
  assert.match(r.gh, /^- \*\*Passed:\*\* --fail-above 10%/m);
  assert.equal(r.gh.match(/^gh api /gm)!.length, 2);
});

test("action: no comment outside a pull request, or when turned off", () => {
  const c = setup();
  for (const env of [{ GITHUB_EVENT_NAME: "push" }, { BURNLINT_COMMENT: "false" }] as Record<string, string>[]) {
    const r = runAction(c, env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.gh, "");
    assert.match(r.summary, /^### burnlint diff$/m);
  }
});

test("action: when burnlint refuses to run, the step fails with its reason and comments nothing", () => {
  const c = setup();
  const r = runAction(c, { BURNLINT_HEAD: join(c.dir, "nope") });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /not found: /);
  assert.match(r.stdout, /::error::burnlint diff didn't run \(exit 2\)/);
  assert.equal(r.gh, "");
  assert.match(r.summary, /didn't run \(exit 2\)/);
  const report = /^report=(.*)$/m.exec(r.output)![1]!;
  assert.ok(existsSync(join(dirname(report), "stderr.txt")));
});

test("action: an empty base or head input is refused with exit 2, not 1 (a failed gate)", () => {
  const c = setup();
  const r = runAction(c, { BURNLINT_HEAD: "" });
  assert.equal(r.status, 2);
  assert.match(r.stdout, /::error::burnlint diff: the HEAD input is empty/);
  assert.equal(r.gh, "");
});

test("action: when listing comments fails, it doesn't post a second one", () => {
  const c = setup();
  const r = runAction(c, { BURNLINT_HEAD: c.same }, "fail");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /::warning::couldn't list the pull request's comments/);
  assert.equal(r.gh.match(/^gh api /gm)!.length, 1);
});

test("action: two uses in one job keep separate reports", () => {
  const c = setup();
  const a = /^report=(.*)$/m.exec(runAction(c, {}).output)![1]!;
  const b = /^report=(.*)$/m.exec(runAction(c, { BURNLINT_HEAD: c.same }).output)![1]!;
  assert.notEqual(a, b);
  assert.notEqual(readFileSync(a, "utf8"), readFileSync(b, "utf8"));
});

test("action.yml: runs the release it ships with, passes every input through the environment", () => {
  const yml = readFileSync(join(root, "action.yml"), "utf8");
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  assert.match(yml, new RegExp(`version:\\n(?:    .*\\n)*?    default: "${pkg.version.replace(/\./g, "\\.")}"`));
  // No ${{ }} in the script line: an input can't become shell code.
  const run = /^\s+run: (.*)$/m.exec(yml)![1]!;
  assert.doesNotMatch(run, /\$\{\{/);
  const sh = readFileSync(script, "utf8");
  for (const [, name] of yml.matchAll(/^\s+(BURNLINT_\w+|GH_TOKEN):/gm)) {
    assert.ok(name === "GH_TOKEN" || sh.includes(name!), `${name} unused by the script`);
  }
  for (const [, input] of yml.matchAll(/^  ([a-z-]+):\n    description:/gm)) {
    if (["exit-code", "report"].includes(input!)) continue;
    assert.match(yml, new RegExp(`\\$\\{\\{ inputs\\.${input} \\}\\}`), `input ${input} not passed`);
  }
});
