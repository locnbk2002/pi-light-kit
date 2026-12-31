// The gate's approvals with one more way to a yes: the owner's own words, when they plainly name the call. Everything else
// goes on to the question, as before. It never opens what the gate refuses: that is decided before anybody is asked.
import type { Context, EpochMs, PersonId, RequestId, SessionId } from '@earendil-works/pi-roam/v1';
import { chord, type ConversationId } from '@earendil-works/pi-roam/v1/worker';
import type { OpenHarness } from '@earendil-works/pi-roam/v1/worker/harness';
import { Answers } from '../approvals/contract.ts';
import type { Approvals, Question } from '../guards/approvals.ts';
import { RISKS } from '../guards/rules/risks.ts';
import { isGuarded } from '../guards/tool-rules.ts';
import { useIn, type Words, wordsIn } from './authority.ts';
import { answerAllows, asksFor } from './plain-request.ts';

/** What words can allow. Changes to Pi Roam, access, whole machines and unknown programs ask every time. */
const NAMEABLE: ReadonlySet<string> = new Set([RISKS.push, RISKS.merge, RISKS.release, RISKS.publish, RISKS.deploy, RISKS.credentials]);

const canBeNamed = ({ call, risks, basis, code }: Question) =>
  isGuarded(call.name) && risks.length > 0 && risks.every((risk) => NAMEABLE.has(risk)) && basis === undefined && code === undefined;

export function withSpokenYes(session: SessionId, harness: () => OpenHarness | undefined, approvals: Approvals): Approvals {
  /** Whether the owner said these words, they still count, and they plainly ask for the call. */
  const allows = async (words: Words, { call, arguments: args, path, target }: Question, context: Context): Promise<boolean> => {
    const checked = { tool: call.name, arguments: args, path, target };
    if (words.kind === 'request' && !asksFor(words.text, checked)) return false;
    return chord(async (ctx) => {
      const server = await ctx.get(Answers, { session });
      if (words.kind === 'request') return server.ownerSaid({ person: words.person as PersonId, at: words.acceptedAt as EpochMs }, ctx);
      const answer = await server.ownerAnswered({ request: words.request as RequestId }, ctx);
      return answer !== null && answerAllows(answer, checked);
    }, context);
  };
  const find = async (question: Question, conversation: ConversationId, context: Context): Promise<Words | undefined> => {
    for (const words of (await harness()?.durable.commit((tx) => wordsIn(tx, conversation), context)) ?? []) {
      if (await allows(words, question, context)) return words;
    }
    return undefined;
  };

  return {
    ...approvals,
    decide: async (question, api, context) => {
      // A call somebody was asked about waits for that answer.
      const words = canBeNamed(question) && !(await approvals.wasAsked(api, context)) ? await find(question, api.conversationId, context) : undefined;
      if (words === undefined) return approvals.decide(question, api, context);
      return {
        kind: 'run',
        // Uses the words up, so that no second call runs on them.
        spoken: async (soon) => (await allows(words, question, soon)) && (await harness()?.durable.commit((tx) => useIn(tx, api.conversationId, words), soon)) === true,
      };
    },
  };
}
