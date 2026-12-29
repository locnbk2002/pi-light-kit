// The gate's own rules, without a server: which tools and which commands and files ask, where Node and the kit are
// found, and the time limits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT as context, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { type ExecutionEnv, NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { guardCommand, guardRunner, type StartProcess } from '../guard-process.ts';
import { type Call, GUARDS, interpret, runGuards } from '../guard-scripts.ts';
import { findInstallation, parseSetting, SETTING_FILES } from '../installation.ts';
import { settingsCommand, settingsFile } from '../roam-settings.ts';
import { ASKS, HARMLESS, toolRule } from '../tool-rules.ts';
import { KIT, newFolder } from './world.ts';

let home: string;
before(async () => {
  home = await newFolder('rules');
});
after(() => rm(home, { recursive: true, force: true }));

test('a tool is judged by its exact name, and an unknown one asks', () => {
  assert.equal(toolRule('codemode').kind, 'allow');
  assert.equal(toolRule('bash').kind, 'guard');
  assert.equal(toolRule('pi__control__plugins__install').kind, 'ask');
  for (const name of ['Bash', 'bash ', 'Codemode', 'powershell', 'mcp__files__read', 'constructor', '__proto__', 'toString', '']) {
    assert.deepEqual(toolRule(name), { kind: 'ask', why: 'it is not on the list of reviewed tools' }, name);
  }
  for (const verb of ['open', 'send', 'read', 'list', 'switch', 'anything_new']) {
    assert.equal(toolRule(`pi__terminals__tools__${verb}`).kind, 'refuse', verb);
  }
  assert.deepEqual(Object.keys(HARMLESS).filter((name) => name in ASKS), []);
});

const KIT_FOLDER = '/opt/pi-light-kit';
const commandFinding = (command: string, cwd = '/work') => settingsCommand(command, cwd, KIT_FOLDER);

test("commands that name Pi Roam's settings, its command or the guards' own files ask", () => {
  for (const command of [
    'pi-roam plugin off locbt.kit', '/usr/local/bin/pi-roam apply', 'npx pi-roam restart', 'sudo env A=1 pi-roam stop',
    'node node_modules/@earendil-works/pi-roam/dist/pi-roam.js login', 'npx @earendil-works/pi-roam@1.12.0 login',
    'sh -c "pi-roam plugin off x"', 'echo pi-roam plugin off x | sh', 'true && "pi-roam" stop', 'pi\\-roam stop', "pi-ro''am stop",
    'echo {} > ~/.config/pi/pi.json', 'echo {} >~/.config/pi/pi.json', 'cat x >> "$HOME/.config/pi/mcp.json"',
    'cat a > .pi/mcp.json', 'cp a .pi/mcp.json', 'cd .pi; mv a mcp.json', 'echo {} | tee .pi/mcp.json', 'cp a .pi/MCP.json',
    'cd ~/.config/pi', 'cd ~/.config && rm -rf pi', 'rm -rf ~/.config/pi', 'rm -r ~/.config/p*', 'mv x ${HOME}/.config/pi/plugins/',
    'ln -s /tmp/x ~/.config/pi/plugins/x', 'cp x ~/code/../.config/pi/pi.json', 'cp x $XDG_CONFIG_HOME/pi/pi.json',
    'rm -rf ~/.local/share/pi', 'sqlite3 ~/.local/share/pi/pis/x/store.db', 'cp x /etc/pi/pi.json',
    'cp x "/Library/Application Support/Pi/pi.json"', 'cp x /Library/Application\\ Support/Pi/pi.json',
    'cp SKILL.md ~/.config/pi/skills/mine/SKILL.md', 'echo x > ~/.config/pi/skills/mine/SKILL.md',
    'node -e "write()" ~/.config/pi/skills/mine/x.js', 'node make.js ~/.config/pi/skills/mine',
    'echo {} > ~/.pi/agent/pi-light-kit/.pikit.json', 'PI_KIT_HOME=/tmp/x node a.js',
    `rm ${KIT_FOLDER}/extensions/kit-runtime/hooks/privacy-block.cjs`, `echo > ${KIT_FOLDER}/worker.ts`,
  ]) assert.ok(commandFinding(command), command);
  for (const cwd of ['/home/u/.config/pi', '/home/u/.config/pi/plugins/x', KIT_FOLDER]) assert.ok(commandFinding('ls', cwd), cwd);
});

