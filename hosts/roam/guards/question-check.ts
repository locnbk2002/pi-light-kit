// What a web search may send: a question that seems to hold no secret. The tool belongs to the optional plugin
// `locbt.web-search`. An agent may change that plugin's files after a yes, which "Approve automatically" gives by itself;
// the kit's files it may never change. So the check runs here, in the gate, with the code of the kit's folder, and the
// plugin's tool can be used only while a gate locks it.
//
// A question that does not pass is refused and never becomes a question to a person: "Approve automatically" would answer
// that one with yes.
//
// The check itself is the search script's, `scripts/web-search/question-check.mjs`. It finds its own parts by
// `import.meta`, which Pi Roam cannot build into a plugin, and `import()` in a plugin takes only packages. So Node loads
// it from the kit's folder, once per worker. When that fails nothing is searched.

import { createRequire } from 'node:module';
import type { JsonObject } from '@earendil-works/pi-roam/v1';

/** Why a question may not be sent; `null`: it may. */
export type QuestionCheck = (question: unknown) => { readonly message: string } | null;

export const questionCheck = (kit: string): QuestionCheck => {
  const load = createRequire(`${kit}/package.json`);
  return (question) => (load('./scripts/web-search/question-check.mjs') as { readonly questionProblem: QuestionCheck }).questionProblem(question);
};

/** Why a search with these arguments does not run; `undefined`: it may. A check that does not run lets nothing through. */
export function searchProblem({ question, ...more }: JsonObject, check: QuestionCheck): string | undefined {
  // Anything else in the call would leave unchecked.
  if (Object.keys(more).length > 0) return 'It takes a question and nothing else. Nothing was sent.';
  try {
    return check(question)?.message;
  } catch {
    return 'The check for secrets did not run, so nothing was sent. Do not try again. Tell the person.';
  }
}
