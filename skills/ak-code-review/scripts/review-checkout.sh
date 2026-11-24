#!/usr/bin/env bash
# Check out the exact head commit of a PR/MR in a detached worktree owned by
# this review run, and remove only that worktree afterwards.
#
# Usage:
#   review-checkout.sh create <name> <fetch-spec> <expected-sha>
#     name:         label such as pr-123 or mr-45
#     fetch-spec:   remote ref, e.g. pull/123/head (GitHub) or merge-requests/45/head (GitLab)
#     expected-sha: head commit reported by the platform
#   Prints `worktree=<path>` and `ref=<ref>`; both are unique to this run.
#
#   review-checkout.sh remove <worktree> <ref>
#     Removes the worktree (never forced) and its ref. A worktree with
#     uncommitted changes is kept and reported (exit 1).
#
# Run from inside the repository under review. Exit 0 on success, 1 on any
# failure; a failed `create` leaves nothing behind.
set -euo pipefail

die() { echo "review-checkout: $*" >&2; exit 1; }
SKILLS="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

create() {
  [ $# -eq 3 ] || die "usage: create <name> <fetch-spec> <expected-sha>"
  local name="$1" spec="$2" expected="$3" root stamp ref wt head
  [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]] || die "invalid name: $name"
  root="$(node "$SKILLS/ak-worktree/scripts/worktree.cjs" info --json \
    | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>process.stdout.write(JSON.parse(r).worktreeRoot||""))')" \
    || die "cannot resolve the worktree root"
  [ -n "$root" ] || die "cannot resolve the worktree root"
  stamp="$(date +%Y%m%d%H%M%S)-$$-$RANDOM"
  ref="refs/review/$name-$stamp"
  wt="$root/review-$name-$stamp"
  [ ! -e "$wt" ] || die "review path already exists: $wt"

  git fetch --quiet origin "$spec:$ref" || die "cannot fetch $spec"
  if ! git worktree add --quiet --detach "$wt" "$ref"; then
    git update-ref -d "$ref"
    die "cannot create the review worktree at $wt"
  fi
  head="$(git -C "$wt" rev-parse HEAD)"
  if [ "$head" != "$expected" ]; then
    git worktree remove "$wt" && git update-ref -d "$ref"
    die "fetched head $head is not the expected $expected"
  fi
  echo "worktree=$wt"
  echo "ref=$ref"
}

remove() {
  [ $# -eq 2 ] || die "usage: remove <worktree> <ref>"
  local wt="$1" ref="$2"
  [[ "$(basename "$wt")" == review-* && "$ref" == refs/review/* ]] || die "not a review checkout: $wt $ref"
  git worktree list --porcelain | grep -qxF "worktree $wt" || die "not a registered worktree: $wt"
  if [ -n "$(git -C "$wt" status --porcelain)" ]; then
    die "kept $wt: it has uncommitted changes; inspect it, then remove it by hand"
  fi
  git worktree remove "$wt" || die "cannot remove $wt"
  git update-ref -d "$ref"
}

case "${1:-}" in
  create) shift; create "$@" ;;
  remove) shift; remove "$@" ;;
  *) sed -n '2,18p' "$0"; exit 1 ;;
esac
