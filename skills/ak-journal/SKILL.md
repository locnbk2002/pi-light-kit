---
name: ak-journal
description: "Write chronological technical journals that preserve work history without replacing current docs or ADRs."
when_to_use: "Invoke for session reflection or change analysis."
category: workflow
keywords: [journal, reflection, changes, session]
argument-hint: "[topic or reflection]"
metadata:
  author: agentkit
  version: "1.3.2"
---

# Journal

Capture a concise technical journal for the current session, then persist it with the first-class CLI.

Journals are work history under `<project>/plans/journals/`. They are not durable product or decision authority — record lasting decisions in the project's ADR or current docs owner.

## Workflow

1. Gather the important events: root cause, key changes, impacts, decisions, and next steps.
2. Draft a short title and body (markdown). Prefer concrete errors, paths, and outcomes over vague summaries.
3. Persist with the CLI (scriptable; no `$EDITOR`).
<!-- pi-light-kit: ak-optional -->
   If `ak` is absent, write the Markdown journal file directly (the project's journals directory, e.g. `docs/journals/YYMMDD-<slug>.md`) and skip the `ak journal validate` / `list` steps:

```bash
ak journal create "<title>" --summary "<one-line summary>" --stdin <<'EOF'
## What happened
...

## Decision
...

## Next steps
...
EOF
```

When the shell cannot take a heredoc (some Windows shells and tool runners fail on it), write the
body to a file first and pass it with `--stdin < <file>`; the result is the same.

Optional flags: `--date YYYY-MM-DD`, `--project <registry-name>`.

4. Validate when needed:

```bash
ak journal validate <slug-or-filename-stem>
```

5. AgentWiki publish from this skill is **deferred**. Report `AgentWiki publish skipped` and keep the local file as the source of truth.

6. Browse existing entries with `ak journal list` / `ak journal show <slug>`, or the Journals page in desktop/dashboard.

**Optional:** Invoke the `journal-writer` subagent when emotional honesty and failure archaeology are the point of the entry; still persist through `ak journal create`.

## Naming

Created files use `YYYY-MM-DD-<slug>.md` with `-2`, `-3`, … collision suffixes.

## Workflow Position

**Typically follows:** `/ak-cook` (journal after implementation), `/ak-fix` (journal after bug fix)
**Related:** `the engineer ship skill` (journal after shipping, engineer tier)
**Terminal skill** — no typical successor.

## Journal step — opt-out

## Automatic vs explicit invocation

Explicit `/ak-journal` and `ak journal create` are always available and are
unaffected by any preference or flag.

The **automatic** journal step at the end of the `ak-plan`, `/ak-cook`,
`/ak-fix`, `ak-ship`, and `ak-bootstrap` skills honors:
- The `--skip-journal` flag on the invoking skill.
<!-- pi-light-kit: ak-optional -->
- Journal auto-run is on unless the user passes `--skip-journal` (no preference lookup in this kit).

Precedence when a workflow decides whether to run the automatic step: flag >
project config > user config > default (`true`). When the automatic step is
skipped, workflows print one line so the intent stays visible in output:
- `journal skipped by --skip-journal` (flag), or
- `journal skipped by preference` (config).

## Local only

Journals are written locally. Publishing is not supported in this kit.

Reuse `journal.auto` already resolved by the calling workflow in this session; resolve it
only if missing or configuration changed. Explicit journal invocation remains unaffected.
