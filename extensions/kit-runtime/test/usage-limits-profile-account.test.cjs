'use strict';
// The expected Claude account comes from the first profile file that holds a
// usable oauthAccount.accountUuid; missing, malformed or UUID-less files are
// skipped.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { readClaudeProfileAccount } = require('../hooks/lib/usage-limits-cache.cjs');

function withConfigDir(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-profile-'));
  try {
    for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
    return fn({ CLAUDE_CONFIG_DIR: dir });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const account = (uuid) => JSON.stringify({ oauthAccount: { accountUuid: uuid } });

test('reads .config.json first', () => {
  withConfigDir({ '.config.json': account(' a-1 '), '.claude.json': account('b-2') }, (env) => {
    assert.equal(readClaudeProfileAccount({ env }), 'a-1');
  });
});

test('falls back to .claude.json when .config.json has no account', () => {
  withConfigDir({ '.config.json': JSON.stringify({ theme: 'dark' }), '.claude.json': account('b-2') }, (env) => {
    assert.equal(readClaudeProfileAccount({ env }), 'b-2');
  });
});

test('falls back past a malformed or blank candidate', () => {
  withConfigDir({ '.config.json': '{not json', '.claude.json': account('b-2') }, (env) => {
    assert.equal(readClaudeProfileAccount({ env }), 'b-2');
  });
  withConfigDir({ '.config.json': account('  '), '.claude.json': account('b-2') }, (env) => {
    assert.equal(readClaudeProfileAccount({ env }), 'b-2');
  });
});

test('returns empty when no candidate has an account', () => {
  withConfigDir({ '.config.json': '{}' }, (env) => {
    assert.equal(readClaudeProfileAccount({ env }), '');
  });
});
