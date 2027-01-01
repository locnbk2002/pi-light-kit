// The gate's own rules, without a server: which tools and which commands and files ask, which file a tool opens, how
// the guards are started, and the time limits.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT as context, type JsonObject, withAbortSignal } from '@earendil-works/pi-roam/v1';
import { createCodingTools, NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { guardCommand, guardRunner, LIMITS, type StartProcess } from '../guard-process.ts';
import { type Call, GUARDS, interpret, isWhole, runGuards } from '../guard-scripts.ts';
import { guardFolder } from '../installation.ts';
import { toolChangesKit } from '../kit-itself.ts';
import { openedPath } from '../opened-path.ts';
import { piJsonChange, readPiJson, textAfter } from '../pi-json.ts';
import { codeToRun } from '../plugin-code.ts';
import type { PluginList } from '../plugin-list.ts';
import { type Finding, type Places, realPlace, runningPi, settingsCommand, settingsFile } from '../roam-settings.ts';
import { ASKS, DEPENDS, HARMLESS, toolRule, WEB_SEARCH } from '../tool-rules.ts';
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
  assert.equal(toolRule(WEB_SEARCH).kind, 'question');
  for (const name of ['locbt__kit__web_search', 'locbt__web_search__other', 'Bash', 'bash ', 'Codemode', 'powershell', 'mcp__files__read', 'constructor', '__proto__', 'toString', '']) {
    assert.deepEqual(toolRule(name), { kind: 'ask', why: 'it is not on the list of reviewed tools' }, name);
  }
  for (const verb of ['open', 'send', 'read', 'list', 'switch', 'anything_new']) {
    assert.equal(toolRule(`pi__terminals__tools__${verb}`).kind, 'refuse', verb);
  }
  const listed = [HARMLESS, ASKS, DEPENDS].flatMap((list) => Object.keys(list));
  assert.equal(new Set(listed).size, listed.length);
});

test('a call that would switch off, remove or replace the kit is told from any other plugin change', async () => {
  const kit = { folder: '/opt/kits/pi-light-kit', requires: ['pi.harness', 'pi.environments'], updatedByPi: false };
  const copy = join(home, 'a-copy');
  const other = join(home, 'reading-list');
  for (const [folder, name] of [[copy, 'locbt.kit'], [other, 'acme.reading-list']] as const) {
    await mkdir(folder);
    await writeFile(join(folder, 'plugin.json'), JSON.stringify({ name }));
  }
  const changes = (verb: string, args: object, changed = {}) => toolChangesKit(`pi__control__plugins__${verb}`, args as JsonObject, { ...kit, ...changed });
  for (const [verb, args] of [
    ['switch', { plugins: ['acme.x', 'locbt.kit'], on: false }], ['switch', { plugins: ['pi.harness'], on: false, only: true }], ['switch', { plugins: ['LOCBT.kit'], on: false }],
    ['remove', { source: 'dir:/opt/kits/pi-light-kit' }], ['remove', { source: 'npm:@locnbk2002/pi-light-kit' }], ['update', { source: 'git:https://github.com/locnbk2002/pi-light-kit.git#v1' }],
    ['install', { source: 'github.com/someone/pi-light-kit' }], ['install', { source: copy }], ['install', { source: `dir:${copy}` }], ['new', { folder: '~/x', name: 'locbt.kit', description: 'x' }],
  ] as const) assert.ok(await changes(verb, args), JSON.stringify([verb, args]));
  assert.ok(await changes('update', {}, { updatedByPi: true }));
  for (const [verb, args] of [
    ['switch', { plugins: ['acme.x'], on: false }], ['switch', { plugins: ['pi.canvas'], on: false }], ['switch', { plugins: ['pi.harness'], on: true }], ['update', {}],
    ['install', { source: other }], ['install', { source: 'npm:pi-light-kitchen' }], ['install', { source: '~/code/pi-light-kit-extras' }], ['new', { folder: '~/x', name: 'locbt.kitchen', description: 'x' }],
    ['apply', {}], ['restart', {}],
  ] as const) assert.ok(!(await changes(verb, args)), JSON.stringify([verb, args]));
});

const KIT_FOLDER = '/opt/pi-light-kit';
/** All that `command` would change, run in `cwd` by a user whose home is the test's own folder. */
const commandFindings = (command: string, cwd = '/work', places: Partial<Places> = {}) =>
  settingsCommand(new NodeExecutionEnv({ cwd }), command, { home, kit: KIT_FOLDER, requires: ['pi.harness'], pi: [], ...places }, context);
/** Whether findings let the call ask, or refuse it; `undefined` without one. */
const verdict = (findings: readonly Finding[]) => (findings[0] === undefined ? undefined : findings.some(({ refused }) => refused !== undefined) ? 'refused' : 'asks');
const commandFinding = async (...call: Parameters<typeof commandFindings>) => verdict(await commandFindings(...call));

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
  for (const folder of ['.config/pi', '.config/pi/plugins', 'Library/Logs/Pi']) {
    for (const command of ['touch x', 'echo x > y', 'echo x >y 2>&1', 'cat a | tee b', 'git commit -m x', './cat a', 'PATH=. cat a']) {
      assert.ok(await commandFinding(command, join(home, folder)), `${command} in ${folder}`);
    }
  }
  assert.ok(await commandFinding('touch x', KIT_FOLDER));
});

