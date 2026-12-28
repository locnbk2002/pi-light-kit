---
name: worktree
description: "Create, inspect and clean isolated git worktrees, including monorepo and submodule workflows."
when_to_use: "Invoke for feature isolation, health audits or stale cleanup."
category: workflow
keywords: [worktree, parallel, monorepo, isolation]
argument-hint: "[feature-description] OR [project] [feature]"
metadata:
  author: agentkit
  version: "1.1.1"
---

# Git Worktree

Create an isolated git worktree for parallel feature development.

## Workflow

### Step 1: Get Repo Info

Reuse current repository/worktree evidence if unchanged. Check whether an appropriate worktree already exists before creating another.

```bash
node scripts/worktree.cjs info --json
```

Parse JSON response for: `repoType`, `baseBranch`, `projects`, `worktreeRoot`,
`worktreeRootSource`, `dirtyState`, `dirtyDetails`.

### Step 2: Detect Branch Naming Mode

**Check for exact branch name first:**
If caller provides a pre-formed branch name (contains uppercase letters, issue tracker keys like `ABC-1234`, forward slashes for multi-segment conventions like `user/type/feature`, or explicitly says "use this exact branch name"):
→ Use `--no-prefix` flag — skip Step 3, pass name directly as slug.
Examples:
- `"ND-1377-cleanup-docs"` → `--no-prefix` → branch `ND-1377-cleanup-docs`
- `"kai/feat/604-startup-option"` → `--no-prefix` → branch `kai/feat/604-startup-option`

**Otherwise, detect prefix from description:**
- "fix", "bug", "error", "issue" → `fix`
- "refactor", "restructure", "rewrite" → `refactor`
- "docs", "documentation", "readme" → `docs`
- "test", "spec", "coverage" → `test`
- "chore", "cleanup", "deps" → `chore`
- "perf", "performance", "optimize" → `perf`
- Default → `feat`

### Step 3: Convert to Slug

**Skip if `--no-prefix` was chosen in Step 2.**

"add authentication system" → `add-auth`
"fix login bug" → `login-bug`
Max 50 chars, kebab-case.

### Step 4: Handle Monorepo

If `repoType === "monorepo"` and project not specified, use ask_user capability:
```javascript
ask_user capability({
  questions: [{
    header: "Project",
    question: "Which project for the worktree?",
    options: projects.map(p => ({ label: p.name, description: p.path })),
    multiSelect: false
  }]
})
```

### Step 5: Execute

**Monorepo:**
```bash
node scripts/worktree.cjs create "<PROJECT>" "<SLUG>" --prefix <TYPE>
```

**Standalone:**
```bash
node scripts/worktree.cjs create "<SLUG>" --prefix <TYPE>
```

**Options:**
- `--prefix` - Branch type: feat|fix|refactor|docs|test|chore|perf
- `--base <branch>` - Override auto-detected base branch (default: dev→develop→main→master)
- `--checkout-submodules` - Run `git submodule update --init --checkout --recursive` in the new worktree after create
- `--no-prefix` - Skip branch prefix and preserve original case and slashes (for Jira keys, multi-segment branches like `user/type/feature`)
- `--worktree-root <path>` - Override default location (only if needed)
- `--json` - JSON output
- `--dry-run` - Preview

### Step 6: Install Dependencies

Install only when the requested work needs dependencies and the worktree lacks a usable environment. Use the repository's package manager and lockfile-preserving command. These are manager examples, not a mandatory setup checklist:
- `bun.lock` → `bun install`
- `pnpm-lock.yaml` → `pnpm install`
- `yarn.lock` → `yarn install`
- `package-lock.json` → `npm install`
- `poetry.lock` → `poetry install`
- `requirements.txt` → `pip install -r requirements.txt`
- `Cargo.toml` → `cargo build`
- `go.mod` → `go mod download`

Track commands/PIDs/ports for any background processes started in the worktree and stop only owned processes before removal. Inspect dirty files and nested repositories before cleanup; preserve uncommitted/user data and obtain specific authorization before destructive removal.

## Commands

