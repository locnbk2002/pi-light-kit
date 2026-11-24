---
name: input-mode-resolution
description: How to parse code-review arguments and resolve PR number, commit hash, pending changes, or default context into a reviewable diff
---

# Input Mode Resolution

Resolve `the installed code-review skill` arguments into a diff for the review pipeline.

## Auto-Detection Rules

Parse arguments left-to-right. First match wins.

| Pattern | Mode | Example |
|---------|------|---------|
| `#\d+` | PR | `#123`, `#45` |
| GitHub PR URL | PR | `https://github.com/org/repo/pull/123` |
| `!\d+` | MR | `!123` |
| GitLab MR URL | MR | `https://gitlab.example.com/group/repo/-/merge_requests/123` |
| `[0-9a-f]{7,40}` | Commit | `abc1234`, full SHA |
| `--pending` | Pending | explicit flag |
| `codebase` | Codebase | existing mode |
| *(none + context)* | Default | recent changes |
| *(none + no context)* | Prompt | ask user via `ask_user capability` |

Input that could be a PR or a commit resolves as a PR; state the assumption. `#123` is a
GitHub PR when `git remote get-url origin` is on github.com and a GitLab MR otherwise.

## Context per mode

Resolve the diff with `gh pr diff` (PR), `glab mr diff <iid> --raw` (MR; `glab mr view <iid>`
gives title, description and target branch), `git show` (commit) or `git diff HEAD` (pending:
staged plus unstaged). Pass reviewers the intent, the full diff and the changed-file list:

- PR or MR: title, description and base (target) branch.
- Commit: commit message and parent.
- Pending: there is no commit message yet, so ask the user for a one-line intent.
- Default: recent changes already in the conversation; with none, fall back to Prompt.
- Prompt: for a PR or commit choice, ask a second question for the number or hash.

### Check out a PR or MR in a worktree

When reviewing a PR or MR needs the source tree (running tests, reading files beyond the
diff, scouting edge cases), never switch the current checkout and never review a branch
name: fetch the exact head commit the platform reports, check it out detached in a worktree
under the `ak-worktree` root, and prove the checkout matches before reviewing.

```bash
# PR (GitHub). The pull/<n>/head ref also covers branches from forks.
REF=refs/review/pr-<n>
git fetch --force origin "pull/<n>/head:$REF"
EXPECTED="$(gh pr view <n> --json headRefOid --jq .headRefOid)"

# MR (GitLab). The merge-requests/<iid>/head ref also covers forks.
REF=refs/review/mr-<iid>
git fetch --force origin "merge-requests/<iid>/head:$REF"
EXPECTED="$(glab mr view <iid> -F json | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>console.log(JSON.parse(r).sha))')"

# Both: place the worktree where ak-worktree would (worktree.root from .pikit.json, etc.).
ROOT="$(node <ak-worktree skill dir>/scripts/worktree.cjs info --json | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>console.log(JSON.parse(r).worktreeRoot))')"
WT="$ROOT/review-${REF##*/}"
git worktree add --detach "$WT" "$REF"
[ "$(git -C "$WT" rev-parse HEAD)" = "$EXPECTED" ] || { echo "review checkout is not the PR/MR head" >&2; exit 1; }
```

If the fetch fails, the head cannot be resolved, or the check fails, stop using the tree:
review the diff alone and say in the report that the source tree was not checked out. Never
fall back to creating or checking out a branch by name. When the review ends, clean up with
`git worktree remove --force "$WT" && git update-ref -d "$REF"`.

Codebase modes skip diff resolution: `codebase` hands off to
`references/codebase-scan-workflow.md`, `codebase parallel` to
`references/parallel-review-workflow.md`.

## Pipeline Handoff

```
Resolved diff
  ├─ Changed files → Edge case scout
  ├─ Full diff → Stage 1 (Spec compliance, if plan exists)
  ├─ Full diff → Stage 2 (Code quality review)
  └─ Findings → Fix accepted issues and verify
```

Report a missing PR or MR, an unknown commit (it may be unpushed) or an empty pending diff
instead of reviewing nothing.
