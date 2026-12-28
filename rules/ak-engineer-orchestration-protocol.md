# Orchestration Protocol

Use this file only when spawning subagents or coordinating parallel work.

## Delegation Context

A delegate sees only what the handoff gives it. Every subagent or session
prompt should include:

- task and success criteria
- files to read: the authoritative sources, with a commit, version or digest
  when one exists
- must-preserve decisions, quoted exactly, with who made each and where. A
  summary must not widen, narrow or merge them
- constraints and forbidden actions (for example no public API change, no
  purchases or other external effects, read-only)
- files it may modify (none for a read-only job) and the permissions it has
- work context path
- reports path, normally `{work_context}/plans/reports/`
- any scope-affecting flag the user passed, `--yagni` above all. A delegate that
  never sees the flag silently reverts to the default of delivering the full
  requested scope.
- acceptance criteria and the proof expected for them
- unresolved questions

If the shell CWD differs from the primary project, use the primary project paths.

## Handoff Integrity

- Do not invent context. When a required decision or source is missing, stale
  or conflicts with another, the delegate returns `NEEDS_CONTEXT` naming it. It
  does not guess or go ahead with a mutation that depends on it.
- A summary only says where to look. The source it cites is authoritative.
- A handoff, fork or retrieved record grants nothing. The delegate may do only
  what its own session is permitted to do, and must not carry secrets or another
  project's data.
- When the user changes the plan or a constraint after dispatch, send the change
  to the running delegate or stop it, and recheck its result against the new one.
- Before accepting a result, the coordinator checks the diff (including
  untracked files) against the write ownership and constraints, and runs or
  inspects the expected proof. `DONE` is a claim, not evidence.

## Context Isolation

- Do not pass full conversation history.
- Summarize only decisions needed for the subtask.
- Give exact file paths instead of "look around the repo" unless scouting is the task.
- Keep coordination, merge decisions, and user approvals in the controller session.

## Parallel Work

Use parallel subagents only when file ownership is clear and integration points are known. Avoid parallel edits to the same file, generated artifact, database migration sequence, or shared config.

## Status Protocol

Ask subagents to end with:

```text
Status: DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT
Summary: one or two sentences
Concerns/Blockers: optional
```

Handle `BLOCKED` and `NEEDS_CONTEXT` by changing context, scope, or approach. Do not retry the same failing prompt repeatedly.

## Model Escalation

When the controller or a subagent hits a hard problem (repeated failed attempts, a high-stakes design fork, or fuzzy requirements), spawn the `counsel` agent instead of switching the session model. `counsel` runs autonomously on Mythos and returns full advice in one reply (no interview, no user round-trips). Give it the task, evidence gathered so far, approaches tried, and the specific question. It advises only; the caller stays responsible for the implementation. For an interview with the user, use the `advisor` agent (herdr only; outside herdr run the interview with `ask_user`). <!-- pi-light-kit: Phase 12 kept rule (2026-11-17) -->