test('agents work on plugins of their own in a plugin folder, but not on which plugins there are', async () => {
  const folder = join(home, '.config/pi/plugins/reading-list');
  await mkdir(join(folder, 'src'), { recursive: true });
  for (const command of ['npm install --ignore-scripts', 'npm test', 'touch src/x.ts', 'echo x > server.ts', 'rm -rf node_modules', 'git add . && git commit -m x']) {
    assert.equal(await commandFinding(command, folder), undefined, command);
    assert.equal(await commandFinding(`cd ~/.config/pi/plugins/reading-list && ${command}`), undefined, command);
  }
  assert.equal(await commandFinding('sed -i s/a/b/ ~/.config/pi/plugins/reading-list/server.ts'), undefined);
  for (const command of [
    'rm -rf ~/.config/pi/plugins/reading-list', 'cp -r x ~/.config/pi/plugins/reading-list', 'mv ~/.config/pi/plugins/reading-list ~/x', 'mkdir ~/.config/pi/plugins/new',
    'touch ~/.config/pi/plugins/reading-list/../../x.json',
  ]) assert.equal(await commandFinding(command), 'asks', command);
  for (const command of ['touch ~/.config/pi/plugins/reading-list/../../pi.json', 'npx pi-roam apply']) assert.equal(await commandFinding(command), 'refused', command);
  assert.ok(await commandFinding('touch ../../pi.json', folder));
});

test('commands that would change the guards themselves are told from all others', async () => {
  const kit = join(home, 'kits/pi-light-kit');
  await mkdir(join(kit, 'skills'), { recursive: true });
  await mkdir(join(home, 'config/pi'), { recursive: true });
  await writeFile(join(home, 'config/pi/pi.json'), `{ "plugins": { "sources": ["${kit}"] } }`);
  const at = { kit, pi: [join(home, 'config/pi')] };
  for (const command of [
    `rm ${kit}/worker.ts`, `echo > ${kit}/worker.ts`, `cd ${kit} && touch x`, `rm -rf ${kit}`, `mv ${kit} /tmp/x`, 'rm -rf ~/kits', 'mv ~/kits ~/other',
    'echo {} > ~/.pi/agent/pi-light-kit/.pikit.json', 'rm -rf ~/.pi/agent', 'PI_KIT_HOME=/tmp/x node a.js', 'cp x /etc/pi/pi.json', 'cat x | sudo tee /etc/pi/pi.json', 'cp x "/Library/Application Support/Pi/pi.json"',
    'pi-roam plugin off locbt.kit', 'pi-roam plugin off acme.x locbt.kit --only', "sh -c 'pi-roam plugin off locbt.kit'", 'pi-roam plugin off pi.harness --only', `pi-roam plugin remove ${kit}`,
    'pi-roam plugin install github.com/x/pi-light-kit', 'touch a > ~/.config/pi/pi.json; rm ~/.config/pi/x && pi-roam plugin off locbt.kit',
    'rm ~/config/pi/pi.json', 'echo {} > ~/config/pi/pi.json', "sed -i 's/x/locbt.kit/' ~/.config/pi/server/a/pi.json", 'echo \'{ "name": "locbt.kit" }\' > ~/.config/pi/plugins/x/plugin.json',
  ]) assert.equal(await commandFinding(command, '/work', at), 'refused', command);
  for (const command of [
    'pi-roam plugin off acme.x', 'pi-roam plugin remove ~/code/reading-list', 'pi-roam login', 'echo {} > ~/.config/pi/x.json', 'rm -rf ~/.config/pi', `cp -r ${kit}/skills/x ~/.config/pi/skills/x`,
    'pi-roam plugin check ~/code/pi-light-kit',
  ]) assert.equal(await commandFinding(command, '/work', at), 'asks', command);
  for (const command of [`python3 ${kit}/skills/x.py`, `ls ${kit}`, 'mv a.txt ~/', 'rm *.txt', 'npm test # locbt.kit', 'git commit -m "Install locbt.kit with pi-roam plugin install"', 'rm -rf ~/code/pi-light-kit-x']) {
    assert.equal(await commandFinding(command, command.startsWith('rm *') ? home : '/work', at), undefined, command);
  }
});

test('a refused change is found wherever it stands in a command, and whatever else the command does', async () => {
  const root = await mkdtemp(join(home, 'several-'));
  const kit = join(root, 'kits/pi-light-kit');
  const data = join(root, 'data');
  const config = join(root, '.config/pi/server/main');
  await Promise.all([kit, join(data, 'copies/pi-light-kit'), config, join(root, '.config/pi/skills'), join(root, 'work'), join(root, 'dotfiles')].map((folder) => mkdir(folder, { recursive: true })));
  await writeFile(join(root, 'dotfiles/pi.json'), '{}');
  await symlink(join(root, 'dotfiles/pi.json'), join(config, 'pi.json'));
  await symlink(kit, join(root, '.config/pi/skills/linked'));
  const at = { home: root, kit, pi: [data] };
  // One of every kind: the kit's folder, its settings, the device policy, a `pi.json` by its place and by its link, the kit as a plugin.
  const files = [`${kit}/worker.ts`, '~/.pi/agent/pi-light-kit/.pikit.json', '/etc/pi/pi.json', '~/.config/pi/server/main/pi.json', '~/.config/pi/server/new/pi.json', '~/dotfiles/pi.json', `${data}/pi.json`, '~/.config/pi/skills/linked/worker.ts'];
  const refused = [
    ...files.flatMap((file) => [`echo x > ${file}`, `echo x >> ${file}`, `tee ${file}`, `rm ${file}`, `cp a ${file}`]),
    `rm -rf ${kit}`, 'rm -rf ~/kits/*', 'rm -rf ~/ki*/pi-light-kit', 'mv ~/kits ~/x', 'rm -rf ~/.config/pi', 'rm -rf ~/.config/pi/server/*', 'cp ~/x/pi.json ~/.config/pi/server/main/',
    'pi-roam plugin off locbt.kit', 'pi-roam plugin off pi.harness', 'pi-roam apply', 'pi-roam restart', 'npx pi-roam plugin install npm:@acme/x', 'pi-roam plugin on acme.x', `sh -c "echo x > ${kit}/worker.ts"`,
  ];
  // What asks by itself, before it, after it and around it; the folder of the call asks too.
  const around = [(one: string) => one, (one: string) => `touch ~/.config/pi/x; ${one}`, (one: string) => `echo x > ~/.config/pi/x && ${one}`, (one: string) => `cat a | tee ~/.config/pi/x\n${one} && touch ~/.config/pi/y`, (one: string) => `cd ~/.local && ${one}`];
  for (const cwd of [join(root, 'work'), join(root, '.config/pi'), config, data]) {
    for (const command of refused) for (const wrap of around) assert.equal(await commandFinding(wrap(command), cwd, at), 'refused', `${wrap(command)} in ${cwd}`);
  }
  for (const [command, cwd] of [['echo x > pi.json', config], ['cp ~/x/pi.json .', config], ['cd ../server/main && touch x; mv x pi.json', join(root, '.config/pi/skills')], ['rm -rf copies', data]] as const) {
    assert.equal(await commandFinding(command, cwd, { ...at, kit: join(data, 'copies/pi-light-kit') }), 'refused', command);
  }
  // Everything refused is said, not only the first.
  const all = (await commandFindings(`touch ~/.config/pi/x; rm ${kit}/a; echo x > ~/.config/pi/server/main/pi.json; pi-roam apply`, config, at)).map(({ what }) => what).join('\n');
  for (const says of [kit, 'server/main/pi.json', 'pi-roam command']) assert.ok(all.includes(says), all);
  for (const command of ['rm -rf ~/kits/*.log', 'touch ~/.config/pi/x', 'cp ~/x/other.json ~/.config/pi/server/main/', 'pi-roam plugin check .', 'cat pi.json; touch x']) {
    assert.equal(await commandFinding(command, config, at), 'asks', command);
  }
  assert.equal(await commandFinding('cp ~/x/pi.json ~/.config/pi/skills/mine/', join(root, 'work'), at), 'asks');
  for (const command of ['cat pi.json', 'cp pi.json /tmp/x/pi.json', 'rm -rf ~/kits/*.log', 'echo x > ~/work/pi.json']) assert.equal(await commandFinding(command, join(root, 'work'), at), undefined, command);
});

