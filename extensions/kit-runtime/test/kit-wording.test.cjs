'use strict';
// User-visible kit-runtime text names pi-light-kit, not AgentKit. The only
// exemption is the transition-guard notice, which names the real AgentKit
// runtime directory the kit defers to.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const RUNTIME = path.join(__dirname, '..');
const EXEMPT = /AgentKit Pi runtime directory/;

function sourceFiles() {
  const files = [path.join(RUNTIME, 'index.ts')];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(cjs|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) files.push(full);
    }
  };
  walk(path.join(RUNTIME, 'hooks'));
  return files;
}

test('no string literal in kit-runtime code says AgentKit (transition guard exempt)', () => {
  const offenders = [];
  for (const file of sourceFiles()) {
    fs.readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      for (const match of line.matchAll(/(["'`])((?:(?!\1).)*AgentKit(?:(?!\1).)*)\1/g)) {
        if (!EXEMPT.test(match[2])) offenders.push(`${path.relative(RUNTIME, file)}:${index + 1}: ${match[2]}`);
      }
    });
  }
  assert.deepEqual(offenders, []);
});

test('the schema title names pi-light-kit', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(RUNTIME, 'sidecars', 'schemas', 'kit-config.schema.json'), 'utf8'));
  assert.doesNotMatch(`${schema.title} ${schema.description}`, /AgentKit/);
});
