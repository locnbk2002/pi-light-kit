// The stages of the workflow and the skills each one reads, for every host.
import type { TaskIntent } from './policy.ts';

export const STAGE_SKILLS: Record<string, string> = {
  advice: 'research/debug as relevant', brainstorm: 'brainstorm', plan: 'plan', implement: 'cook',
};

/** The skills a route asks the controller to read, and how to pick when there is more than one. */
const STAGE_LOAD: Record<TaskIntent, { skills: string[]; pick?: string }> = {
  advice: { skills: ['research', 'debug'], pick: '`debug` when the question is why something fails, misbehaves or is flaky; `research` otherwise' },
  brainstorm: { skills: ['brainstorm'] },
  plan: { skills: ['plan'] },
  implement: { skills: ['cook', 'debug', 'fix'], pick: '`cook` for features and planned changes; `debug` then `fix` for a bug or failure' },
};

/** Where a skill's SKILL.md is on the machine the agent works on; `undefined` when it is not there. */
export type SkillPath = (name: string) => string | undefined;

/**
 * The load instruction. A route names its stage skill; models treated a bare name as optional and
 * almost never read it, so the result says what to read, where, and when. A skill already read in
 * full this session may be reused by a follow-up in the same task, never by a new task.
 */
export function stageLoadText(intent: TaskIntent, loaded: ReadonlySet<string>, pathOf: SkillPath): string {
  const { skills, pick } = STAGE_LOAD[intent];
  const ref = (name: string) => { const path = pathOf(name); return path ? `\`${name}\` (${path})` : `\`${name}\``; };
  const done = skills.filter(name => loaded.has(name));
  const what = pick === undefined ? `read ${skills.map(ref).join('; ')}` : `read what fits (${pick}): ${skills.map(ref).join('; ')}`;
  const reuse = done.length
    ? ` Already read in full this session: ${done.map(name => `\`${name}\``).join(', ')}. A follow-up in the same task may reuse that read; a new task or a skill that has left your context needs a fresh read.`
    : '';
  return `Before your next task action, ${what}. Follow it proportionally: skip steps whose tools or flags do not apply, but do not skip the read because the task looks small.${reuse}`;
}

export function stageGuidance(intent: TaskIntent, loaded: ReadonlySet<string>, pathOf: SkillPath): string {
  const load = stageLoadText(intent, loaded, pathOf);
  return intent === 'implement'
    ? `Scoped implementation and tests enabled; proceed without routine approval. Stage skill: cook (\`debug\`/\`fix\` for bugs, \`test\`, \`code-review\` after). ${load}`
    : `Stage skill: ${STAGE_SKILLS[intent]}. ${load} Tools stay available for investigation, scratch/test scripts and plans/ Markdown; do not change project source/config/dependencies without an implementation request.`;
}