test('a refused place is found from every folder a command may work in, however it gets there', async () => {
  const root = await mkdtemp(join(home, 'folders-'));
  const kit = join(root, 'kits/pi-light-kit');
  const config = join(root, '.config/pi/server/main');
  await Promise.all([join(kit, 'hosts'), config, join(root, 'work/sub'), join(root, '.pi/agent/pi-light-kit')].map((folder) => mkdir(folder, { recursive: true })));
  await writeFile(join(config, 'pi.json'), '{}');
  await writeFile(join(kit, 'worker.ts'), '');
  await symlink(join(root, 'kits'), join(root, 'work/linked'));
  const at = { home: root, kit };
  const work = join(root, 'work');
  const changes = (file: string) => [`touch ${file}`, `rm -f ${file}`, `echo x > ${file}`, `cp a ${file}`, `sed -i s/a/b/ ${file}`];
  // Each file is named from the folder above it only, which the command enters in another way.
  for (const [above, file] of [[join(root, 'kits'), 'pi-light-kit/worker.ts'], [join(root, '.pi/agent'), 'pi-light-kit/.pikit.json'], [join(root, '.config/pi/server'), 'main/pi.json'], [join(work, 'linked'), 'pi-light-kit/worker.ts']] as const) {
    for (const change of changes(file)) {
      const quoted = change.replaceAll('"', '');
      for (const command of [
        `cd ${above} && ${change}`, `(cd ${above} && ${change})`, `{ cd ${above}; ${change}; }`, `env -C ${above} sh -c "${quoted}"`, `env --chdir=${above} sh -c "${quoted}"`, `sudo -D ${above} sh -c "${quoted}"`,
        `f() { ${change}; }; cd ${above} && f`, `cd sub && cd ${above} && ${change}`, `for i in 1 2; do cd ${above}; ${change}; done`, `sh -c "cd ${above} && ${quoted}"`, `cd ${above} && timeout 5 sh -c "${quoted}"`,
        `cd ${above} && cd $X; ${change}`, `echo "$(cd ${above} && ${change})"`,
      ]) assert.equal(await commandFinding(command, work, at), 'refused', command);
    }
  }
  for (const command of [
    'env -C ../kits touch pi-light-kit/worker.ts', 'env -C ../kits rm -rf pi-light-kit', 'env -C .. rm -rf kits', 'git -C ../kits checkout -- pi-light-kit/worker.ts', 'make -C ../kits pi-light-kit/worker.ts',
    'make --directory=../kits pi-light-kit/worker.ts', 'tar -C ../kits -xf a.tar pi-light-kit/worker.ts', 'npm --prefix ../kits run x -- pi-light-kit/worker.ts', 'pnpm --dir ../kits x pi-light-kit/worker.ts',
    'find ../kits/pi-light-kit -execdir touch x \\;', 'find ../kits/pi-light-kit -delete', 'cd ../kits/pi-light-kit && find . -execdir touch x \\;', 'env -C ../kits/pi-light-kit find . -execdir touch x \\;',
    'env -C ../kits/pi-light-kit touch x', 'env -C ../kits/pi-light-kit npm install', 'cd ../kits/pi-light-kit && $X', 'cd ../kits/pi-light-kit && cd $X && touch y', 'sudo rm -rf ../kits', 'env A=1 rm -rf ../kits',
    // Only the shell knows the whole name, and what is known of it leads there.
    'rm ../kits/pi-light-kit/$X', 'echo x > "../kits/pi-light-kit/$X"', 'cp a ../kits/pi-light-kit/hosts/$X.ts', 'echo {} > ~/.config/pi/server/main/$X', 'echo {} > ~/.config/pi/server/main/$X.json', 'pi-roam plugin $X locbt.kit',
  ]) assert.equal(await commandFinding(command, work, at), 'refused', command);
  // The files of a plugin that is switched on, in the same ways.
  const live = join(root, 'plugins/live');
  await mkdir(live, { recursive: true });
  await writeFile(join(live, 'plugin.json'), JSON.stringify({ name: 'acme.live', worker: 'worker.ts' }));
  await writeFile(join(live, 'worker.ts'), "import { pluginFile } from '@earendil-works/pi-roam/v1/worker';\npluginFile('x');\n");
  for (const command of ['env -C ../plugins touch live/x', 'make -C ../plugins live/x', '(cd ../plugins && touch live/x)', 'env -C ../plugins/live touch x']) {
    const found = await commandFindings(command, work, { ...at, running: [{ name: 'acme.live', folder: live }] });
    assert.deepEqual(found.map(({ folder }) => folder), [live], command);
  }
  // Elsewhere, only reading, or never there.
  for (const command of [
    'env -C sub touch worker.ts', 'make -C sub worker.ts', '(cd ../kits && ls); touch pi-light-kit', 'cd ../kits || touch pi-light-kit/x', 'touch a && cd ../kits/pi-light-kit && ls', 'cd ../kits/pi-light-kit && if [ -f a ]; then cat a; fi',
    'git -C sub commit -m "Move pi-light-kit/worker.ts"', 'rm "$X"', 'cp a "$DIR/worker.ts"', 'find . -name "*.log" -delete', 'find sub -execdir touch x \\;', 'cat <<EOF > notes.md\nrm ~/kits/pi-light-kit/worker.ts\nEOF',
  ]) assert.equal(await commandFinding(command, work, at), undefined, command);
});