test('ordinary commands, reading settings and running skills do not ask', () => {
  for (const command of [
    'ls', 'npm test', 'git status && git diff', 'git commit -m "Document pi-roam and ~/.config/pi"', 'grep -rn pi-roam docs',
    'cat ~/.config/pi/pi.json', 'cat ~/.config/pi/skills/kit/git/SKILL.md | head -20', 'ls -la ~/.config/pi 2>&1',
    'node ~/.config/pi/skills/kit/scout/scripts/run.cjs --json src', 'bash ~/.config/pi/skills/kit/git/scripts/x.sh',
    `python3 ${KIT_FOLDER}/skills/debug/scripts/x.py`, `cat ${KIT_FOLDER}/agents/debugger.md`,
    'cd ~/code/pi-light-roam && npm test', 'mkdir -p ~/.config/other', 'export PATH=~/.local/bin:$PATH', 'echo {} > config.json',
    'pip install pipeline', 'cat .vscode/mcp.json',
  ]) assert.equal(commandFinding(command), undefined, command);
});

test('files are found by their real place', async () => {
  const kit = join(home, 'opt/kit');
  const work = join(home, 'work');
  await Promise.all(['.config/pi/plugins', 'opt/kit', 'work/sub', 'elsewhere'].map((folder) => mkdir(join(home, folder), { recursive: true })));
  await symlink(join(home, '.config/pi'), join(work, 'a-link'));
  await symlink(join(home, '.config/pi/new.json'), join(work, 'dangling'));
  await symlink(join(home, 'elsewhere'), join(home, '.cache'));
  const env = new NodeExecutionEnv({ cwd: work });
  const finding = (path: string) => settingsFile(env, path, { home, kit, extra: [join(home, 'other-config/pi')] }, context);
  for (const path of [
    `${home}/.config/pi/pi.json`, `${home}/.config/PI/pi.json`, `${home}/.config/pi/plugins/new/deep/server.ts`, `${work}/a-link/x`, `${work}/dangling`,
    `${home}/elsewhere/pi/x`, `${home}/.local/share/pi/x`, `${home}/other-config/pi/pi.json`, '/etc/pi/pi.json',
    `${home}/.pi/agent/pi-light-kit/.pikit.json`, `${kit}/worker.ts`, `${work}/.pi/mcp.json`, `${work}/.pi/MCP.json`,
  ]) assert.ok(await finding(path), path);
  for (const path of [`${work}/a.ts`, `${work}/sub/new/pi.json`, `${home}/.config/pilot/x`, `${home}/.config/other/pi.json`, `${home}/opt/kitten`]) {
    assert.equal(await finding(path), undefined, path);
  }
});

