'use strict';
// Message, search-pattern and text-sink arguments are exempt from the path
// check only while no earlier shell code can redefine the command. The shell
// joins quoted and escaped pieces of a word, so `sour''ce` and `\.` source a
// script just like `source` and `.`, and must end the exemption too.
const test = require('node:test');
const assert = require('node:assert/strict');
const { analyzeToolInput, checkPrivacy } = require('../hooks/lib/privacy-checker.cjs');

// Built at runtime so the source never names a dotenv file literally.
const DOTENV = ['', 'env'].join('.');

function check(command) {
  return {
    trusted: analyzeToolInput({ command }, 'Bash').commandsTrusted,
    blocked: Boolean(checkPrivacy({ toolName: 'Bash', toolInput: { command }, options: { cwd: process.cwd() } }).blocked),
  };
}

test('a plain message or search pattern naming the file stays exempt', () => {
  assert.deepEqual(check(`git commit -m ${DOTENV}`), { trusted: true, blocked: false });
  assert.deepEqual(check(`grep ${DOTENV} README.md`), { trusted: true, blocked: false });
});

const REDEFINERS = [
  'source ./fixture',
  "sour''ce ./fixture",
  'sou""rce ./fixture',
  '\\source ./fixture',
  '\\. ./fixture',
  "'.' ./fixture",
  "$'\\x73ource' ./fixture",
  '"eval" "$x"',
  "al'ias' git=cat",
];

for (const redefiner of REDEFINERS) {
  test(`${JSON.stringify(redefiner)} ends the message and search-pattern exemptions`, () => {
    assert.deepEqual(check(`${redefiner}; git commit -m ${DOTENV}`), { trusted: false, blocked: true });
    assert.deepEqual(check(`${redefiner}; grep ${DOTENV} README.md`), { trusted: false, blocked: true });
  });
}
