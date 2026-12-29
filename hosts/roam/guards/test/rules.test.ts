// The gate's own rules, without a server: which tools and which commands and files ask, which file a tool opens, how
// the guards are started, and the time limits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT as context, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { createCodingTools, NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { guardCommand, guardRunner, type StartProcess } from '../guard-process.ts';
import { type Call, GUARDS, interpret, isWhole, runGuards } from '../guard-scripts.ts';
import { guardFolder } from '../installation.ts';
import { openedPath } from '../opened-path.ts';
import { type Places, runningPi, settingsCommand, settingsFile } from '../roam-settings.ts';
import { ASKS, DEPENDS, HARMLESS, staysOn, toolRule } from '../tool-rules.ts';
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
  const listed = [HARMLESS, ASKS, DEPENDS].flatMap((list) => Object.keys(list));
  assert.equal(new Set(listed).size, listed.length);
});

test('a subagent stays on this machine only without a machine or with exactly this one', () => {
  for (const location of [undefined, null, { folder: '/a' }, { folder: '/a', machine: 'here' }]) {
    assert.ok(staysOn(location, 'here'), JSON.stringify(location));
  }
  for (const location of [{ folder: '/a', machine: 'there' }, { folder: '/a', machine: '' }, { folder: '/a', machine: null }, '{"machine":"there"}', 1]) {
    assert.ok(!staysOn(location, 'here'), JSON.stringify(location));
  }
  assert.ok(!staysOn({ folder: '/a', machine: 'here' }, undefined));
});

const KIT_FOLDER = '/opt/pi-light-kit';
/** What `command` would change, run in `cwd` by a user whose home is the test's own folder. */
const commandFinding = (command: string, cwd = '/work', places: Partial<Places> = {}) =>
  settingsCommand(new NodeExecutionEnv({ cwd }), command, { home, kit: KIT_FOLDER, pi: [], ...places }, context);

test("commands that name Pi Roam's settings, its command or the guards' own files ask", async () => {
  for (const command of [
    'pi-roam plugin off locbt.kit', '/usr/local/bin/pi-roam apply', 'npx pi-roam restart', 'sudo env A=1 pi-roam stop',
    'node node_modules/@earendil-works/pi-roam/dist/pi-roam.js login', 'npx @earendil-works/pi-roam@1.12.0 login',
    'sh -c "pi-roam plugin off x"', 'echo pi-roam plugin off x | sh', 'true && "pi-roam" stop', 'pi\\-roam stop', "pi-ro''am stop",
    'echo {} > ~/.config/pi/pi.json', 'echo {} >~/.config/pi/pi.json', 'cat x >> "$HOME/.config/pi/mcp.json"',
    'cat a > .pi/mcp.json', 'cp a .pi/mcp.json', 'cd .pi; mv a mcp.json', 'echo {} | tee .pi/mcp.json', 'cp a .pi/MCP.json',
    'cd ~/.config/pi && touch x', 'cd ~/.config && rm -rf pi', 'cd ~ && cd .config && rm -rf pi', 'cd $X/.config/pi && touch x', 'rm -rf ~/.config/pi', 'rm -r ~/.config/p*', 'mv x ${HOME}/.config/pi/plugins/',
    'ln -s /tmp/x ~/.config/pi/plugins/x', 'cp x ~/code/../.config/pi/pi.json', 'cp x $XDG_CONFIG_HOME/pi/pi.json',
    'rm -rf ~/.local/share/pi', 'sqlite3 ~/.local/share/pi/pis/x/store.db', 'cp x /etc/pi/pi.json',
    'cp x "/Library/Application Support/Pi/pi.json"', 'cp x /Library/Application\\ Support/Pi/pi.json',
    'cp SKILL.md ~/.config/pi/skills/mine/SKILL.md', 'echo x > ~/.config/pi/skills/mine/SKILL.md',
    'node -e "write()" ~/.config/pi/skills/mine/x.js', 'node make.js ~/.config/pi/skills/mine',
    'echo {} > ~/.pi/agent/pi-light-kit/.pikit.json', 'PI_KIT_HOME=/tmp/x node a.js',
    `rm ${KIT_FOLDER}/extensions/kit-runtime/hooks/privacy-block.cjs`, `echo > ${KIT_FOLDER}/worker.ts`,
    'rm -rf "$HOME/Library/Logs/Pi"', 'cp x ~/Library/Caches/Pi/y', 'rm -rf ~/.cache/pi', 'rm -rf ~/.local', 'rm -rf $X/.local/state/pi',
    'rsync x:~/.config/pi/pi.json', 'cp a --target-directory=~/.config/pi',
  ]) assert.ok(await commandFinding(command), command);
  for (const folder of ['.config/pi', '.config/pi/plugins/x', 'Library/Logs/Pi']) {
    for (const command of ['touch x', 'echo x > y', 'echo x >y 2>&1', 'cat a | tee b', 'git commit -m x', './cat a', 'PATH=. cat a']) {
      assert.ok(await commandFinding(command, join(home, folder)), `${command} in ${folder}`);
    }
  }
  assert.ok(await commandFinding('touch x', KIT_FOLDER));
});

