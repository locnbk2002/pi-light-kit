// The check for secrets of the search script, `scripts/web-search/question-check.mjs`. It finds its own parts by
// `import.meta`, which Pi Roam cannot build into a plugin, and `import()` in a plugin takes only packages. So Node loads
// it from the kit's folder, once per worker. When that fails nothing is searched.

import { createRequire } from 'node:module';
import type { QuestionCheck } from './tool.ts';

export const questionCheck = (kit: string): QuestionCheck => {
  const load = createRequire(`${kit}/package.json`);
  return (question) => (load('./scripts/web-search/question-check.mjs') as { readonly questionProblem: QuestionCheck }).questionProblem(question);
};