| Command | Usage | Description |
|---------|-------|-------------|
| `create` | `create [project] <feature>` | Create worktree |
| `remove` | `remove <name-or-path> [--force]` | Remove a clean worktree; refuses changed, untracked, or ignored files unless `--force` (`--dry-run` lists them) |
| `info` | `info` | Repo info with worktree location |
| `list` | `list` | List worktrees |
| `status` | `status` | Inspect worktree health, normalized paths, and base-branch divergence |
| `prune` | `prune` | Clean stale worktree metadata (`--dry-run` supported) |

## JSON Output Fields

When using `--json`, the command surfaces these high-signal fields:

| Field | Description |
|-------|-------------|
| `baseBranch` | Branch the worktree is based on |
| `baseBranchSource` | `"explicit"` (from `--base`) or `"auto-detected"` |
| `checkoutSubmodules` | Whether create will initialize submodules after checkout |
| `currentWorktree` | Current worktree health record from `status --json` |
| `worktrees` | Normalized worktree records from `list --json` or `status --json` |
| `entries` | Prune output lines from `prune --json` |
| `worktreePath` | Absolute path to the created worktree |
| `worktreeRootSource` | How location was determined: `--worktree-root flag`, `pikit project config`, `pikit user config`, `WORKTREE_ROOT env`, `superproject (<name>)`, `monorepo internal`, or `sibling directory` |
| `uncommittedChanges` | `{status, path}` porcelain entries a `remove` would lose: under `wouldRemove` for `--dry-run`, under `error` when `WORKTREE_DIRTY` refuses the removal |
| `warnings` | Non-fatal notices, e.g. an absolute `worktree.root` in project config being skipped |

## Notes

- Script auto-detects superproject, monorepo, and standalone repos
- Default worktree location, highest priority first: `--worktree-root` flag > `worktree.root` in project `.pikit.json` > `worktree.root` in user `~/.pi/agent/pi-light-kit/.pikit.json` (`$PI_KIT_HOME/.pikit.json` when set) > `WORKTREE_ROOT` env var > superproject > monorepo > sibling
- Use `--worktree-root` only to override defaults
- Use `--base` for long-lived variant branches (e.g., `main-dsl`) that diverge from auto-detected base
- `status` normalizes the main checkout path in submodule repos before reporting worktree health
- `prune --dry-run` is the safe first pass when auditing stale metadata
- Env templates (`.env*.example`) auto-copied with `.example` suffix removed

## Configuring a default worktree root

Persist a default so `create` never has to pass `--worktree-root` by hand. Edit
the JSON by hand (merge into any existing keys):

```json
{ "worktree": { "root": "../my-app-worktrees" } }
```

- **Project scope** (`<repo>/.pikit.json`) only honors a
  **relative** path, resolved against the project root — never `process.cwd()`.
  An absolute value there is skipped with a warning and resolution falls
  through to the next scope, because a committed project config can arrive
  from an untrusted clone.
- **User scope** (`~/.pi/agent/pi-light-kit/.pikit.json`, or `$PI_KIT_HOME/.pikit.json`) accepts either a relative path
  (also resolved against the project root) or an absolute path, which is the
  right choice for a portable-drive or external-volume worktree layout.
- The `WORKTREE_ROOT` environment variable still works, but now ranks below
  both config scopes — set it for a one-off session override, use
  `worktree.root` for anything you want to persist.
- `--worktree-root` on the CLI always wins over every other source.

## Reviewing a merge request or pull request

Do not use `create` for review: a branch name can be stale or missing, and `create`
then makes a new branch from the base. `code-review` instead fetches the exact head
commit, checks it out detached under this skill's `worktreeRoot` (`info --json`), and
verifies the commit with its `scripts/review-checkout.sh` (see
`code-review/references/input-mode-resolution.md`).

**Not for bare-repo dotfiles:** a bare repository whose work-tree is `$HOME`
has no normal checkout to branch from; do not run this skill there.

## Workflow Position

**Typically precedes:** `/skill:cook` (implement in worktree), `/skill:fix` (fix in worktree), `/skill:code-review` (supplies the root for MR/PR review checkouts)
**Setup skill** — creates isolated environment before implementation.