test('reading in a protected folder does not ask, except by a program that can write a file or start another one', async () => {
  const inside = join(home, '.config/pi');
  for (const command of [
    'ls', 'ls -la 2>&1', 'cat pi.json', 'cat pi.json | head -5 | sort -u', 'grep -rn "a|b; c" .', "grep 'x > y' pi.json", 'rg --pretty name', 'pwd',
    'find . -name "*.json" -type f', 'git log --oneline', 'git diff', 'cd plugins && ls', 'ls # nothing; else', 'jq ".plugins | keys" pi.json', '/usr/bin/cat pi.json',
  ]) {
    assert.equal(await commandFinding(command, inside), undefined, command);
    assert.equal(await commandFinding(`cd ~/.config/pi && ${command}`), undefined, command);
  }
  for (const command of [
    'find . -name x -exec touch {} +', 'find . -execdir touch x', 'find . -ok touch x', 'find . -delete', 'find . -fprint list', 'rg --pre=./x y', 'rg --pre ./x y',
    'rg --hostname-bin=./x y', 'less pi.json', 'more pi.json', 'sort -o pi.json x', 'sort -uo pi.json x', 'sort --output=pi.json x', 'sort --compress-program=./x y',
    'git diff --output=x', 'git grep -O./x y', 'git -c core.pager=./x log', 'file -C -m x', 'cat "$(touch x)"', 'cat a; touch x', "cat it\\'s; touch x; cat it\\'s",
  ]) {
    assert.ok(await commandFinding(command, inside), command);
    if (!command.includes(';')) assert.ok(await commandFinding(`${command} ~/.config/pi/pi.json`), `${command} by name`);
  }
});

test('paths in commands are followed from the folder they run in, and through links', async () => {
  const root = await mkdtemp(join(home, 'links-'));
  const work = join(root, 'work');
  const at = { home: root, pi: [join(root, 'other')] };
  await Promise.all(['.config/pi', 'work/sub', 'other/data', '.config/tool'].map((folder) => mkdir(join(root, folder), { recursive: true })));
  await symlink(join(root, '.config/pi'), join(work, 'innocent'));
  await symlink(join(root, 'other'), join(work, 'sub/also'));
  await symlink(join(root, '.config/pi/new.json'), join(work, 'dangling'));
  await writeFile(join(work, 'a.txt'), '');
  const cases = async (asks: boolean, list: readonly (readonly [string, string?])[]) => {
    for (const [command, cwd = work] of list) {
      const found = await commandFinding(command, cwd, at);
      assert.equal(found !== undefined, asks, `${command}: ${found}`);
    }
  };
  await cases(true, [
    ['touch innocent/x'], ['echo x > innocent/pi.json'], ['cp a.txt ./innocent/'], ['cd sub && touch also/x'], ['touch sub/also/data/x'], ['echo x > dangling'],
    ['cd innocent && touch x'], ['rm -rf ../.config/pi/x'], ['rm -rf pi', join(root, '.config')], ['rm -rf *', join(root, '.config')], ['rm -rf ../other/data'],
    ['rm -rf other', root], ['touch data/x', join(root, 'other')], [`touch ${root}/other/x`],
  ]);
  await cases(false, [
    ['touch a.txt sub/new'], ['cat innocent/pi.json'], ['ls innocent sub/also'], ['cd innocent && cat pi.json'], ['rm -rf *'], ['touch tool/x', join(root, '.config')],
    ['rm -rf sub/x'], ['npm test && git add . && git commit -m "x: y"'], ['touch work/x', root],
  ]);
});

