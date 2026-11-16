// Explicit project trust for `.pi/rules` (mirrors pi-light lib/project-trust.ts).
//
// Pi asks for a trust decision only when a project has resources from its own
// list (.pi/settings.json, extensions, skills, prompts, ...). Without any, it
// resolves trust to "yes" with no consent (`trustStore.get(cwd) ?? true`), so
// ctx.isProjectTrusted() is true for a fresh clone whose only Pi content is
// .pi/rules. Rules are injected instructions, so they need consent:
//   - Pi says untrusted (declined, saved "no", --no-approve)   -> untrusted;
//   - Pi made a real decision (gated resources exist)          -> Pi's answer;
//   - otherwise only an explicit decision counts: a saved trust.json record for
//     the project or a parent, or `--approve`/`-a` on this process's command line.
// Pi's helpers are injected by index.ts, keeping this module testable without Pi;
// a missing helper fails closed.

/** The last `--approve`/`--no-approve` before `--` (Pi's parsing: last one wins), or null. */
export function cliTrustOverride(argv = process.argv.slice(2)) {
  const end = argv.indexOf("--");
  let override = null;
  for (const arg of end < 0 ? argv : argv.slice(0, end)) {
    if (arg === "--approve" || arg === "-a") override = true;
    else if (arg === "--no-approve" || arg === "-na") override = false;
  }
  return override;
}

/**
 * @param {{ cwd?: string, isProjectTrusted?: () => boolean }} ctx
 * @param {{ argv?: string[], hasGatedResources?: (cwd: string) => boolean, savedDecision?: (cwd: string) => boolean | null }} deps
 * @returns {boolean} true only for an explicitly trusted project; any error means untrusted
 */
export function isProjectExplicitlyTrusted(ctx, deps = {}) {
  try {
    const cwd = ctx?.cwd;
    if (typeof cwd !== "string" || !cwd || typeof ctx.isProjectTrusted !== "function") return false;
    if (ctx.isProjectTrusted() !== true) return false;
    if (typeof deps.hasGatedResources !== "function" || typeof deps.savedDecision !== "function") return false;
    if (deps.hasGatedResources(cwd) === true) return true;
    if (cliTrustOverride(deps.argv) === true) return true;
    return deps.savedDecision(cwd) === true;
  } catch {
    return false;
  }
}
