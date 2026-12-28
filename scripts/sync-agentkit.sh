#!/usr/bin/env bash
# Sync pi-light-kit with the latest AgentKit engineer beta.
#
# Usage: scripts/sync-agentkit.sh [--to <version>] [--no-self-update]
#        scripts/sync-agentkit.sh --dry-run [--from <version>] [--to <version>]
#        scripts/sync-agentkit.sh --no-branch [--from <version>] [--to <version>] [--skip-checks]
#
# Reads the last synced version from .agentkit-upstream, finds the newest beta
# engineer release, builds both Pi projections with `ak`, converts both to the
# kit's names and wording and merges the change (scripts/sync-agentkit-apply.mjs),
# then runs the cross-reference guard, tests and typecheck. Work happens on a
# sync/agentkit-<version> branch cut from the current branch, whose
# .agentkit-upstream is the baseline. When that sync branch already exists
# locally or on origin (an open sync PR), the run stops without changes.
# --from (replay an older baseline) and --skip-checks (tests of this script)
# need --no-branch, which works in the current tree. Nothing is committed or
# pushed; the report is written to sync-report.md at the repo root (untracked).
#
# --dry-run prints the file report and leaves the checkout and the `ak` CLI as
# they are: no sign-in, branch, baseline, report file or checks. It needs `ak`
# to be signed in already. For two builds on disk no sign-in is needed:
#   node scripts/sync-agentkit-apply.mjs <old .pi dir> <new .pi dir> --dry-run
#
# Auth: an existing `ak` sign-in, or AGENTKIT_API_KEY in the environment.
# Exit codes: 0 synced cleanly, already current, or sync branch already open;
#             1 setup, build, merge or write failure (the message says whether
#             files were changed); 2 synced, but conflicts, files
#             to review or failing checks (see the report).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

TO=""
FROM=""
BRANCH=1
SELF_UPDATE=1
CHECKS=1
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --to) TO="$2"; shift 2 ;;
    --from) FROM="$2"; shift 2 ;;
    --no-branch) BRANCH=0; shift ;;
    --no-self-update) SELF_UPDATE=0; shift ;;
    --skip-checks) CHECKS=0; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,28p' "$0"; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 1 ;;
  esac
done

die() { echo "sync-agentkit: $*" >&2; exit 1; }
command -v ak >/dev/null || die "ak CLI not found (install: curl -fsSL https://agentkit.best/install.sh | AK_CHANNEL=beta sh)"
command -v git >/dev/null || die "git not found"

if [ "$DRY_RUN" = 1 ]; then BRANCH=0; SELF_UPDATE=0; CHECKS=0; fi
if [ "$BRANCH" = 1 ] && { [ -n "$FROM" ] || [ "$CHECKS" = 0 ]; }; then
  die "--from and --skip-checks need --no-branch"
fi
[ "$DRY_RUN" = 1 ] || [ -z "$(git status --porcelain --untracked-files=no)" ] || die "working tree has uncommitted changes"
FROM="${FROM:-$(tr -d '[:space:]' < .agentkit-upstream)}"
[ -n "$FROM" ] || die ".agentkit-upstream is empty"

if [ "$SELF_UPDATE" = 1 ]; then
  ak self-update --beta --yes >/dev/null 2>&1 || echo "sync-agentkit: ak self-update failed; continuing with $(ak --version)" >&2
fi

if [ -z "$TO" ]; then
  TO="$(ak changelog --kit engineer --channel beta --json | node -e '
    let raw = ""; process.stdin.on("data", (c) => (raw += c)).on("end", () => {
      const releases = JSON.parse(raw).data.releases || [];
      const hit = releases.find((r) => (r.components || []).some((c) => c.target === "kit-engineer"));
      process.stdout.write(hit ? hit.version : "");
    });')"
  [ -n "$TO" ] || die "could not resolve the latest beta engineer release"
fi

if [ "$TO" = "$FROM" ]; then
  echo "sync-agentkit: already at AgentKit engineer $FROM; nothing to do"
  exit 0