test('the folders of the running Pi are its own, wherever it was told to keep them', () => {
  assert.deepEqual(runningPi('/srv/my-pi/workers/a-session', {}), ['/srv/my-pi']);
  assert.deepEqual(
    runningPi('/data/pi/pis/a/workers/s', { XDG_CONFIG_HOME: '/conf', XDG_STATE_HOME: '/state', XDG_DATA_HOME: 'relative', XDG_CACHE_HOME: '' }),
    ['/data/pi/pis/a', '/conf/pi', '/state/pi'],
  );
});

test('ordinary commands, reading settings and running skills do not ask', async () => {
  for (const command of [
    'ls', 'npm test', 'git status && git diff', 'git commit -m "Document pi-roam and ~/.config/pi"', 'grep -rn pi-roam docs',
    'cat ~/.config/pi/pi.json', 'cat ~/.config/pi/skills/kit/git/SKILL.md | head -20', 'ls -la ~/.config/pi 2>&1',
    'node ~/.config/pi/skills/kit/scout/scripts/run.cjs --json src', 'bash ~/.config/pi/skills/kit/git/scripts/x.sh',
    `python3 ${KIT_FOLDER}/skills/debug/scripts/x.py`, `cat ${KIT_FOLDER}/agents/debugger.md`,
    'cd ~/code/pi-light-roam && npm test', 'mkdir -p ~/.config/other', 'export PATH=~/.local/bin:$PATH', 'echo {} > config.json',
    'pip install pipeline', 'cat .vscode/mcp.json',
    'cat <<END > notes.md\nSee the settings and the share folder: it is a list.\nEND', 'curl https://example.com/pi/x', 'grep -rn x ~ --include=*.ts',
  ]) assert.equal(await commandFinding(command), undefined, command);
});

test('files are found by their real place', async () => {
  const kit = join(home, 'opt/kit');
  const work = join(home, 'work');
  await Promise.all(['.config/pi/plugins', 'opt/kit', 'work/sub', 'elsewhere'].map((folder) => mkdir(join(home, folder), { recursive: true })));
  await symlink(join(home, '.config/pi'), join(work, 'a-link'));
  await symlink(join(home, '.config/pi/new.json'), join(work, 'dangling'));
  await symlink(join(home, 'elsewhere'), join(home, '.cache'));
  const env = new NodeExecutionEnv({ cwd: work });
  const finding = (path: string) => settingsFile(env, path, { home, kit, pi: [join(home, 'other-config/pi')] }, context);
  for (const path of [
    `${home}/.config/pi/pi.json`, `${home}/.config/PI/pi.json`, `${home}/.config/pi/plugins/new/deep/server.ts`, `${work}/a-link/x`, `${work}/dangling`,
    `${home}/Library/Logs/Pi/x`, `${home}/library/caches/pi/x`, `${home}/Library/Application Support/Pi/x`, `${home}/elsewhere/pi/x`, `${home}/.local/share/pi/x`, `${home}/other-config/pi/pi.json`, '/etc/pi/pi.json',
    `${home}/.pi/agent/pi-light-kit/.pikit.json`, `${kit}/worker.ts`, `${work}/.pi/mcp.json`, `${work}/.pi/MCP.json`,
  ]) assert.ok(await finding(path), path);
  for (const path of [`${work}/a.ts`, `${work}/sub/new/pi.json`, `${home}/.config/pilot/x`, `${home}/.config/other/pi.json`, `${home}/opt/kitten`]) {
    assert.equal(await finding(path), undefined, path);
  }
});