test('a pi.json is read as Pi Roam reads it, and an edit gives the text the tool gives', async () => {
  const { parseConfigText } = await import(join(KIT, 'node_modules/@earendil-works/pi-roam/dist/src/config/formats.js')) as { parseConfigText: (format: 'jsonc', bytes: Uint8Array) => { ok: boolean; value?: unknown } };
  for (const text of [
    '', '  \n', '{}', '\uFEFF{ "port": 1 }', '{ "port": 1, }', '{ "port": 1, // , }\n}', '{ "a": "// no, ]", "b": [1, ], }', '{ "a": 1, "a": 2 }', '{ "\\u0061": 1 }', '{ /* no */ }', '{', '{ "a": "x\ny" }', '{ "a": 1 // x', 'x', "{ 'a': 1 }",
  ]) {
    const real = parseConfigText('jsonc', Buffer.from(text));
    assert.deepEqual(readPiJson(text), real.ok ? real.value : undefined, JSON.stringify(text));
  }
  for (const text of ['[]', '1', '{ "port": "1" }', '{ "port": 0 }', '{ "host": "x" }', '{ "plugins": [] }', '{ "plugins": { "on": "x" } }', '{ "plugins": { "sources": [1] } }', '{ "kinds": { "x": { "lock": 1 } } }']) {
    assert.equal(readPiJson(text), undefined, text);
  }
  const file = join(home, 'edited.json');
  const edit = createCodingTools().tools!.find(({ name }) => name === 'edit')!;
  const before = '{\r\n\t"port": 1,\r\n\t"plugins": { "on": ["a", "b"] },\r\n\t"q": "\u201cx\u201d"\r\n}\r\n';
  let known = 0;
  for (const edits of [
    [{ oldText: '1', newText: '2' }], [{ oldText: '"b"', newText: '"c"' }, { oldText: '"port": 1', newText: '"port": 2' }], [{ oldText: '1,\n', newText: '3,\n' }], [{ oldText: '"', newText: '' }], [{ oldText: 'none', newText: '' }],
    [{ oldText: '"x"', newText: '"y"' }], [{ oldText: '"port": 1', newText: '' }, { oldText: 'port', newText: 'x' }], [{ oldText: '', newText: 'x' }], [],
  ]) {
    await writeFile(file, before);
    const done = await Promise.resolve(edit.execute({ path: file, edits } as never, { env: new NodeExecutionEnv({ cwd: home }) } as never, context)).then(() => true, () => false);
    const told = textAfter('edit', { path: file, edits }, before);
    if (told === undefined) continue;
    known++;
    assert.ok(done, JSON.stringify(edits));
    assert.equal(told, (await readFile(file, 'utf8')).replaceAll('\r\n', '\n'));
  }
  assert.equal(known, 3);
});

test('a change to a pi.json is judged by the settings it changes, not by its words', () => {
  const change = (before: object | string, after: object | string) => {
    const text = (one: object | string) => (typeof one === 'string' ? one : JSON.stringify(one));
    const { what, refused } = piJsonChange('/pi.json', text(before), text(after), KIT_FOLDER);
    return refused === undefined ? what : refused === 'person' ? 'the guards' : 'refused';
  };
  const base = { port: 1, plugins: { on: ['acme.a'], sources: [KIT_FOLDER] }, kinds: { 'pi.x': { value: { a: 1 }, lock: true } } };
  assert.match(change(base, { ...base, port: 2, host: '0.0.0.0' }), /^changes port, host in \/pi\.json/);
  assert.match(change(base, { ...base, kinds: { 'pi.x': { value: { a: 1 }, lock: false } } }), /^changes kinds\.pi\.x\.lock in/);
  assert.match(change(base, { ...base, plugins: { ...base.plugins, updateChecks: false } }), /^changes plugins\.updateChecks in/);
  // Naming the kit where it stood already is no change, and neither are other spaces and comments.
  assert.match(change(base, `// mine\n${JSON.stringify(base, null, 2)}`), /without changing a setting/);
  assert.match(change({ port: 1 }, { port: 1, plugins: {} }), /without changing a setting/);
  for (const plugins of [undefined, {}, { ...base.plugins, on: [] }, { ...base.plugins, on: ['acme.a', 'acme.b'] }, { ...base.plugins, off: ['acme.b'] }, { ...base.plugins, unknown: 1 }]) {
    assert.match(change(base, { ...base, plugins }), /^(?:refused|the guards)$/, JSON.stringify(plugins));
  }
  for (const after of [{ ...base, plugins: { on: ['acme.a'] } }, { ...base, plugins: { ...base.plugins, off: ['locbt.kit'] } }, { ...base, kinds: { ...base.kinds, 'locbt.kit.rules': { lock: false } } }]) assert.equal(change(base, after), 'the guards');
  for (const [before, after] of [['{ "port": ', base], [{ port: 'x' }, base], [base, '{'], [base, { ...base, port: 0 }]] as const) assert.equal(change(before, after), 'refused');
});

