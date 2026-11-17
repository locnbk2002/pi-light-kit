// Child-run detection, matching pi-light's rule: one-shot jobs (-p/--print, including headless
// subagents) and herdr subagent panes (PI_SUBAGENT_ID set) keep their own policy, so the routing
// workflow never activates there.

export function isOneShotInvocation(argv: readonly string[] = process.argv.slice(2)): boolean {
  const end = argv.indexOf('--');
  const options = end < 0 ? argv : argv.slice(0, end);
  return options.includes('-p') || options.includes('--print');
}

export function isHerdrSubagentChild(env: NodeJS.ProcessEnv = process.env): boolean {
  return typeof env.PI_SUBAGENT_ID === 'string' && env.PI_SUBAGENT_ID.length > 0;
}

export function isChildRun(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): boolean {
  return isOneShotInvocation(argv) || isHerdrSubagentChild(env);
}
