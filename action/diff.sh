#!/usr/bin/env bash
# The GitHub Action's step (action.yml): runs `burnlint diff -f md`, adds the
# report to the job summary, posts or updates one pull request comment, and
# exits with burnlint's code, so a failed gate fails the job after reporting.
#
# Inputs arrive as BURNLINT_* environment variables. BURNLINT_CLI, a path to
# a built dist/cli.js, runs that instead of the npm package (for tests).
set -uo pipefail

marker="<!-- burnlint diff -->"

for v in BURNLINT_BASE BURNLINT_HEAD; do
  if [ -z "${!v:-}" ]; then
    echo "::error::burnlint diff: the ${v#BURNLINT_} input is empty"
    exit 2
  fi
done

# A folder of its own per use: two uses in one job keep their reports apart.
tmp=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/burnlint-diff.XXXXXX")
report="$tmp/report.md"
errors="$tmp/stderr.txt"

args=(diff "$BURNLINT_BASE" "$BURNLINT_HEAD" -f md)
[ -n "${BURNLINT_FAIL_ABOVE:-}" ] && args+=(--fail-above "$BURNLINT_FAIL_ABOVE")
[ -n "${BURNLINT_OUTCOMES:-}" ] && args+=(--outcomes "$BURNLINT_OUTCOMES")
[ -n "${BURNLINT_FAIL_SUCCESS_DROP:-}" ] && args+=(--fail-success-drop "$BURNLINT_FAIL_SUCCESS_DROP")
[ -n "${BURNLINT_GROUP_BY:-}" ] && args+=(--group-by "$BURNLINT_GROUP_BY")
[ -n "${BURNLINT_PRICES:-}" ] && args+=(--prices "$BURNLINT_PRICES")

if [ -n "${BURNLINT_CLI:-}" ]; then
  node "$BURNLINT_CLI" "${args[@]}" >"$report" 2>"$errors"
else
  # The token is only for the comment: burnlint and npm don't get it.
  env -u GH_TOKEN npm exec --yes --package="burnlint@${BURNLINT_VERSION:-}" -- burnlint "${args[@]}" >"$report" 2>"$errors"
fi
code=$?
cat "$errors" >&2

if [ -n "${GITHUB_OUTPUT:-}" ]; then
  echo "exit-code=$code" >>"$GITHUB_OUTPUT"
  echo "report=$report" >>"$GITHUB_OUTPUT"
fi

if [ ! -s "$report" ]; then
  # burnlint refused to run (a bad path or option): the reason is on stderr, in the job log.
  [ -n "${GITHUB_STEP_SUMMARY:-}" ] && echo "burnlint diff didn't run (exit $code); the reason is in the job log." >>"$GITHUB_STEP_SUMMARY"
  echo "::error::burnlint diff didn't run (exit $code)"
  exit "$code"
fi

[ -n "${GITHUB_STEP_SUMMARY:-}" ] && cat "$report" >>"$GITHUB_STEP_SUMMARY"

pr=""
case "${GITHUB_EVENT_NAME:-}" in
  pull_request | pull_request_target)
    pr=$(node -e 'const e = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); process.stdout.write(String(e.pull_request?.number ?? ""))' "${GITHUB_EVENT_PATH:-/dev/null}" 2>/dev/null || true)
    ;;
esac

if [ "${BURNLINT_COMMENT:-true}" = "true" ] && [ -n "$pr" ]; then
  body="$tmp/comment.md"
  { echo "$marker"; cat "$report"; } >"$body"
  # GitHub refuses comments over 65,536 characters: keep the verdicts, point to the summary for the rest.
  if [ "$(wc -c <"$body")" -gt 60000 ]; then
    { echo "$marker"; sed '/^<details>/,$d' "$report"; echo; echo "The per-group table, notes and prices are in the job summary."; } >"$body"
  fi
  repo="${GITHUB_REPOSITORY:?}"
  # A listing that fails says nothing about an earlier comment: don't post a second one.
  if ! ids=$(gh api "repos/$repo/issues/$pr/comments" --paginate \
    --jq ".[] | select(.body | startswith(\"$marker\")) | .id" 2>/dev/null); then
    echo "::warning::couldn't list the pull request's comments; the report is in the job summary"
  elif id=$(printf '%s\n' "$ids" | head -n 1) && [ -n "$id" ]; then
    gh api -X PATCH "repos/$repo/issues/comments/$id" -F "body=@$body" >/dev/null ||
      echo "::warning::couldn't update the pull request comment (a pull request from a fork gets a read-only token); the report is in the job summary"
  else
    gh api "repos/$repo/issues/$pr/comments" -F "body=@$body" >/dev/null ||
      echo "::warning::couldn't comment on the pull request (it needs pull-requests: write; a pull request from a fork gets a read-only token); the report is in the job summary"
  fi
fi

exit "$code"
