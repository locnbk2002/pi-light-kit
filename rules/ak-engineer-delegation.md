# Delegation in pi-light

Skills describe delegation abstractly. In this harness, map it onto the real tools as follows.

## Spawning
- "delegate_agent capability(subagent_type=X, prompt=P)" means
  `subagent({ agent: X, task: "solutionSpace: …\n" + P })`.
- Start every task with a `solutionSpace:` line that states how open the solution is, for example
  `solutionSpace: fix given`, `solutionSpace: compare approaches`, or `solutionSpace: investigate only`.
- There is no `Agent` tool. Use `subagent`.

## Waiting for results
- In interactive sessions, `subagent` is fire-and-forget. Spawn every independent child first, then either
  do independent work or end the turn.
- Merge only after each child's result steer message has arrived. Never summarize a result you have not
  received, and never poll (no sleep loops, log tails, or status checks).
- In one-shot runs (`pi -p`, including any headless child), `subagent` waits and returns the child's result
  as its tool result, so merge right away.

## Counsel and advice
- `kongming` means `subagent({ agent: "counsel", … })`.
- When the checkpoint reviews work the controller produced, also pass the reviewer `model` that the
  `locbt_workflow` cross-family review line names, so the review comes from a different model family.
- Interactive interviews use `agent: "advisor"`. Outside herdr that agent is refused;
  run the interview inline with `ask_user` instead.

## Scope and safety
- `subagent` works inside and outside herdr. Outside herdr it runs as a background process with no pane;
  its log is the only live view.
- Children have the same permissions as the controller. Give each child a disjoint file scope and name
  the files it owns in the task, so parallel children never edit the same file.
- Children load the controller's permission policy but decide their own `ask`s (pi-light does not
  forward them to the controller). Auto-approve is per process, set by the `--auto-approve` flag or
  `/permission-system:auto-approve`, never in a config file; children get it only when launched with
  the flag (e.g. `PI_HERDR_PI_BIN` pointing at a wrapper that adds it). Explicit `deny` rules still block. A child lists any denied
  action under "Blocked actions"; redo it in the controller only if it is truly needed.
