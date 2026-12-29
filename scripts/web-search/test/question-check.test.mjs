// Which questions may leave the machine.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { containsSecret, MAX_QUESTION_LENGTH, questionProblem, SECRET_VALUE_PATTERNS } from '../question-check.mjs';

const TOKEN = 'a1B2'.repeat(9);

test('questions about secrets pass', () => {
  for (const question of [
    'How long do OAuth refresh tokens live?',
    'How do I rotate an AWS access key?',
    'What does "Bearer authentication" mean?',
    'Where does Next.js read .env files?',
    'What is new in @earendil-works/pi-coding-agent 1.12.0 about credentials?',
    'API key docs at https://platform.example.com/docs/api-reference/authentication-2026-overview',
    'Is commit 3f2b8c9d1e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b in a release?',
    // the shape of a field, but no value
    'Explain the option --token <value> of npm',
    'What does the --password option of mysql do?',
    'What is GITHUB_TOKEN=$TOKEN in a workflow?',
    'What is the difference between Authorization: Bearer <token> and Authorization: Basic?',
    'Is the Authorization: Bearer header case sensitive?',
    'How do I set PASSWORD= in a compose file?',
    'OAuth access token: how long does it live?',
    'Password: what are the best practices in 2026?',
    'TypeScript error on { password: string, token: null }',
    'Error "Invalid token: expired" in jsonwebtoken',
    'Is api_key="YOUR_API_KEY" still how the SDK is set up?',
    'What does max_tokens: 4096 mean, and token_type=bearer?',
    'Does the tokenizer: fast option exist?',
    'What does Set-Cookie: SameSite=Lax do?',
    'Rust secret::Secret and std::token::Token',
    'Mật khẩu: làm thế nào để tạo mật khẩu mạnh?',
    // quoted placeholders, types and empty values
    'Is { "password": "<your password>" } valid JSON?',
    'What does "password": "${DB_PASSWORD}" do in compose?',
    'Helm: password: {{ .Values.password }}',
    'config: { token: "YOUR-ACCESS-TOKEN", secret: "***", password: "..." }',
    'JSON schema { "password": "string", "token": null }',
    'Why is password: "" accepted?',
    'Why does {"password":"","user":"x"} fail?',
    "Why isn't password: '' accepted? It's odd.",
    "Don't I need 'password': '<your password>' here?",
    'Is “password”: “<your password>” valid JSON?',
    'What does "password" mean in this file?',
  ]) assert.equal(containsSecret(question), false, question);
});

test('known key formats are refused', () => {
  for (const question of [
    `ghp_${TOKEN}`, `gh\u200bp_${TOKEN}`, 'AKIAIOSFODNN7EXAMPLE', `sk-proj-${TOKEN}`, `npm_${TOKEN}`,
    'postgres://me:pw@db/x', 'https://me:pw@example.com/', 'redis://:pw@cache/0',
    '-----BEGIN PRIVATE KEY-----', '-----BEGIN ENCRYPTED PRIVATE KEY-----', 'PuTTY-User-Key-File-3: ssh-ed25519',
    'what is this api key: 9f8a7b6c5d4e3f2a1b0c9d8e',
  ]) assert.equal(containsSecret(question), true, question);
});

test('a credential field or header with a value is refused, whatever the value looks like', () => {
  for (const question of [
    'login fails, password: sunshine',
    'password = hunter2',
    'why is password=abc refused',
    'my passphrase: correct horse battery',
    'DB_PASSWORD=letmein',
    'does token=abc work',
    'https://api.example.com/v1?access_token=abc&x=1',
    '{"client_secret": "short"}',
    "config({ apiKey: 'abc' })",
    "'secret' => 'abc'",
    'if password == "monkey":',
    'Authorization: Bearer abcdef',
    'Authorization: Basic bWU6cHc',
    'authorization: abcdef',
    'Proxy-Authorization: Basic bWU6cHc',
    'X-Api-Key: abc',
    'X-Auth-Token: abc',
    'Cookie: session=abc',
    'curl --token abc x',
    'mysql --password hunter',
    'pwd: qwerty',
    'ｐａｓｓｗｏｒｄ： sunshine',
    'mật khẩu: conmeo',
    'What is password=? I use password=dragon',
    'my passphrase: "the correct horse battery staple"',
    'password: "what is my dog called"',
    "passphrase = 'a cat in the hat'",
    'passphrase: `best of all worlds`',
    'passphrase: “the correct horse”',
    '{"password": "is it safe"}',
    'password: "the correct horse, never closed',
    'password: " the leading space"',
    '--password "the correct horse"',
    'Authorization: "Bearer the correct horse"',
    "I don't know why password: 'the correct horse' fails",
    // these only begin like a placeholder
    'password: $ecret', 'password: <3mydog', 'password: your-mother', 'password: example99', 'password: "xxx but longer"', 'password: (abc)def', 'password: "<b> and more"',
  ]) assert.equal(containsSecret(question), true, question);
});

