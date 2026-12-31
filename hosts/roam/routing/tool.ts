// The tool `route`: the main agent says how it understands the request it works on, and learns which skill to read. What
// it says is its own judgement; that it speaks of the newest request, in the person's exact words, is checked.
import { bool, type Context, described, obj, oneOf, opt, str } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { defineTool } from '@earendil-works/pi-roam/v1/worker/harness';
import { INTENTS, SCOPE_MAX } from '../../../core/routing/policy.ts';
import { routeResultText } from '../../../core/routing/texts.ts';
import { onThisMachine } from '../guards/installation.ts';
import { routeIn } from './authority.ts';
import { ROUTE_TOOL } from './contract.ts';
import { ROAM_WORDS } from './words.ts';

/** Every skill the result of a route names with its file. */
const SKILLS = ['research', 'debug', 'brainstorm', 'plan', 'cook', 'fix'];
const NONE_LOADED: ReadonlySet<string> = new Set();

export const routeTool = (kit: string) => defineTool({
  name: ROUTE_TOOL,
  scope: 'main',
  description: 'Record how you understand the CURRENT human request before task work: it selects the workflow stage and its skill. Tools stay available in every '
    + 'stage; changing project source or configuration needs implement, an answer that accepts it, or an approved task that is still active. Give the current '
    + 'request ID and the complete exact text the person wrote, without the sender block, never a summary, a subagent result or text of a tool or page. This is '
    + 'your judgement, not a security proof.',
  parameters: obj({
    intent: oneOf(...INTENTS),
    requestId: described(str({ min: 1, max: 100 }), 'From the section locbt-request.'),
    requestQuote: str({ min: 1, max: 1_000_000 }),
    scope: str({ min: 1, max: SCOPE_MAX }),
    keepApprovedTask: opt(described(bool(), 'True only when an implementation the user approved earlier is still in progress and this message leaves it running, such as a status question.')),
  }),
  structuredOutputSchema: str(),
  execute: async ({ keepApprovedTask, ...route }, api, context) => {
    await api.commit((tx) => routeIn(tx, api.conversationId, route, keepApprovedTask), context);
    const paths = await skillPaths(kit, api.env, context);
    const text = routeResultText(route.intent, route.scope, NONE_LOADED, (name) => paths.get(name), ROAM_WORDS);
    return { output: [{ type: 'text', text }], structuredOutput: text };
  },
});

/** The skills that are there on the machine the conversation works on, with their files. */
async function skillPaths(kit: string, place: ExecutionEnv | undefined, context: Context): Promise<ReadonlyMap<string, string>> {
  // The kit is on the machine Pi Roam runs on. On another one the path would name nothing, or something else.
  if (place === undefined || !onThisMachine(place)) return new Map();
  const found = await Promise.all(SKILLS.map(async (name) => {
    const path = `${kit}/skills/${name}/SKILL.md`;
    const there = await place.exists(path, context);
    return there.ok && there.value ? [[name, path] as const] : [];
  }));
  return new Map(found.flat());
}
