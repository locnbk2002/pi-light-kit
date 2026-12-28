# Workflow Routing

Use this file when choosing the sequence for multi-step work. It is a routing
map only; load the owning `SKILL.md` before executing details.

## Core Sequences

| User intent | Sequence |
|---|---|
| Implement a feature | `/skill:brainstorm` -> `/skill:plan` -> `/skill:cook` -> `the installed test skill` -> `the installed code-review skill` |
| Execute an accepted plan | reuse its brainstorm contract -> `/skill:cook <plan-path>` |
| Quick implementation | bounded brainstorm gate -> `/skill:cook --fast` |
| Bug, error, failed test, or CI failure | opening intent frame -> `/skill:fix` |
| Investigate before deciding | `/skill:scout` -> `/skill:debug` -> `/skill:brainstorm` -> `/skill:plan` |
| Review a PR or MR | `/skill:code-review #<n>` (PR) or `/skill:code-review !<iid>` (MR) |
| Fix review feedback | `/skill:fix` with the findings, or `/skill:fix --parallel` |
| Ship a completed branch | the repository's own MR/PR skill (for example `create-mr`), else `/skill:git` |
| Update project docs | `/skill:docs update` |

## Implementation Owner

- Use `/skill:plan` when work needs architecture, phases, file ownership, or TDD
  structure.
- Read-only scout, debug, review, and explanation work may stop without an
  interactive design loop. Satisfy the brainstorm gate if it crosses into
  delivery or workspace mutation.

## Handoff Rules

- Establish the brainstorm contract, then use the domain skill for evidence and
  design, followed by the workflow owner. Example: for a React feature, route
  to `the installed frontend-development skill`, then execute through the
  installed plan skill and `/skill:cook`.
- For visual explanations, invoke the installed preview skill and follow its
  explanation routing.
- For documentation changes, invoke `/skill:docs update` and follow the installed
  documentation-management routing.
- If `find-skills` is installed and skill choice is ambiguous, invoke it for
  domain routing. Otherwise use the installed skill names and descriptions.