test('a quoted value is seen whatever stands before and after it', () => {
  const values = ['the correct horse', ' the leading space', '!the punctuation', '...and then some', '? why', "the dog's bone", 'example of a phrase'];
  const quotes = [['"', '"'], ["'", "'"], ['`', '`'], ['“', '”'], ['‘', '’'], ['„', '“'], ['«', '»'], ['"""', '"""'], ["''", "''"], ['("', '")'], ['["', '"]'], ['"', ''], ["'", ''], ['“', '']];
  const around = [
    ['', ''], ["I don't know why ", ' fails'], ["Codex's config has ", ", and it doesn't work"], ["don't, can't: ", ''], ['it’s "odd" that ', ' isn’t read'],
    ['a 5" disk, ', ''], ['`x` and `y ', ''],
  ];
  for (const value of values) {
    for (const [open, close] of quotes) {
      for (const [before, after] of around) {
        for (const field of ['password: ', 'passphrase=', '"password": ', "'secret' => ", '“password”: ', '--password ', 'Authorization: Bearer ']) {
          const question = `${before}${field}${open}${value}${close}${after}`;
          assert.equal(containsSecret(question), true, question);
        }
      }
    }
  }
  assert.equal(containsSecret("password: 'example's the best'"), true); // that apostrophe closes nothing
  assert.equal(containsSecret('Cookie: “session=abc”'), true);
});

test('a quote after the separator always begins a value, also where it only ends a quotation', () => {
  // Telling these apart would need a guess about the rest of the question. Without the colon they pass.
  for (const question of ['What does "password:" mean in this file?', "Explain 'Authorization: Bearer' please", 'Is the header `X-Api-Key:` case sensitive?']) {
    assert.equal(containsSecret(question), true, question);
    assert.equal(containsSecret(question.replace(':', '')), false, question);
  }
});

test('the reason never repeats the question', () => {
  assert.equal(questionProblem('x'.repeat(MAX_QUESTION_LENGTH)), null);
  assert.equal(questionProblem('x'.repeat(MAX_QUESTION_LENGTH + 1)).code, 'refused');
  const { code, message } = questionProblem('password: sunshine');
  assert.equal(code, 'refused');
  assert.ok(!message.includes('sunshine'));
});

test('the check has every pattern of the security skill', () => {
  const guide = fs.readFileSync(new URL('../../../skills/security/references/secret-patterns.md', import.meta.url), 'utf8');
  const documented = [...guide.split('## Exclusion Patterns')[0].matchAll(/```\n([\s\S]*?)```/g)].flatMap(([, block]) => block.trim().split('\n'));
  assert.ok(documented.length >= 14);
  const ours = new Set(SECRET_VALUE_PATTERNS.map(({ source, flags }) => `${flags.includes('i') ? '(?i)' : ''}${source.replaceAll('\\/', '/')}`));
  for (const pattern of documented) assert.ok(ours.has(pattern), pattern);
});

test('a question of the largest size is checked quickly', () => {
  const started = Date.now();
  for (const part of ['a', 'a_', 'password', 'token ', 'a:', '"', 'x-']) containsSecret(part.repeat(MAX_QUESTION_LENGTH).slice(0, MAX_QUESTION_LENGTH));
  assert.ok(Date.now() - started < 1000, `${Date.now() - started} ms`);
});
