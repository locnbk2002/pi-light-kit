import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mayNameCall } from '../nameable.ts';

test('words that could allow a call by themselves are told from any other message', () => {
  for (const words of ['push main to origin', 'Please merge PR 12.', 'read notes.txt', 'git push origin main', 'run `gh pr merge 12 --squash`', 'gh release create v1']) {
    assert.equal(mayNameCall(words, '/home/me'), true, words);
  }
  for (const words of [undefined, 'review this branch with two subagents', 'fix the login bug and push it', 'Go.', 'ls', 'why does it fail?', 'push main\nand deploy it']) {
    assert.equal(mayNameCall(words, '/home/me'), false, words);
  }
});
