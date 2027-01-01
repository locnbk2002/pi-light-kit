// Shared texts (skills, agents, rules) describe tools abstractly. Each host's real tool names live
// only in its tool map: hosts/cli/ for the Pi CLI, hosts/roam/ for Pi Roam.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listFiles, ROOT } from '../agentkit-conversion.mjs';
import { isOwnedRuleFileName, scanOwnedPackageRules, scanOwnedRulesDir } from '../../extensions/kit-runtime/index.ts';
import { roamPromptText } from '../../hosts/roam/prompt-text.ts';

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

/** What only one host understands. Names of other products' tools count too: neither host has them. */
const HOST_ONLY = [
  ['Pi CLI tool', /\b(?:ask_user|route_task|subagent_(?:resume|interrupt|done)|subagents_list|caller_ping|locbt_workflow)\b/],
  ['Pi CLI tool', /`(?:subagent|browser)`|\bsubagent\(|\bbrowser (?:open|screenshot|snapshot|console|close) \{/],
  ['Pi CLI environment', /\bherdr\b|\.pi\/agent\b|\bPI_CODING_AGENT_DIR\b/i],
  ['Pi Roam tool', /\b(?:pi|locbt)__[a-z]\w*/],
  ['Pi Roam environment', /\.config\/pi\b/],
  ['Claude Code tool', /\b(?:AskUserQuestion|TodoWrite|SendMessage|Task(?:List|Get|Create|Update))\b|\bTask tool\b|\bTask\(/],
];

/** Mentions that are right on both hosts. Every entry must still be needed. */
const ALLOWED = [
  ['skills/worktree/SKILL.md', '.pi/agent', "the kit's config folder; the script uses this default on both hosts"],
  ['skills/worktree/scripts/resolve-worktree-root.cjs', '.pi/agent', 'the code and messages of that default'],
  ['skills/dogfood/SKILL.md', '.pi/agent', "lists both hosts' folders for the user's own skills"],
  ['skills/dogfood/SKILL.md', '.config/pi', "lists both hosts' folders for the user's own skills"],
  ['skills/dogfood/references/self-improve-evidence.md', '`subagent`', 'a value of the session_kind field, not a tool'],
  ['agents/planner.md', 'PI_CODING_AGENT_DIR', "looks for a script in the CLI's package folders and says what to do when it is not there"],
  ['agents/planner.md', '.pi/agent', 'the same search'],
];

const isTest = (rel) => /(^|\/)(tests?|__pycache__|node_modules)(\/|$)|\.test\.[a-z]+$/.test(rel);

function hostOnlyMentions(text) {
  const found = [];
  text.split('\n').forEach((line, index) => {
    for (const [kind, pattern] of HOST_ONLY) {
      for (const [match] of line.matchAll(new RegExp(pattern, `${pattern.flags}g`))) found.push({ kind, match, line: index + 1 });
    }
  });
  return found;
}

test('shared texts name no tool or folder that only one host has', () => {
  const offenders = [];
  const used = new Set();
  for (const base of ['skills', 'agents', 'rules']) {
    for (const file of listFiles(path.join(ROOT, base), isTest)) {
      const rel = `${base}/${file}`;
      const content = fs.readFileSync(path.join(ROOT, rel));
      if (content.includes(0)) continue;
      for (const { kind, match, line } of hostOnlyMentions(content.toString('utf8'))) {
        const allowed = ALLOWED.findIndex(([allowedFile, text]) => allowedFile === rel && text === match);
        if (allowed >= 0) used.add(allowed);
        else offenders.push(`${rel}:${line}: ${kind} "${match}"`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'say what to do ("ask the user", "start a subagent"); tool names belong in hosts/*/');
  assert.deepEqual(ALLOWED.filter((_, index) => !used.has(index)).map(([file, text]) => `${file}: ${text}`), [], 'unused exceptions');
});

test('the check catches each kind of host-only name and leaves neutral wording alone', () => {
  for (const text of ['ask with `ask_user`', 'subagent({ agent })', 'use `browser`', 'a herdr pane', 'in ~/.pi/agent/skills',
    'tools.pi__things__workspace__ask', 'tools.locbt__web_search__search', '~/.config/pi/skills', 'check `TaskList`', 'via `Task(x)`', 'browser open {url}']) {
    assert.notEqual(hostOnlyMentions(text).length, 0, text);
  }
  assert.deepEqual(hostOnlyMentions('Ask the user with the question tool, start a subagent, use the browser tool.\nTask (small): list subagents.'), []);
});

test('the CLI loads its tool map first, then the shared rules, and nothing of Pi Roam', () => {
  const { rules, failures } = scanOwnedPackageRules();
  assert.deepEqual(failures, []);
  assert.deepEqual(rules.map((rule) => rule.fileName), ['ak-engineer-tool-map.md', ...listFiles(path.join(ROOT, 'rules'))]);
  assert.match(rules[0].body, /`ask_user`/);
  for (const rule of rules) assert.doesNotMatch(rule.body, /\b(?:pi|locbt)__/);
  // Not even a scan of Pi Roam's folder would load its map.
  assert.deepEqual(scanOwnedRulesDir(path.join(ROOT, 'hosts/roam')).rules, []);
});

test('every shared rule file is one the CLI loads', () => {
  for (const file of listFiles(path.join(ROOT, 'rules'))) assert.ok(isOwnedRuleFileName('engineer', file), file);
});

const roamMap = read('hosts/roam/tool-map.md');
const verified = JSON.parse(read('hosts/roam/verified-tools.json'));

/** Top-level argument names of an object literal that starts at `open` in `text`. */
function argumentNames(text, open) {
  const names = [];
  let depth = 0;
  let expectName = false;
  for (let i = open; i < text.length; i += 1) {
    const rest = text.slice(i);
    const skipped = /^(?:"(?:[^"\\]|\\.)*"|\/\/[^\n]*)/.exec(rest)?.[0];
    if (skipped) { i += skipped.length - 1; continue; }
    if ('{[('.includes(text[i])) { depth += 1; expectName = depth === 1; continue; }
    if ('}])'.includes(text[i])) { depth -= 1; if (depth === 0) return names; continue; }
    if (depth !== 1) continue;
    if (text[i] === ',') { expectName = true; continue; }
    const name = expectName && /^\w+/.exec(rest)?.[0];
    if (name) { names.push(name); expectName = false; i += name.length - 1; }
  }
  throw new Error('unclosed argument object');
}

test('the Pi Roam map names only verified tools, with arguments they take', () => {
  const calls = [];
  for (const { 0: name, index } of roamMap.matchAll(/\b(?:pi|locbt)__[a-z]\w*/g)) {
    if (verified.namespaces.includes(name)) continue;
    assert.ok(Object.hasOwn(verified.script, name), `not a verified Pi Roam tool: ${name}`);
    const after = index + name.length;
    if (!roamMap.startsWith('({', after)) continue;
    const args = argumentNames(roamMap, after + 1);
    calls.push([name, args]);
    for (const arg of args) assert.ok(verified.script[name].includes(arg), `${name} takes no argument "${arg}"`);
  }
  // The parser really saw the calls the map depends on.
  assert.deepEqual(calls.find(([name]) => name.endsWith('__spawn')), ['pi__subagents__tools__spawn', ['name', 'task', 'model', 'tools']]);
  assert.deepEqual(calls.find(([name]) => name === 'locbt__ask_user__ask'), ['locbt__ask_user__ask', ['questions', 'why']]);
  assert.deepEqual(calls.find(([name]) => name === 'pi__things__workspace__ask'), ['pi__things__workspace__ask', ['question', 'choices', 'why']]);
  assert.deepEqual(calls.find(([name]) => name.endsWith('__search')), ['locbt__web_search__search', ['question']]);
  // Direct tools named as a list, and in the allowlists for roles.
  const direct = /Call (.*) directly\./.exec(roamMap)[1].match(/\w+(?=`)/g);
  assert.deepEqual(direct.sort(), Object.keys(verified.direct).sort());
  for (const [list] of roamMap.matchAll(/\["[^\]]*\]/g)) {
    for (const tool of JSON.parse(list)) assert.ok(Object.hasOwn(verified.direct, tool), `not a direct Pi Roam tool: ${tool}`);
  }
});

test('the Pi Roam map covers every role and names no Pi CLI tool', () => {
  const roles = listFiles(path.join(ROOT, 'agents')).map((file) => file.slice(0, -3));
  assert.ok(roles.includes('advisor') && roles.includes('counsel'));
  const section = roamMap.slice(roamMap.indexOf('\n## Roles\n'), roamMap.indexOf('\n## If you are a subagent\n'));
  for (const role of roles) assert.ok(section.includes(`\`${role}\``), `no tools given for role ${role}`);
  const cli = hostOnlyMentions(roamMap).filter(({ kind, match }) => kind.startsWith('Pi CLI') && match !== '.pi/agent');
  assert.deepEqual(cli, []);
});

/** Names of models and model families. "Claude Code" and "Codex" alone are products that host the kit. */
const MODEL_NAME = /\b(?:gpt|opus|sonnet|haiku|fable|mythos|gemini|grok|llama|qwen|deepseek|mistral|kimi|glm)\b|\bclaude\b(?! code\b)|\bcodex-|\bo\d\b|\bsol\b/gi;

test('the Pi Roam text names no model: people choose theirs in the model list', () => {
  const rules = listFiles(path.join(ROOT, 'rules')).map((file) => read(`rules/${file}`));
  const text = [true, false].map((webSearch) => roamPromptText({ toolMap: roamMap, rules, kitDir: '/kit', webSearch })).join('\n');
  assert.deepEqual(text.match(MODEL_NAME) ?? [], []);
  assert.match(text, /`<model-list>`/);
  // Without a reviewer from the list, an unknown vendor is no other vendor.
  assert.match(text, /only when you know the vendor of both models for certain/);
  assert.match(text, /Never call a review independent when the vendor is yours or unknown\./);
  for (const name of ['GPT-6.2 Sol', '`claude-opus-5-6`', 'Claude reviews it', 'gemini-3-pro', 'o3']) {
    assert.notEqual(name.match(MODEL_NAME), null, name);
  }
  assert.equal('Claude Code, Codex'.match(MODEL_NAME), null);
});

test('the thinking level is left to the effort judge where there is one, else to the list, else to the rules', () => {
  // The plugins that name themselves so are in the repository pi-light-roam.
  const start = roamMap.indexOf('- **Thinking level:**');
  const point = roamMap.slice(start, roamMap.indexOf('\n- **', start + 1));
  const [judge, list, rules] = ['`<effort-judge>`', 'Without that section the list\'s level stands, unless its line says that none is set', 'judge how open the problem is'].map((text) => point.indexOf(text));
  assert.ok(judge > 0 && judge < list && list < rules, point);
  for (const level of ['low', 'medium', 'high', 'xhigh']) assert.ok(point.includes(`\n  - \`${level}\`:`), level);
});

test('roamPromptText fills the kit folder, appends the shared rules and refuses what it cannot fill', () => {
  const rules = listFiles(path.join(ROOT, 'rules')).map((file) => read(`rules/${file}`));
  const text = roamPromptText({ toolMap: roamMap, rules, kitDir: '/opt/the $& kit/', webSearch: true });
  assert.ok(text.includes('Read /opt/the $& kit/agents/code-reviewer.md'));
  assert.doesNotMatch(text, /\{\{/);
  assert.ok(text.startsWith('# Tool map for Pi Roam'));
  for (const rule of rules) assert.ok(text.includes(rule.trim()));
  for (const kitDir of ['', 'relative/kit', '/a\nb', '/a`b', '/a"b']) {
    assert.throws(() => roamPromptText({ toolMap: roamMap, rules, kitDir, webSearch: true }), /absolute path/, JSON.stringify(kitDir));
  }
  assert.throws(() => roamPromptText({ toolMap: 'see {{other}}', rules: [], kitDir: '/kit', webSearch: true }), /unknown slot: \{\{other\}\}/);
});

test('the Pi Roam text names the web search only for an agent that has it, and is the same otherwise', () => {
  const [on, off] = [true, false].map((webSearch) => roamPromptText({ toolMap: roamMap, rules: [], kitDir: '/kit', webSearch }));
  assert.match(on, /`return await tools\.locbt__web_search__search\(\{ question \}\)`/);
  assert.match(on, /Add `"locbt__web_search"` for work that needs a web search/);
  assert.doesNotMatch(on, /You have no tool for "WebSearch"/);
  assert.doesNotMatch(off, /web_search|There is a tool for searching/);
  assert.match(off, /\n## Searching the web\nYou have no tool for "WebSearch" or "search the web": .* say what you could not look up\.\n\n## Starting a subagent\n/);
  // Only the lines about the search differ.
  const lines = (text) => text.split('\n');
  const without = new Set(lines(off));
  const gone = lines(on).filter((line) => !without.has(line));
  assert.ok(gone.length > 0 && gone.every((line) => /search|answers|sources|OpenAI|curl|content from the web/i.test(line)), gone.join('\n'));
  assert.throws(() => roamPromptText({ toolMap: '{{webSearch}}a', rules: [], kitDir: '/kit', webSearch: true }), /unknown slot/);
});