test('Node and the kit are found on this machine, and by the setting file on any other', async () => {
  const own = { node: '/own/node', kit: '/own/kit' };
  const local = new NodeExecutionEnv({ cwd: home });
  /** The same file system under another machine's name, with `text` as its setting file. */
  const other = (text?: string, id = 'pi-env:other'): ExecutionEnv => new Proxy(local, {
    get: (target, key) => {
      if (key === 'id') return id;
      if (key === 'readTextFile' && text !== undefined) return async (path: string) => {
        assert.ok((SETTING_FILES as readonly string[]).includes(path));
        return { ok: true, value: text };
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  assert.equal((await findInstallation(local, own, context)).node, '/own/node');
  await assert.rejects(findInstallation(other(), own, context), /does not say where Node and pi-light-kit are: it needs \/etc\/pi\/pi-light-kit\.json/);
  const setting = '{ "node": "/usr/bin/node", "kit": "/opt/pi-light-kit/" }';
  for (const id of ['pi-env:other', local.id]) {
    const { node, kit } = await findInstallation(other(setting, id), own, context);
    assert.deepEqual({ node, kit }, { node: '/usr/bin/node', kit: '/opt/pi-light-kit' });
  }
  for (const text of ['', '{', '[]', 'null', '{ "node": "node", "kit": "/k" }', '{ "node": "/n" }', '{ "node": "/n", "kit": "/a\\nb" }']) {
    assert.throws(() => parseSetting('the file', text), /the file (is not valid JSON|must name)/, text);
    await assert.rejects(findInstallation(other(text), own, context), /pi-light-kit\.json (is not valid JSON|must name)/);
  }
});

test('every program of a guard is named by its full path', () => {
  for (const guard of GUARDS.bash) {
    const [env, flag, ...rest] = guardCommand(guard, { node: '/app/node', kit: '/opt/kit', home: '/home/u' }, 's');
    assert.deepEqual([env, flag], ['/usr/bin/env', '-i']);
    const [node, ...args] = rest.filter((part) => !/^[A-Z_]+=/.test(part) && part !== '--require');
    assert.equal(node, '/app/node');
    for (const arg of args) assert.match(arg, /^\/opt\/kit\/extensions\/kit-runtime\//);
  }
});

const call: Call = { tool: 'bash', id: 'c', arguments: { command: 'true' }, session: 's', cwd: '/' };

/** Starts a guard's process on this machine, as Pi Roam does on the session's. */
const startHere: StartProcess = async (_env, { argv, onStdout, onStderr }) => {
  const child = spawn(argv[0]!, argv.slice(1), { cwd: home });
  child.stdout.on('data', onStdout);
  child.stderr.on('data', (bytes) => onStderr?.(bytes));
  child.stdin.on('error', () => {});
  const exited = once(child, 'close').then(([code]) => (code as number | null) ?? 137);
  return { write: (data) => void child.stdin.write(data), closeStdin: () => child.stdin.end(), close: () => void child.kill('SIGKILL'), exited };
};

const checkWith = (start: StartProcess, node: string, limits = { guardMs: 5_000, callMs: 10_000 }, signal?: AbortSignal) => {
  const at = signal === undefined ? context : withAbortSignal(signal, context);
  return runGuards(call, guardRunner({ start, env: new NodeExecutionEnv({ cwd: home }), at: { node, kit: KIT, home }, session: 's', limits }, at));
};

test('without Node, or on a machine that starts nothing, the call is blocked', async () => {
  assert.equal((await checkWith(startHere, process.execPath)).verdict, 'allow');
  const noNode = await checkWith(startHere, '/nowhere/node');
  assert.deepEqual([noNode.verdict, noNode.reason], ['block', 'The guard privacy-block.cjs failed, so the call did not run: it ended with exit code 127']);
  const refuses = await checkWith(async () => { throw new Error('the machine is gone'); }, process.execPath);
  assert.match(refuses.reason, /the machine is gone/);
  const lost = await checkWith(async (...args) => ({ ...(await startHere(...args)), exited: Promise.reject(new Error('connection lost')) }), process.execPath);
  assert.match(lost.reason, /connection lost/);
});

test('one guard and all guards together have a time limit, also while a process only starts', async () => {
  const never = await checkWith(() => new Promise(() => {}), process.execPath, { guardMs: 50, callMs: 10_000 });
  assert.match(never.reason, /privacy-block\.cjs failed, so the call did not run: it did not answer within 0\.1 seconds/);
  // Each guard is quick enough, but not all of them together.
  const slow: StartProcess = async () => ({
    write() {}, closeStdin() {}, close() {}, exited: new Promise((resolve) => { setTimeout(resolve, 60, 0); }),
  });
  const together = await checkWith(slow, process.execPath, { guardMs: 1_000, callMs: 90 });
  assert.equal(together.verdict, 'block');
  assert.match(together.reason, /scout-block\.cjs failed/);
});

test('a process that starts only after the check gave up is ended', async () => {
  const starting = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const late: StartProcess = async () => {
    await starting.promise;
    return { write() {}, closeStdin() {}, close: () => closed.resolve(), exited: new Promise(() => {}) };
  };
  assert.equal((await checkWith(late, process.execPath, { guardMs: 20, callMs: 1_000 })).verdict, 'block');
  starting.resolve();
  await closed.promise;
});

test('a dotenv question and a refusal of the privacy guard are told apart', () => {
  const privacy = GUARDS.read[0]!;
  const answer = (stderr: string) => interpret(privacy, { code: 2, stdout: '', stderr });
  const prompt = '@@PRIVACY_PROMPT_START@@\n{ "question": { "text": "?" } }\n@@PRIVACY_PROMPT_END@@';
  assert.deepEqual(answer(`PRIVACY BLOCK\n\n  File: a (read)\n  File: b c (write)\n\n${prompt}\n`), {
    verdict: 'ask', reason: 'it would read a, write b c, which may hold secrets', warning: '',
  });
  for (const text of ['PRIVACY BLOCK: cannot be read', prompt, `  File: a (read)\n${prompt.replace('{ "question"', '{ question')}`]) {
    assert.equal(answer(text).verdict, 'block', text);
  }
});