fi
if [ "$BRANCH" = 1 ]; then
  SYNC_BRANCH="sync/agentkit-$TO"
  if git show-ref --verify --quiet "refs/heads/$SYNC_BRANCH" \
    || { git remote get-url origin >/dev/null 2>&1 && [ -n "$(git ls-remote --heads origin "$SYNC_BRANCH")" ]; }; then
    echo "sync-agentkit: $SYNC_BRANCH already exists; review or merge that sync before running again"
    exit 0
  fi
fi
echo "sync-agentkit: $FROM -> $TO"

if [ "$DRY_RUN" = 0 ] && ! ak whoami >/dev/null 2>&1; then
  [ -n "${AGENTKIT_API_KEY:-}" ] || die "not signed in to AgentKit and AGENTKIT_API_KEY is unset"
  ak login --no-interactive >/dev/null || die "ak login with AGENTKIT_API_KEY failed"
fi

if [ "$BRANCH" = 1 ]; then
  git switch -c "$SYNC_BRANCH" >/dev/null || die "cannot create $SYNC_BRANCH"
fi

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

for version in "$FROM" "$TO"; do
  ak kit init engineer --beta --version "$version" --target pi --build-only \
    --out "$WORK/$version" --no-interactive >"$WORK/build-$version.log" 2>&1 \
    || { cat "$WORK/build-$version.log" >&2; die "ak kit init failed for $version"; }
  [ -d "$WORK/$version/engineer/.pi" ] || die "unexpected build layout for $version (no engineer/.pi)"
done

STATUS=0
APPLY=0
APPLY_ARGS=()
[ "$DRY_RUN" = 0 ] || APPLY_ARGS+=(--dry-run)
node scripts/sync-agentkit-apply.mjs "$WORK/$FROM/engineer/.pi" "$WORK/$TO/engineer/.pi" \
  --report "$WORK/files.md" "${APPLY_ARGS[@]}" >/dev/null || APPLY=$?
case "$APPLY" in
  0) ;;
  3) STATUS=2 ;;
  # The script writes its errors, and the report when it cannot save it, straight to stderr: nothing
  # here depends on another file that might not be writable.
  4) cat "$WORK/files.md" >&2 2>/dev/null || true
     die "applying $FROM -> $TO stopped; some files were changed: see 'Applied' and 'Not applied' above, and undo with the git restore command shown there. The baseline is still $FROM" ;;
  *) cat "$WORK/files.md" >&2 2>/dev/null || true
     die "applying $FROM -> $TO failed (exit $APPLY); no file was changed, see the errors above" ;;
esac

if [ "$DRY_RUN" = 1 ]; then
  cat "$WORK/files.md"
  echo "sync-agentkit: dry run, nothing was changed"
  exit "$STATUS"
fi
printf '%s\n' "$TO" > .agentkit-upstream

check() {
  local name="$1"; shift
  if [ "$CHECKS" = 0 ]; then
    echo "- $name: skipped"
  elif "$@" >"$WORK/check.log" 2>&1; then
    echo "- $name: pass"
  else
    STATUS=2
    echo "- $name: FAIL"
    echo '  ```'
    tail -n 40 "$WORK/check.log" | sed 's/^/  /'
    echo '  ```'
  fi
}

CONFLICTS="$(git grep --untracked -l -e '^<<<<<<< pi-light-kit' -- . ':!node_modules' || true)"
[ -z "$CONFLICTS" ] || STATUS=2

{
  echo "# Sync AgentKit engineer $FROM -> $TO"
  echo
  echo "Changelog: https://releases.agentkit.best/changelog/beta/$TO/kit-engineer.md"
  echo
  echo "## Checks"
  echo
  check "cross-reference guard" python3 extensions/kit-runtime/scripts/validate-skill-crossrefs.py skills \
    --mentions skills agents rules extensions --allow-file scripts/agentkit-name-map.json
  check "pnpm test" pnpm test
  check "pnpm typecheck" pnpm typecheck
  echo
  echo "## Files with conflict markers"
  echo
  if [ -n "$CONFLICTS" ]; then printf -- '- %s\n' $CONFLICTS; else echo "- none"; fi
  echo
  sed 's/^# AgentKit sync: file changes$/## File changes/; s/^## /### /; s/^### File changes$/## File changes/' "$WORK/files.md"
} > sync-report.md

echo "sync-agentkit: report written to $ROOT/sync-report.md"
exit "$STATUS"
