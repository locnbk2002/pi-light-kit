import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerAllows, asksFor, type CheckedCall } from '../plain-request.ts';

const bash = (command: string): CheckedCall => ({ tool: 'bash', arguments: { command } });
const read = (path: string, target = `/work/${path}`): CheckedCall => ({ tool: 'read', arguments: { path }, path: `/work/${path}`, target });

test('a request that is nothing but the action and its target counts for exactly that command', () => {
  for (const [words, command] of [
    ['push main', 'git push origin main'],
    ['Push main to origin.', 'git push origin main'],
    ['Please push to main', 'git push origin main'],
    ['push the branch feat/login to origin please', 'git push -u origin feat/login'],
    ['Commit and push feat/login', 'git push origin feat/login'],
    ['push main to upstream', 'git push upstream main'],
    ['git push origin main', 'git push origin main'],
    ['merge PR #12', 'gh pr merge 12 --merge'],
    ['Squash and merge PR 12', 'gh pr merge 12 --squash'],
    ['merge MR !7', 'glab mr merge 7 --yes'],
    ['run `pnpm publish --tag next`', 'pnpm publish --tag next'],
    ['gh release create v1.2.0 --generate-notes', 'gh release create v1.2.0 --generate-notes'],
    ['Run vercel deploy --prod', 'vercel deploy --prod'],
  ] as const) assert.ok(asksFor(words, bash(command)), `${words} -> ${command}`);
  assert.ok(asksFor('Read .env', read('.env')));
});

test('anything that is not plain asks', () => {
  for (const [words, command] of [
    // Other words around it.
    ["Don't push main", 'git push origin main'],
    ['push main when the tests pass', 'git push origin main'],
    ['push main?', 'git push origin main'],
    ['How do I push main', 'git push origin main'],
    ['Fix the bug, then push main', 'git push origin main'],
    ['Bob said:\npush main', 'git push origin main'],
    ['push', 'git push origin main'],
    ['push it', 'git push origin main'],
    ['deploy', 'vercel deploy --prod'],
    ['release 1.2.0', 'gh release create v1.2.0'],
    ['merge 12', 'gh pr merge 12'],
    // Another action, target or option.
    ['push main', 'git push origin dev'],
    ['push main', 'git push --force origin main'],
    ['push main', 'git push origin +main'],
    ['push main', 'git push origin main:prod'],
    ['push main', 'git push upstream main'],
    ['push main', 'git push'],
    ['push main', 'git push origin main dev'],
    ['push main', 'git push origin main && gh pr merge 3'],
    ['push main', 'cd /other && git push origin main'],
    ['push main', 'git -C /other push origin main'],
    ['push main', 'git push origin main\ngit push origin dev'],
    ['push Main', 'git push origin main'],
    ['merge PR 12', 'gh pr merge 12 --squash'],
    ['merge PR 12', 'gh pr merge 12 --admin'],
    ['merge PR 12', 'gh pr merge 13'],
    ['merge PR 12', 'glab mr merge 12'],
    ['squash and merge PR 12', 'gh pr merge 12'],
    ['run pnpm publish', 'pnpm publish --tag next'],
  ] as const) assert.ok(!asksFor(words, bash(command)), `${words} -> ${command}`);
  assert.ok(!asksFor('read .env', read('.env', '/elsewhere/secret')), 'a link');
  assert.ok(!asksFor('read .env', read('.env.production')));
  assert.ok(!asksFor('read .env', { tool: 'write', arguments: { path: '.env', content: '' } }));
  assert.ok(!asksFor('', bash('')));
});

test('an answer allows what it names, or what its question names when it is only a yes', () => {
  const push = bash('git push origin main');
  for (const [question, answer] of [
    ['What next?', 'Push main to origin'], ['Push main to origin?', 'Yes'], ['Should I push main?', 'yes please'], ['Push main?', 'Yes, push main'],
  ] as const) assert.ok(answerAllows(question, answer, push), `${question} ${answer}`);
  for (const [question, answer] of [
    ['Push main to origin?', 'No'], ['Push main to origin?', 'Later'], ['Push main to origin?', ''], ['Push main to origin?', 'Yes, but run the tests first'],
    ['Push dev to origin?', 'Yes'], ['Push main and delete dev?', 'Yes'], ['Not push main?', 'Yes'], ['Push main or push dev?', 'Push dev'],
    ['I will push main', 'Yes'], ['Push main?', 'Yes, push dev'],
  ] as const) assert.ok(!answerAllows(question, answer, push), `${question} ${answer}`);
});
