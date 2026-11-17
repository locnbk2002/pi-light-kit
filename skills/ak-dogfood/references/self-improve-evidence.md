# Self-improve evidence

Read this only when the run has `--evidence <event-ids>`. The ids come from the review
command `/self-improve status` prints for a skill that crossed its threshold: one
strong signal, or the same weak fingerprint in at least two sessions, within seven
days, for a digest that is still installed.

## Event fields

Events live in the pi-light-kit state folder; read them through
`scripts/self-improve.cjs`, never by path. Every event has exactly these fields:

| Field | Meaning |
|---|---|
| `schema_version` | `1`. Any other value is invalid. |
| `event_id` | `sie_` + 16 hex; the value passed to `--evidence` (comma-separated). |
| `recorded_at` | When the session ended, ISO 8601 UTC. |
| `session_ref`, `project_ref` | Opaque `ses_` / `prj_` refs. They identify, they do not locate; never try to resolve them yourself. |
| `runtime`, `session_kind` | `pi`; `main` or `subagent`. |
| `skill.id`, `skill.digest` | The invoked skill and `sha256:` of the `SKILL.md` that session loaded, or `unresolved` when that version cannot be established (no note of it in the session and the file changed since, or two versions were read in one session). An `unresolved` event never counts toward the threshold. |
| `signal.type` | `none`, `denied_tool_call`, `user_interrupt`, `task_failure`, `explicit_dogfood`, `tool_error`, `retry`. |
| `signal.error_class` | Closed category of the type: `user_denied`, `policy_denied`, `hook_block`, `aborted`, `model_error`, `output_limit`, `skill_resource`, `timeout`, `not_found`, `edit_mismatch`, `command_failed`, `unclassified`, `repeated_call`, `none`. |
| `signal.strength` | `strong` (only `tool_error/skill_resource`: a failing call that targets the skill's own folder), `weak`, or `observation`. |
| `signal.count` | How often the signal occurred in that session. |
| `fingerprint` | `fp_` + 16 hex over skill, digest, signal type and error class. |
| `evidence_refs` | Up to 8 pointers into that session's file: `kind`, 1-based `line`, `tool`. |

Events carry no prompt or transcript text, tool input or output, secret or path. The
reader drops any stored line that has another field or a value outside these enums
and counts it as invalid; never try to recover such a line.

## Read and validate

Run the script with `node` from this skill's folder.

1. Read the events with `node scripts/self-improve.cjs history --skill <name> --json`
   and keep only the listed ids. When the command fails, report "self-improve events
   not readable: <reason>" and stop; do not fall back to the live session.
2. Mark an id invalid, with the reason, when it is not in that output or names
   another skill than `--skill`.
3. Compare each event's `skill.digest` with the copy the review would change
   (`sha256sum <skill>/SKILL.md`). A different digest means the events are about
   another copy or version of the skill; say so and lower that finding's confidence
   instead of dropping it. `unresolved` gives no comparison.
4. Check what the events point at with
   `node scripts/self-improve.cjs evidence <id>[,<id>...] --json`. It prints facts
   about each ref and never the transcript text, because a tool result can hold a
   credential in any shape: for a failed result the tool, the size of the output and
   the exit code when one is stated; for an assistant turn its stop reason; for a
   repeated call that the same call had already failed. A ref whose line is gone or
   no longer matches is `mismatch`, `unreadable` or `session_unavailable`; lower the
   finding's confidence for it. Do not open a session file to read what the facts
   leave out, in this mode or to work around it.
5. Find the cause in the skill, not in the transcript: read the skill's current
   files and look for the text that would produce this pattern of signals (a command
   or path that fails, a step that leads into a guarded path, a missing default that
   makes the agent retry). When the skill text does not explain the pattern, say so;
   the finding is then environment or one-off, or needs a live dogfood run of the
   skill to observe.
6. With no valid event left, write the report with "no valid evidence" and no
   proposals.

## Review

- The fingerprint groups events; it does not prove a root cause. Recurrence is the
  number of distinct `session_ref` values with the same fingerprint.
- Attribution is a heuristic: a signal is recorded against the skill most recently
  invoked before it, so the trouble may belong to the task and not to the skill.
- Classify each group with the four finding classes of `session-review.md`. A
  `denied_tool_call`, `user_interrupt` or `task_failure` alone is weak evidence: it
  becomes a skill defect or a preventable agent mistake only when the skill text
  plausibly caused it (cite the `file:line`); otherwise class it environment or
  one-off. `hook_block` and `policy_denied` usually mean the skill steers the agent
  into a guarded path; `model_error` is almost always environment.
- Each finding cites its event ids as evidence refs. Never invent an id, a session
  detail or an error message; the events and their facts carry none.

## Outcome

`--apply` is refused in this mode with one line naming the follow-up. After the report,
tell the user the decision commands; run one only when the user asks:

| Decision | Command | Effect |
|---|---|---|
| Accept a proposal | `/self-improve review approve <skill>` | Records the approval and silences the nudge. Changes no file; apply the hunk through this skill's lanes. |
| Not a skill problem | `/self-improve review reject <skill>` | Silences the nudge until the skill's digest changes. |
| Later | `/self-improve review defer <skill> --days <n>` | Silences the nudge for that long (default 14 days). |

When two versions of one skill id are screened, each command needs
`--digest <prefix>` (the short digest `status` prints) and decides that version only.

A proposal for a skill the user does not own stays a proposal. A check that cannot
finish is `not run` or `inconclusive`, never an error and never a verified
improvement.
