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
| `<PR\|Commit\|--pending> parallel` | Diff+ | `#123 parallel`, `--pending parallel` |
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
- Pending: reuse the stated task intent or the accepted plan when already known.
  Ask for a one-line intent only if the review direction cannot be inferred and
  the user is available. In unattended runs with no intent, state the inferred
  scope and review the diff for regressions.
- Default: recent changes already in the conversation; with none, fall back to Prompt.
- Prompt: for a PR or commit choice, ask a second question for the number or hash.

### Check out a PR or MR in a worktree

When reviewing a PR or MR needs the source tree (running tests, reading files beyond the
diff, scouting edge cases), never switch the current checkout and never review a branch
name. `scripts/review-checkout.sh` (in this skill's directory) fetches the exact head commit
into a ref unique to this run, checks it out detached in a new worktree under the
`ak-worktree` root, and fails, leaving nothing behind, unless HEAD equals the SHA the
platform reports:

```bash
# PR (GitHub). pull/<n>/head also covers branches from forks.
EXPECTED="$(gh pr view <n> --json headRefOid --jq .headRefOid)"
<ak-code-review skill dir>/scripts/review-checkout.sh create pr-<n> "pull/<n>/head" "$EXPECTED"

# MR (GitLab). merge-requests/<iid>/head also covers forks.
EXPECTED="$(glab mr view <iid> -F json | node -e 'let r="";process.stdin.on("data",c=>r+=c).on("end",()=>console.log(JSON.parse(r).sha))')"
<ak-code-review skill dir>/scripts/review-checkout.sh create mr-<iid> "merge-requests/<iid>/head" "$EXPECTED"
```

`create` prints `worktree=<path>` and `ref=<ref>`; review inside that path. If `create`
fails, review the diff alone and say in the report that the source tree was not checked
out; never fall back to a branch by name. When the review ends, remove only what this run
created:

```bash
<ak-code-review skill dir>/scripts/review-checkout.sh remove "<worktree>" "<ref>"
```

`remove` never forces: a worktree with uncommitted changes is kept and reported, so report
its path to the user instead of deleting it. Never `git worktree remove --force` a review
path, and never reuse or remove another run's review worktree.

Codebase modes skip diff resolution: `codebase` hands off to
`references/codebase-scan-workflow.md`, `codebase parallel` to
`references/parallel-review-workflow.md`.

When `parallel` appears alongside a diff mode (`#PR`, `COMMIT`, or `--pending`):

- Check for `--ultra` first; combining diff `parallel` with `--ultra` is a
  hard-stop naming both modes (`references/advanced-modes.md`).
- Resolve the diff normally, then hand off to
  `references/diff-parallel-review-workflow.md` (which applies the size gate and
  falls back to single review below threshold).

## Pipeline Handoff

```
Resolved diff
  ├─ Without `parallel`:
  │    ├─ Changed files → Edge case scout
  │    ├─ Full diff → Stage 1 (Spec compliance, if plan exists)
  │    ├─ Full diff → Stage 2 (Code quality review)
  │    └─ Findings → Fix accepted issues and verify
  └─ With `parallel`:
       └─ Size gate + shard plan → Parallel shard review → Seam pass → Merged report
```

Report a missing PR or MR, an unknown commit (it may be unpushed) or an empty pending diff
instead of reviewing nothing.
