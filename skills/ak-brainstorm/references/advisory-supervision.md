# Advisory Supervision (`--advice`)

Shared protocol for the opt-in `--advice` mode of workflow skills
(`ak-brainstorm`, `ak-plan`, `ak-cook`, `ak-fix`, `ak-code-review`,
and siblings that opt in). Each skill keeps its own
checkpoint list, then defers here for supervisor identity and model routing.

## What this is

`--advice` runs the skill under **`kongming` advisory supervision**. Kongming
returns counsel only — never code, never file edits, never comments or posts,
never gate overrides. Its agent definition grants read and search tools only and
no shell, so it cannot collect a diff or log itself. The main agent stays
responsible for every decision, edit, test, review, publication, and security
policy.

Read-only is enforced by the runtime only where the adapter supports it (the
Claude Code tool allowlist, the Codex MCP route's `-s read-only` sandbox, the
Pi runner, OpenCode 2.x permissions, and Cursor's `readonly` agent field, seen
enforced for project agents in the `cursor-agent` CLI). Cursor still lets a
`readonly` agent start another subagent that can write, so not delegating is a
prompt-level rule there. On native Codex spawns, OMP, Grok and AGY hosts
read-only as a whole is a prompt-level contract; never claim more for those
hosts.

## Supervisor identity

Always spawn the kit agent `kongming` (portable frontmatter `model: fable`).
Do not substitute the `advisor` agent for these checkpoints — those are
interview-driven and interactive. Kongming is one-shot autonomous counsel.

Invoke shape (capability names vary by runtime):

```
delegate_agent capability(
  subagent_type="kongming",
  prompt="<task, evidence, approaches tried, the exact question>",
  description="advice: <checkpoint>",
  /* model / effort: see Model routing below when the host requires them */
)
```

<!-- pi-light-kit: subagent -->
In pi-light the counsel call is fire-and-forget: end the turn or continue independent work,
and act on the advice only after its result message has arrived.

Give enough redacted context for one reply. No secrets, credentials, personal
data, or private environment values. Empty or error counsel is a non-fatal
advisory failure; authoritative skill gates still decide whether to proceed.

## Evidence the caller supplies

Kongming judges only what it can read, so the caller collects the evidence:

- **Bind it to a revision.** For a PR, record the head SHA before and after
  fetching the diff and refetch when they differ. For local work, name the
  base and HEAD, say whether staged, unstaged and untracked changes are
  included, and pass a digest of the exact patch (for example
  `git diff <base> | shasum -a 256`). A summary is context, not evidence.
- **Redact, then say what was removed.** Strip secrets, tokens and personal
  data from diffs, logs and command output, and state each omission so
  Kongming does not mistake a gap for a clean result.
- **Pass a file path the delegate can read, or inline content when small.**
  Keep evidence files outside tracked paths (for example the reports
  directory).
- **Missing or changed evidence blocks GO.** When the evidence behind a
  verdict is missing or the revision moved, ask again before acting on it.

## Reading the advisory verdict

For checkpoint questions Kongming leads with `Advisory verdict: GO |
CONDITIONAL | NO-GO`. This label is separate from review verdicts such as
`Verdict=Approve`; never copy one into the other.

- **GO** means the counsel found no blocker for the named action. The skill's
  own gates still decide.
- **CONDITIONAL** lists prerequisites. Satisfy them, record how, and ask again
  when a prerequisite changes behavior; never treat CONDITIONAL as GO.
- **NO-GO** names a blocker. Resolve it, or stop and report it under the skill's
  own failure branch.
- **Empty, error, or no verdict line** is an advisory failure, never GO.

## Model routing (detect host, then pin)

Kongming must run on the **strongest advisory tier** for the host. Detect the
active coding-agent host from the session (runtime identity, provider, or
auth mode), then apply exactly one row:

| Detected host | Model for kongming | Effort / notes |
|---------------|--------------------|----------------|
| **Claude Code with subscription / OAuth** (Claude Max or equivalent; not API-key-only) | Claude Fable via kit tier `fable` (Claude Code keeps `model: fable` on the agent) | Prefer subscription sessions — Fable is subscription-backed. If Fable is unavailable on the account, hard-stop the advice spawn and say so; do not silently fall back to Sonnet/Opus and claim `--advice` ran on Fable. |
| **Codex** | **`gpt-6-astra`** | **`low`** reasoning effort. Prefer the emitted `.codex/agents/kongming.toml` override (`model` + `model_reasoning_effort`). When the host requires an explicit model/effort on the delegate call, pass those same values. |
| **Cursor** | Emitted agent model for `fable` → **`claude-fable-5-high`** | When `delegate_agent` requires an explicit `model` argument, pass the emitted Cursor model ID. |
| **Pi** | `anthropic/claude-mythos-5-2` (from the `counsel` frontmatter) | Spawn `counsel`; it runs on `anthropic/claude-mythos-5-2` from its frontmatter. For reviews of controller work pass `model: openai-codex/gpt-6-astra`. |
| **Other / single-model hosts** (e.g. Grok) | Strongest available session model | Tell the user in one sentence that `--advice` could not pin Fable/Astra and is same-model counsel. Still spawn the counsel agent for the protocol; do not invent unavailable IDs. |

### Detection rules (practical)

1. **Prefer emitted agent config.** If the installed `kongming` agent already
   carries the correct host model (Claude `fable`, Codex `gpt-6-astra` + low,
   Cursor `claude-fable-5-high`), spawn by `subagent_type="kongming"` and let
   the runtime load that definition.
2. **When the delegate API requires an explicit model**, pin using the table
   above — do not inherit a weaker parent session model for advice checkpoints.
3. **Subscription vs API on Claude Code:** treat OAuth / subscription Max
   sessions as the Fable path. Treat API-key-only Claude sessions as "Fable
   may be unavailable"; if spawn fails or the host rejects `fable`, hard-stop
   advice rather than pretending.
4. **Never** remap Codex advice to a Claude model ID, or Claude advice to a
   GPT ID, inside skill prose. Adapters own emit-time remaps; skills only pin
   when the live call needs an explicit argument.

## Forward-carry and PR gate

When handing off to a downstream workflow skill, pass `--advice` so supervision
persists. After required CI is terminal-green on a PR, spawn kongming once more
to review the whole implementation, unless a skill (e.g. `ak-code-review`)
already owns that checkpoint. Kongming returns the assessment plus concrete
next steps; the main agent posts it on the PR and source issue (when one
exists), naming the revision it covers. Before posting, check for an existing
assessment of the same scope and revision so a handoff does not post it twice.

## Non-negotiables

- `--advice` never bypasses approval gates, tests, review blockers, branch
  protections, or security policy.
- Do not skip checkpoints because counsel was empty; record the miss and
  continue under the skill's authoritative gates.
- Do not claim Fable, Mythos or `gpt-6-astra` low was used unless the spawn actually
  targeted that tier.
