---
name: ak-team
description: "Run a hub-and-spoke team of pi-light subagents for parallel research, cook, review or debug work."
when_to_use: "Invoke for three or more independent workstreams or competing hypotheses worth running in parallel."
category: workflow
keywords: [agents, parallel, subagent, worktree, collaboration]
argument-hint: "<template> <context> [--devs|--researchers|--reviewers|--debuggers N] [--plan-approval] [--delegate]"
metadata:
  author: pi-light-kit
  version: "1.0.0"
---

# Teams over pi-light subagents

<!-- pi-light-kit: kit-owned. The sync never overwrites this file; it reports upstream ak-team SKILL.md changes for review. -->

Coordinate independent workers through one lead. In pi-light the lead is the
controller session and every teammate is a `subagent` (a visible herdr pane, or a
background process outside herdr). There is no shared team runtime: the lead holds
the task list, ownership and dependencies, and every message goes through the lead
(hub and spoke). Teammates never talk to each other directly.

## Usage

```text
/ak-team <template> <context> [flags]
```

Templates: `research`, `cook`, `review`, `debug` (details in
`references/workflow-templates.md`; load only the selected one).

Flags:

- `--devs N`, `--researchers N`, `--reviewers N`, `--debuggers N`: team size
- `--plan-approval`: implementation teammates plan read-only first; the lead approves
- `--delegate`: the lead coordinates only and performs no implementation

Choose the smallest team that creates genuinely independent workstreams. For a
sequential chain, one focused check or a tight budget, use one ordinary
`subagent` instead.

## Surface mapping

The upstream templates and `references/team-coordination-rules.md` describe a
"live team surface". In pi-light it maps as follows:

| Upstream term | pi-light |
|---|---|
| Create team, roster | The lead's task list in its own context (and the plan file when one exists); teammates are named by the `name` given to `subagent` |
| Shared work, claiming, dependencies | Lead-held task list; the lead assigns each item in the teammate's task text |
| Spawn teammate | `subagent({ agent, name, cwd, task })`; pick the agent with `subagents_list` (`researcher`, `fullstack-developer`, `code-reviewer`, `debugger`, `tester`) |
| Isolated worktree | `ak-worktree create` per implementation teammate; pass its path as `cwd` |
| Direct message, follow-up | `subagent_resume({ sessionPath, message })` on that teammate's session |
| Teammate-to-teammate message | Not available; the teammate reports to the lead, the lead relays |
| Wait for updates | End the turn; each result arrives automatically as a steer message. Never poll |
| Plan approval | Teammate returns a plan and stops; the lead approves by resuming it with "approved, implement" |
| Shutdown | A finished subagent exits by itself; `subagent_interrupt` stops a stalled one |
| Team-wide broadcast | Not available; resume each affected teammate |

Every spawn starts with a `solutionSpace:` line and follows the delegation rule:
give each teammate the task, the files it may modify, acceptance criteria,
constraints, the reports path and any scope flag such as `--yagni`, and ask it to
end with `Status: DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT`.

## Lifecycle

1. **Decompose** the request into independent work with explicit outputs.
2. **Register** each item in the lead's task list: owner name, owned files (globs),
   dependencies, acceptance criteria and report destination.
3. **Isolate writers.** For `cook`, create one worktree per developer with
   `node ../ak-worktree/scripts/worktree.cjs create "<slug>" --prefix feat --json`
   and record its `worktreePath` and branch. Readers (research, review, debug) run in
   the main checkout read-only.
4. **Spawn** every independent teammate in one turn, then end the turn or do
   independent lead work.
5. **Coordinate** as results arrive: verify each claim against the files or
   evidence it cites, relay what other teammates need, and resume stalled or
   off-scope teammates with specific guidance.
6. **Integrate** sequentially: merge each developer branch into the working branch
   one at a time, resolving conflicts in the lead, after its prerequisites are done.
7. **Verify** the combined tree with the project's tests and checks; teammate
   completion messages are not proof. Review produced code with a cross-family
   reviewer (`model` as named by the workflow's cross-family review rule).
8. **Clean up** worktrees with `worktree.cjs remove <path>` after their branches are
   merged, and stop only processes this team started.
9. **Close out** with one synthesized report under the reports path and
   `/ak-journal` unless its opt-out applies.

## Lead responsibilities

The lead owns decomposition, non-overlapping ownership, dependency order,
integration, verification, user communication and cleanup. Two teammates never
own the same file; a shared file stays with the lead. With `--delegate`, the lead
does not edit, test or merge: it assigns those steps to teammates (for example a
`tester` for the combined test run) and keeps coordination, approval and synthesis.

## Teammate context

Each teammate gets only what its scope needs: the work context root and reports
path, its worktree path and branch (writers), the accepted plan or requirements,
its owned files or read-only scope, dependencies and acceptance criteria, the
repository's commit convention, and an instruction to read
`references/team-coordination-rules.md` (from this skill's directory) for
ownership, git safety and report rules. Where those rules mention a live surface,
tell the teammate: report to the lead in the final reply; the lead relays.

## Error recovery

1. Re-read the lead's task list and the teammate's last result.
2. Resume the owner with specific corrective guidance.
3. If it stays stalled, interrupt it, keep its handoff, and spawn a replacement for
   the same bounded scope.
4. Advance dependent work only after prerequisites are verified complete.

## References

- `references/workflow-templates.md`: research, cook, review and debug steps
- `references/team-coordination-rules.md`: teammate ownership, git and report rules
