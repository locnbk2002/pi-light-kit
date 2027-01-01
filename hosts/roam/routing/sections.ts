// What the agents read in their prompt: the kit's tool map and rules, the paths for plans and reports, the workflow, and
// for the main agent the request it works on. Each is a section of its own, so that a new message changes the last, short
// one alone and the provider's prompt cache keeps the others.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CODEMODE_TOOL_NAME, type Extension, type PromptSection } from '@earendil-works/pi-roam/v1/worker';
import type { OpenHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { noRequestText, requestText, workflowText } from '../../../core/routing/texts.ts';
import { WEB_SEARCH } from '../guards/tool-rules.ts';
import { roamPromptText } from '../prompt-text.ts';
import { standingIn } from './authority.ts';
import { ROUTE_TOOL } from './contract.ts';
import { ROAM_WORDS } from './words.ts';

/** The kit's texts as they are in its folder `kit` when it loads; the tool map for an agent with the web search and without. */
export function kitTexts(kit: string): { readonly tools: string; readonly toolsWithoutSearch: string; readonly workflow: string } {
  const read = (...path: string[]) => readFileSync(join(kit, ...path), 'utf8');
  const rules = readdirSync(join(kit, 'rules')).filter((name) => name.endsWith('.md')).sort().map((name) => read('rules', name));
  const toolMap = read('hosts', 'roam', 'tool-map.md');
  const tools = (webSearch: boolean) => roamPromptText({ toolMap, rules, kitDir: kit, webSearch });
  return {
    tools: tools(true),
    toolsWithoutSearch: tools(false),
    workflow: workflowText(read('core', 'routing', 'workflow.md'), ROAM_WORDS),
  };
}

/** The day and the paths. The time is not in it: then the text would be another one at every request. */
export function sessionText(folder: string, now: Date): string {
  const two = (value: number) => String(value).padStart(2, '0');
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `Today is ${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())} (${zone}). Get the time from \`date +%y%m%d-%H%M\`.
Working folder: ${folder}
Unless the project says otherwise, plans are in \`plans/\`, reports in \`plans/reports/\` and documentation in \`docs/\`, all in the working folder.
Name a plan's folder \`plans/{time}-{slug}/\` and a report \`plans/reports/{type}-{time}-{slug}.md\`, with that time, a few descriptive words in kebab case as the slug, and the role or kind of report as the type.`;
}

/** `harness`: the session's harness once it is open. */
export function routingSections(kit: string, harness: () => OpenHarness | undefined): NonNullable<Extension['sections']> {
  const texts = kitTexts(kit);
  const has = ({ agent }: Parameters<PromptSection['render']>[0], tool: string) => agent.callable.some(({ name }) => name === tool);
  // Only scripts call the search, and with code mode off it is still among the callable tools.
  const canSearch = (input: Parameters<PromptSection['render']>[0]) => has(input, WEB_SEARCH) && input.agent.tools.some(({ name }) => name === CODEMODE_TOOL_NAME);
  return [
    { key: 'locbt-kit', render: (input) => (canSearch(input) ? texts.tools : texts.toolsWithoutSearch) },
    { key: 'locbt-session', render: (input) => (input.env === undefined ? undefined : sessionText(input.env.cwd, new Date())) },
    // Without the tool nothing can be routed, so nothing says that it has to be.
    { key: 'locbt-workflow', render: (input) => (has(input, ROUTE_TOOL) ? texts.workflow : undefined) },
    {
      key: 'locbt-request',
      render: async (input, context) => {
        if (!has(input, ROUTE_TOOL)) return undefined;
        const now = await harness()?.durable.commit((tx) => standingIn(tx, input.conversationId), context);
        if (now === undefined) return undefined;
        return now.request === undefined ? noRequestText(now.task, ROAM_WORDS) : requestText({ id: now.request.id }, ROAM_WORDS);
      },
    },
  ];
}