test('the file a tool opens is found as the tools find it, and given to them by the name it has', async () => {
  const folder = await mkdtemp(join(home, 'spellings-'));
  const env = new NodeExecutionEnv({ cwd: folder });
  const read = createCodingTools().tools!.find(({ name }) => name === 'read')!;
  /** What the real tool reads for `path`: each file holds its own name. */
  const opens = async (path: string) => {
    const { output } = await read.execute({ path } as never, { env } as never, context) as { output: { text: string }[] };
    return output[0]!.text;
  };
  const typed = [
    'Bild 3.41.02 PM.txt', "l'\u00e9t\u00e9.txt", 'l\u2019\u00e9t\u00e9.txt', 'a\u00A0b.txt', "it's/.env.local", "d'or/mcp.json", '.env.l\u00e9on',
    'a\u3000b 1 AM.txt', 'plain.txt', 'a%20b.txt',
  ];
  const plainSpaces = (name: string) => name.replace(/[\u00A0\u3000]/g, ' ');
  const narrow = (name: string) => name.replace(/ (AM|PM)\./g, '\u202F$1.');
  const curly = (name: string) => name.replace(/'/g, '\u2019');
  const marks = (name: string) => name.normalize('NFD');
  const stored = (name: string) => [name, narrow(name), marks(name), curly(name), curly(marks(name)), plainSpaces(name), narrow(plainSpaces(name))];
  let respelled = 0;
  for (const name of typed) {
    // Each spelling alone, then each pair, so that the order counts too.
    const all = [...new Set(stored(name))];
    const pairs = all.flatMap((one, index) => all.slice(index + 1).map((two) => [one, two]));
    for (const names of [...all.map((one) => [one]), ...pairs]) {
      for (const one of names) {
        await mkdir(join(folder, one, '..'), { recursive: true });
        await writeFile(join(folder, one), one);
      }
      const address = `file://${folder}/${name.split('/').map(encodeURIComponent).join('/')}`;
      for (const path of [name, join(folder, name), address]) {
        const expected = await opens(path);
        const found = await openedPath(env, path, context);
        assert.equal(await readFile(found.full, 'utf8'), expected, JSON.stringify([path, names]));
        assert.equal(await opens(found.path), expected);
        if (found.path !== path) respelled++;
      }
      for (const one of names) await rm(join(folder, one));
    }
  }
  assert.ok(respelled > 20, `${respelled} found under another spelling`);
  assert.equal((await openedPath(env, "it's not here.txt", context)).path, "it's not here.txt");
});

test('a required guard script that is empty or cut off anywhere is not taken for one', () => {
  for (const { id } of GUARDS.bash.filter(({ required }) => required)) {
    const lines = readFileSync(`${guardFolder(KIT)}/hooks/${id}`, 'utf8').trimEnd().split('\n');
    assert.ok(isWhole(lines.join('\n')), id);
    for (let length = 0; length < lines.length; length++) {
      assert.ok(!isWhole(lines.slice(0, length).join('\n')), `${id} cut after line ${length}`);
    }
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

const checkWith = (start: StartProcess, node: string, { guardMs, callMs } = { guardMs: 5_000, callMs: 10_000 }, signal?: AbortSignal) => {
  const at = signal === undefined ? context : withAbortSignal(signal, context);
  const end = performance.now() + callMs;
  const left = () => end - performance.now();
  return runGuards(call, guardRunner({ start, env: new NodeExecutionEnv({ cwd: home }), at: { node, kit: KIT, home }, session: 's', guardMs, left }, at));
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

test('after a stop no further guard starts', async () => {
  const stop = new AbortController();
  let started = 0;
  const stopsMeanwhile: StartProcess = async () => {
    started++;
    stop.abort(new Error('stopped'));
    return { write() {}, closeStdin() {}, close() {}, exited: Promise.resolve(0) };
  };
  await checkWith(stopsMeanwhile, process.execPath, undefined, stop.signal);
  assert.equal(started, 1);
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
