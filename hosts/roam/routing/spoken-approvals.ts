// The gate's approvals with one more way to a yes: the owner's own words, when they plainly name the call. Everything else
// goes on to the question, as before. It never opens what the gate refuses: that is decided before anybody is asked.
import type { Context } from '@earendil-works/pi-roam/v1';
import type { Tx } from '@earendil-works/pi-roam/v1/worker';
import type { Approvals, Question } from '../guards/approvals.ts';
import { RISKS } from '../guards/rules/risks.ts';
import { isGuarded } from '../guards/tool-rules.ts';
import { useIn, type Words, wordsIn } from './authority.ts';
import { asksFor } from './plain-request.ts';

/** What words can allow. Changes to Pi Roam, access, whole machines and unknown programs ask every time. */
const NAMEABLE: ReadonlySet<string> = new Set([RISKS.push, RISKS.merge, RISKS.release, RISKS.publish, RISKS.deploy, RISKS.credentials]);

const canBeNamed = ({ call, risks, basis, code }: Question) =>
  isGuarded(call.name) && risks.length > 0 && risks.every((risk) => NAMEABLE.has(risk)) && basis === undefined && code === undefined;

export type SpokenSources = {
  /** Whether the session's agents have the workflow now. */
  readonly on: () => boolean;
  /** A commit of the session; `undefined` while it is not open. */
  readonly commit: <T>(run: (tx: Tx) => Promise<T>, context: Context) => Promise<T | undefined>;
  /** Whether the words are the owner's, and nothing was archived since. */
  readonly ownerSaid: (words: Words, context: Context) => Promise<boolean>;
};

export function withSpokenYes({ on, commit, ownerSaid }: SpokenSources, approvals: Approvals): Approvals {
  /** Whether the words plainly ask for the call, where the session worked when they were said. */
  const name = (words: Words, { call, arguments: args, path, target, location }: Question) =>
    location?.machine === words.location.machine && location.folder === words.location.folder && asksFor(words.text, { tool: call.name, arguments: args, path, target });

  return {
    ...approvals,
    decide: async (question, api, context) => {
      // A call somebody was asked about waits for that answer.
      const words = on() && canBeNamed(question) && !(await approvals.wasAsked(api, context)) ? await commit((tx) => wordsIn(tx, api.conversationId), context) : undefined;
      if (words === undefined || !name(words, question) || !(await ownerSaid(words, context))) return approvals.decide(question, api, context);
      return {
        kind: 'run',
        // Uses the words up, so that no second call runs on them.
        spoken: async (before) => ((await ownerSaid(words, before))
          ? async (soon) => on() && (await commit((tx) => useIn(tx, api.conversationId, words.submission), soon)) === true
          : undefined),
      };
    },
  };
}