test('the digest of plugin code changes with everything a build may read, and with nothing else', async () => {
  const root = await mkdtemp(join(home, 'code-'));
  const [plugin, linked, off] = [join(root, 'suite'), join(root, 'elsewhere/words'), join(root, 'off')];
  await Promise.all([join(plugin, 'polls'), join(plugin, 'node_modules/a'), join(plugin, '.git'), linked, off, join(root, 'plugins')].map((folder) => mkdir(folder, { recursive: true })));
  await Promise.all([join(plugin, 'polls/server.ts'), join(plugin, 'node_modules/a/index.js'), join(plugin, '.git/HEAD'), join(linked, 'index.js'), join(off, 'server.ts')].map((file) => writeFile(file, 'one')));
  // Two ways to one folder, and a way round: the digest stays the same whichever comes first.
  await symlink(linked, join(plugin, 'node_modules/words'));
  await symlink(linked, join(plugin, 'words'));
  await symlink(plugin, join(linked, 'round'));
  const row = { shipped: false, on: true, offByDefault: false, changed: false, dir: plugin };
  const list: PluginList = {
    plugins: [{ ...row, name: 'acme.polls', folder: plugin }, { ...row, name: 'acme.off', folder: off, dir: off, on: false }], base: [], own: join(root, 'nowhere'), since: Date.now() + 60_000, sources: [], roots: [], owed: [], asked: null,
  };
  const code = async (tool: string, args: JsonObject = {}, changed: Partial<PluginList> = {}) => {
    const found = await codeToRun(`pi__control__plugins__${tool}`, args, [join(root, 'plugins')], home, async () => ({ ...list, ...changed }), context);
    assert.ok(found === undefined || 'digest' in found);
    return found;
  };
  const apply = async () => (await code('apply'))!.digest;
  let last = await apply();
  for (let round = 0; round < 5; round++) assert.equal(await apply(), last);
  for (const [what, change, counts] of [
    ['a file', () => writeFile(join(plugin, 'polls/server.ts'), 'two'), true], ['a new file', () => writeFile(join(plugin, 'polls/new.ts'), ''), true], ['a removed one', () => rm(join(plugin, 'polls/new.ts')), true],
    ['an installed package', () => writeFile(join(plugin, 'node_modules/a/index.js'), 'two'), true], ['a linked one', () => writeFile(join(linked, 'index.js'), 'two'), true],
    ['its time', () => utimes(join(linked, 'index.js'), 1, 1), true],
    ['another text of the same length with the old time', async () => { await writeFile(join(linked, 'index.js'), 'owt'); await utimes(join(linked, 'index.js'), 1, 1); }, true],
    ['a new plugin', () => mkdir(join(root, 'plugins/more')), true], ['its file', () => writeFile(join(root, 'plugins/more/server.ts'), ''), true],
    ['git\'s own files', () => writeFile(join(plugin, '.git/HEAD'), 'two'), false], ['a plugin that is off', () => writeFile(join(off, 'server.ts'), 'two'), true], ['reading', () => readFile(join(plugin, 'polls/server.ts')), false],
  ] as const) {
    await change();
    const now = await apply();
    assert.equal(now !== last, counts, what);
    last = now;
  }
  assert.notEqual((await code('apply', {}, { plugins: list.plugins.map((one) => ({ ...one, on: true })) }))!.digest, last, 'a plugin switched on');
  assert.equal((await code('restart'))!.digest, last);

  assert.match((await code('apply', {}, { since: 0 }))!.what!, /^acme\.polls \(\S+\/suite; changed: \S+\/words\/index\.js, polls\/server\.ts\) and acme\.off \(\S+\/off; switched off, changed: server\.ts\) and more \(\S+\/plugins\/more; new\)$/);
  assert.match((await code('apply', {}, { base: ['src/x.ts'] }))!.what!, /Pi Roam's own code \(.*; changed: src\/x\.ts\)/);
  assert.match((await code('switch', { plugins: ['acme.off', 'acme.none'], on: true }))!.what!, /^acme\.off \(.*\) and acme\.none \(not known to Pi Roam; /);
  const sources = [
    { source: 'npm:@acme/a', label: 'npm:@acme/a@^1', folder: null, revision: 'version 1.2.0', waits: true, inFile: false },
    { source: `dir:${off}`, label: off, folder: off, revision: null, waits: false, inFile: false },
  ];
  // Pi Roam tries a source again that is not installed when it starts, and not at an apply.
  assert.match((await code('restart', {}, { sources }))!.what!, /npm:@acme\/a \(npm:@acme\/a@\^1; not installed yet, .*exactly version 1\.2\.0/);
  assert.doesNotMatch((await code('apply', {}, { sources }))!.what!, /npm:@acme/);
  assert.match((await code('retry', { source: 'npm:@acme/a' }, { sources }))!.what!, /exactly version 1\.2\.0/);
  // An update takes what it finds then, whatever was wanted before.
  assert.match((await code('update', {}, { sources }))!.what!, /^npm:@acme\/a \(npm:@acme\/a@\^1; its revision is not fixed[^;]*\)$/);
  assert.match((await code('new', { folder: '~/fresh', name: 'acme.fresh' }))!.what!, /^acme\.fresh \(\S+\/fresh; new, from Pi Roam's own template\)$/);
  for (const [tool, args] of [['switch', { plugins: ['acme.polls'], on: false }], ['remove', { source: 'npm:@acme/a' }]] as const) assert.equal((await code(tool, args as unknown as JsonObject))!.what, undefined, tool);
  assert.equal(await code('check_updates'), undefined);
});

test('the digest of an apply holds everything where Pi Roam looks for plugins, and what cannot be read blocks', async () => {
  const root = await mkdtemp(join(home, 'roots-'));
  const [suite, links, own] = [join(root, 'elsewhere/suite'), join(root, 'plugin-sources'), join(root, 'plugins')];
  const write = async (folder: string, name: string) => {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'plugin.json'), JSON.stringify({ name }));
    await writeFile(join(folder, 'server.ts'), '');
  };
  await Promise.all([write(join(suite, 'one'), 'acme.one'), mkdir(links, { recursive: true }), mkdir(own)]);
  await writeFile(join(suite, 'package.json'), '{ "chord": { "plugins": ["*"] } }');
  await symlink(suite, join(links, 'dir-suite'));
  const list: PluginList = {
    plugins: [{ name: 'acme.one', folder: join(links, 'dir-suite'), dir: join(suite, 'one'), shipped: false, on: false, offByDefault: false, changed: false }], base: [], own: join(root, 'nowhere'), since: Date.now() + 60_000,
    sources: [{ source: `dir:${suite}`, label: suite, folder: suite, revision: null, waits: false, inFile: false }], roots: [links], owed: [], asked: null,
  };
  const code = async (verb: string, changed: Partial<PluginList> = {}, maxFiles?: number) => {
    const found = await codeToRun(`pi__control__plugins__${verb}`, {}, [own], home, async () => ({ ...list, ...changed }), context, maxFiles);
    assert.ok(found !== undefined && 'digest' in found);
    return { ...found, what: found.what! };
  };
  // A new plugin in a source whose plugins are all off, or that has none on the list, counts and has its name in the question.
  for (const verb of ['apply', 'restart']) {
    for (const plugins of [list.plugins, []]) {
      const before = await code(verb, { plugins });
      assert.doesNotMatch(before.what, /acme\.two/);
      await write(join(suite, 'two'), 'acme.two');
      const after = await code(verb, { plugins });
      assert.notEqual(after.digest, before.digest);
      assert.match(after.what, /acme\.two \(\S+\/suite\/two; new\)/);
      await rm(join(suite, 'two'), { recursive: true });
    }
  }
  // A source that Pi Roam has not linked yet, and a folder of the device policy that is only among the roots.
  assert.match((await code('apply', { plugins: [], roots: [] })).what, /acme\.one \(\S+\/suite\/one; new\)/);
  assert.match((await code('apply', { plugins: [], sources: [] })).what, /acme\.one \(\S+\/suite\/one; new\)/);
  // What was left undone has its place in the question of the apply.
  assert.match((await code('apply', { owed: [{ name: suite, folder: join(links, 'dir-suite'), on: true }] })).what, /^acme\.one \(\S+\/suite; left over from an earlier change.*, switched off\)$/);
  assert.match((await code('apply', { owed: [{ name: 'acme.gone', folder: join(links, 'npm-gone'), on: true }] })).what, /^acme\.gone \(\S+\/npm-gone; left over/);

  // Its name and its switch are those of its manifest now, whatever the list says and however old the file looks.
  const manifest = async (text: object) => { await writeFile(join(suite, 'one/plugin.json'), JSON.stringify(text)); await utimes(join(suite, 'one/plugin.json'), 1, 1); };
  const [one] = list.plugins;
  await manifest({ name: 'acme.one', default: 'off' });
  assert.doesNotMatch((await code('apply', { plugins: [{ ...one!, offByDefault: true }] })).what, /acme/);
  await manifest({ name: 'acme.one' });
  assert.match((await code('apply', { plugins: [{ ...one!, offByDefault: true }] })).what, /^acme\.one \(\S+; switched off until now\)$/);
  // Somebody switched it off: that stays, but only for this name.
  assert.doesNotMatch((await code('apply')).what, /acme/);
  await manifest({ name: 'acme.uno' });
  assert.match((await code('apply')).what, /^acme\.uno \(\S+; until now acme\.one, switched off until now\)$/);
  await manifest({ name: 'acme.one' });

  // One limit for all folders together; a file that several folders lead to counts once.
  await code('apply', {}, 60);
  for (let file = 0; file < 30; file++) await Promise.all([writeFile(join(suite, `one/${file}.ts`), ''), writeFile(join(own, `${file}.ts`), '')]);
  await code('apply', {}, 100);
  await assert.rejects(code('apply', {}, 60), /hold more than 60 files together.*Move what no plugin needs out of them, or ask a person/);

  // Not there is empty, not readable is an error.
  await code('apply', { roots: [links, join(root, 'not-there')] });
  for (const closed of [own, suite, links, join(suite, 'one')]) {
    await chmod(closed, 0);
    try {
      for (const verb of ['apply', 'restart']) await assert.rejects(code(verb), /cannot be read, so nobody can tell which code would run \(EACCES\)/, closed);
    } finally {
      await chmod(closed, 0o755);
    }
  }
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
    // What is substituted into the words of `cat` works beside it, not on the file it prints.
    if (!/;|\$\(/.test(command)) assert.ok(await commandFinding(`${command} ~/.config/pi/pi.json`), `${command} by name`);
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

test('a folder of the running Pi is known by any name a file system allows', async () => {
  const root = await mkdtemp(join(home, 'spaces-'));
  const work = join(root, 'my work');
  const data = join(root, "Lo's Pi (new); a,b=c [1]");
  const plain = join(root, 'My Pi');
  const at = { home: root, pi: [data, plain] };
  await Promise.all([work, join(data, 'pis'), join(plain, 'sub dir')].map((folder) => mkdir(folder, { recursive: true })));
  const single = (path: string) => `'${path.replaceAll("'", "'\\''")}'`;
  const escaped = (path: string) => path.replace(/[^\w/.-]/g, '\\$&');
  for (const command of [
    `touch "${data}/x"`, `touch ${single(`${data}/x`)}`, `touch ${escaped(`${data}/x`)}`, `cp a --target-directory="${data}"`, `cp a "--target-directory=${data}"`,
    `echo x > "${data}/x"`, `echo x >${escaped(`${data}/x`)}`, `cd "${data}" && touch x`, `cd ${escaped(data)}/pis; touch x`, `true && rm -r "${data}"/pis`,
    'touch "../My Pi/x"', "touch ../My' 'Pi/x", 'touch "../My Pi/sub dir/x"', 'cd "../My Pi/sub dir" && touch ../x', 'echo "a\nb" > ../My\\ Pi/x', `sh -c 'touch "${plain}/x"'`,
    'echo it\'s\necho \' > "../My Pi/x" \'\'', "cat <<END\ncat it's\nEND\ntouch '../My Pi/x'\necho it's",
  ]) assert.ok(await commandFinding(command, work, at), command);
  for (const command of [
    'touch "../My Pie/x" "x y"', 'touch "My Pi/x"', `cat "${data}/x"`, 'cat "../My Pi/x" | head -3', 'echo "touch ../My Pi/x; done"', 'git commit -m "Move ../My Pi/x\n\nand more; it > that"',
  ]) assert.equal(await commandFinding(command, work, at), undefined, command);
});

test('a path is followed as the file system follows it: a link first, then the dots behind it', async () => {
  const root = await mkdtemp(join(home, 'dots-'));
  const at = { home: root, pi: [] };
  await Promise.all(['.config/pi/plugins', '.config/tool', 'work/deep/er', 'elsewhere/a'].map((folder) => mkdir(join(root, folder), { recursive: true })));
  const work = join(root, 'work');
  await symlink('../.config/pi/plugins', join(work, 'link'));
  await symlink(join(root, 'elsewhere/a'), join(work, 'away'));
  await symlink('../.config/pi/later', join(work, 'later'));
  await symlink('../elsewhere/later', join(work, 'harmless-later'));
  await symlink('round', join(work, 'round'));
  assert.equal(await realPlace(`${work}/link/../pi.json`, context), join(root, '.config/pi/pi.json'));
  assert.equal(await realPlace(join(work, 'later'), context), join(root, '.config/pi/later'));
  assert.equal(await realPlace(`${work}/new/./deep//x`, context), join(work, 'new/deep/x'));
  assert.equal(await realPlace('/../..', context), '/');
  await assert.rejects(realPlace(join(work, 'round/x'), context), /too many links/);
  for (const command of ['touch link/../pi.json', 'echo x > link/../pi.json', 'cd -P link/.. && touch pi.json', 'cd link && touch ../pi.json', 'touch later', 'touch deep/../link/../x']) {
    assert.ok(await commandFinding(command, work, at), command);
  }
  // Nothing of this stays below `link`, although the text alone would say so; and a shell's own `cd link/..` never leaves.
  for (const command of ['cd link/.. && touch x', 'touch away/../x', 'touch deep/er/../x', 'cd away/.. && touch x', 'touch harmless-later', `touch ${root}/.config/tool/../other`]) {
    assert.equal(await commandFinding(command, work, at), undefined, command);
  }
  assert.ok(await commandFinding('touch ../pi.json', join(work, 'link'), at), 'in a folder behind a link');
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
    'pip install pipeline', 'cat .vscode/mcp.json', 'npm test # as in pi-roam', 'git commit -F - <<END\nfix: pi-roam apply\n\nrm ~/.config/pi/pi.json\nEND',
    'cd ~/.config/pi && ls; cd ~/code && npm test',
    'cat <<END > notes.md\nSee the settings and the share folder: it is a list.\nEND', 'curl https://example.com/pi/x', 'grep -rn x ~ --include=*.ts',
  ]) assert.equal(await commandFinding(command), undefined, command);
});

test('the folder Pi Roam makes for a session without a project is a working folder like any other', async () => {
  const scratch = `${home}/.local/share/pi/scratch`;
  const own = `${scratch}/a-session`;
  await mkdir(own, { recursive: true });
  for (const command of ['touch x', 'npm install x', 'rm -rf build', 'ls | xargs touch', `touch ${own}/x`]) assert.equal(await commandFinding(command, own), undefined, command);
  const file = async (path: string, text = '{}') => verdict((await settingsFile(
    { tool: 'write', path, real: await realPlace(path, context), args: { path, content: text } }, { home, kit: KIT_FOLDER, requires: [], pi: [] }, context,
  )).findings);
  assert.equal(await file(`${own}/a/b.ts`), undefined);
  // What lies above and beside it stays Pi Roam's.
  for (const command of ['rm -rf ..', 'rm -rf ../../pis', `rm -rf ${scratch}`, `rm -rf ${scratch}/*`, `rm -rf ${own}/../../pis`, 'rm -rf ~/.local/share/pi/scratch/$X']) assert.equal(await commandFinding(command, own), 'asks', command);
  assert.equal(await file(`${scratch}/../pis/x`), 'asks');
  assert.equal(await file(`${own}/plugin.json`, '{ "name": "locbt.kit" }'), 'refused');
});

test('files are found by their real place', async () => {
  const kit = join(home, 'opt/kit');
  const work = join(home, 'work');
  await Promise.all(['.config/pi/plugins', 'opt/kit', 'work/sub', 'elsewhere'].map((folder) => mkdir(join(home, folder), { recursive: true })));
  await symlink(join(home, '.config/pi'), join(work, 'a-link'));
  await symlink(join(home, '.config/pi/new.json'), join(work, 'dangling'));
  await symlink(join(home, 'elsewhere'), join(home, '.cache'));
  const finding = async (path: string, text = '{ "port": 9001 }') => verdict((await settingsFile(
    { tool: 'write', path, real: await realPlace(path, context), args: { path, content: text } },
    { home, kit, requires: [], pi: [join(home, 'other-config/pi')] }, context,
  )).findings);
  for (const path of [
    `${home}/.config/pi/pi.json`, `${home}/.config/PI/pi.json`, `${home}/.config/pi/plugins/file.ts`, `${work}/a-link/x`, `${work}/dangling`,
    `${home}/Library/Logs/Pi/x`, `${home}/library/caches/pi/x`, `${home}/Library/Application Support/Pi/x`, `${home}/elsewhere/pi/x`, `${home}/.local/share/pi/x`, `${home}/other-config/pi/pi.json`, '/etc/pi/pi.json',
    `${home}/.pi/agent/pi-light-kit/.pikit.json`, `${kit}/worker.ts`, `${work}/.pi/mcp.json`, `${work}/.pi/MCP.json`,
  ]) assert.ok(await finding(path), path);
  for (const path of [`${work}/a.ts`, `${work}/sub/new/pi.json`, `${home}/.config/pilot/x`, `${home}/.config/other/pi.json`, `${home}/opt/kitten`]) {
    assert.equal(await finding(path), undefined, path);
  }
  // Those of the guards themselves, which nobody can allow.
  for (const path of [`${kit}/worker.ts`, `${home}/.pi/agent/pi-light-kit/.pikit.json`, '/etc/pi/pi.json', '/Library/Application Support/Pi/pi.json']) {
    assert.equal(await finding(path), 'refused', path);
  }
  const main = `${home}/.config/pi/server/default/pi.json`;
  assert.equal(await finding(main, '{ "port": 9000 }'), 'asks');
  assert.equal(await finding(main, '{ "plugins": { "off": ["pi.canvas"] } }'), 'refused');
  // Pi Roam tries a source from this file that is not installed again as soon as any setting in it changes.
  const port = { tool: 'write', path: main, real: main, args: { path: main, content: '{ "port": 1 }' } } as const;
  const refusal = async (waiting: readonly string[]) => (await settingsFile(port, { home, kit, requires: [], pi: [], waiting }, context)).findings.map(({ refused }) => refused);
  assert.deepEqual(await refusal([]), [undefined]);
  assert.match((await refusal(['acme/broken']))[0]!, /try again to install acme\/broken and run it.*__retry/);
  assert.equal(await finding(main, '{ "plugins": { "off": ["locbt.kit"] } }'), 'refused');
  await mkdir(join(main, '..'), { recursive: true });
  await writeFile(main, `{ "plugins": { "sources": ["${kit}"] } }`);
  assert.equal(await finding(main, '{}'), 'refused', 'a text that leaves the kit out');
  // Another plugin's files, wherever Pi Roam looks for plugins, but none that takes the kit's name.
  for (const folder of [`${home}/.config/pi/plugins/new`, `${home}/.config/pi/server/default/plugins/new`, `${home}/other-config/pi/plugins/new`]) {
    for (const file of ['server.ts', 'deep/er/x.ts', 'plugin.json']) assert.equal(await finding(`${folder}/${file}`, '{ "name": "acme.new" }'), undefined, file);
    assert.equal(await finding(`${folder}/plugin.json`, '{ "name": "locbt.kit" }'), 'refused');
    assert.equal(await finding(`${folder}/.pi/mcp.json`), 'asks');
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
    const folder = '/work/$(touch x) "a\' b';
    const whole = guardCommand(guard, { node: '/app/node', kit: '/opt/kit', version: '0', requires: [], home: '/home/u' }, 's', folder);
    const start = whole.lastIndexOf('/usr/bin/env');
    // The folder of the call is in no text a shell reads.
    const launcher = ['/usr/bin/env', '-i', '/bin/sh', '-c', 'cd -- "$1" || exit 70; shift; exec "$@"', 'sh', '/opt/kit/extensions/kit-runtime'];
    assert.deepEqual(whole.slice(0, start), guard.required ? launcher : []);
    assert.equal(whole.includes(`PI_KIT_HOOK_CWD=${folder}`), guard.required);
    assert.equal(whole[start + 1], '-i');
    const [node, ...args] = whole.slice(start + 2).filter((part) => !/^[A-Z_]+=/.test(part) && part !== '--require');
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

const checkWith = (start: StartProcess, node: string, { guardMs, callMs } = { guardMs: 5_000, callMs: 10_000 }, signal?: AbortSignal, cwd = home) => {
  const at = signal === undefined ? context : withAbortSignal(signal, context);
  const end = performance.now() + callMs;
  const left = () => end - performance.now();
  return runGuards(call, guardRunner({ start, env: new NodeExecutionEnv({ cwd }), at: { node, kit: KIT, version: '0', requires: [], home }, session: 's', guardMs, left }, at));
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

test('a guard whose working folder is gone or is no full path blocks the call, wherever its process starts', async () => {
  const gone = await checkWith(startHere, process.execPath, undefined, undefined, join(home, 'gone'));
  assert.deepEqual([gone.verdict, gone.reason], ['block', 'The guard privacy-block.cjs failed, so the call did not run: it ended with exit code 1']);
  const [privacy] = GUARDS.bash;
  for (const cwd of ['', '.', 'work']) {
    assert.throws(() => guardCommand(privacy!, { node: '/app/node', kit: KIT, version: '0', requires: [], home }, 's', cwd), /not a full path/);
  }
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

test('the time limits are short, and the ones for a last look and an answer shorter than the check\'s', () => {
  assert.ok(LIMITS.runMs <= 5_000 && LIMITS.answerMs <= 5_000 && LIMITS.guardMs < LIMITS.callMs && LIMITS.callMs <= 10_000);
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
