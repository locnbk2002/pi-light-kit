# Verification Before Completion

Claim that something passes, is fixed or is done only with output from the command that proves
it, run after the last change that could affect the result. This applies to any wording that
implies success, and before committing, opening a PR, completing a task or delegating.

## The Gate

1. Identify the command that proves the claim.
2. Run it in full, unless you already have its output from after the last relevant change.
3. Read the full output, the exit code and the failure count.
4. If the output confirms the claim, state it with the evidence; otherwise state the actual
   status with the evidence.

## What Counts as Evidence

| Claim | Requires | Not sufficient |
|-------|----------|----------------|
| Tests pass | Test command output: 0 failures | Run from before the last relevant change, "should pass" |
| Linter clean | Linter output: 0 errors | Partial check, extrapolation |
| Build succeeds | Build command: exit 0 | Linter passing, logs look good |
| Bug fixed | Original symptom retested: passes | Code changed, assumed fixed |
| Regression test works | Red-green cycle: pass, revert fix and see it fail, restore and pass | Test passes once |
| Agent completed | VCS diff shows the changes | Agent reports "success" |
| Requirements met | Plan re-read, line-by-line checklist | Tests passing |
