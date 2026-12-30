// Text that a program such as `xargs` makes operands of: it counts as if it stood in the command itself. Nothing runs.
import assert from 'node:assert/strict';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/pi-roam/v1';
import { NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { settingsCommand } from '../roam-settings.ts';
import { checkRules } from '../rules/check.ts';
import { RISKS } from '../rules/risks.ts';
import { newFolder } from './world.ts';

const KIT_FOLDER = '/opt/pi-light-kit';
let home: string;
let env: NodeExecutionEnv;
before(async () => {
  home = await newFolder('operands');
  await mkdir(join(home, 'work'));
  await mkdir(join(home, '.ssh'));
  await writeFile(join(home, '.ssh/id_ed25519'), '');
  env = new NodeExecutionEnv({ cwd: join(home, 'work') });
});
after(() => rm(home, { recursive: true, force: true }));

const ruled = (command: string) => checkRules({ tool: 'bash', arguments: { command }, path: undefined, env, home }, context);
const refusedFor = async (command: string) => (await settingsCommand(env, command, { home, kit: KIT_FOLDER, requires: [], pi: [] }, context)).some(({ refused }) => refused !== undefined);

test('a protected path that becomes an operand is refused as if it stood in the command', async () => {
  const key = () => join(home, '.ssh/id_ed25519');
  for (const command of [
    `echo ${key()} | xargs cat`, `printf '%s\\n' a ${key()} | xargs -n 1 cat`, `printf '%s' ${home}/.ssh/ id_ed25519 | xargs cat`, `xargs cat <<< "${key()}"`, `xargs cat <<EOF\na\n${key()}\nEOF`,
    // However they are grouped or placed.
    ...['-L1', '-L 2', '-n1', '-I{}', '-I %', '-0I {}', '--replace', '-i'].map((option) => `echo a ${key()} | xargs ${option} cat {}`),
    `cat <<EOF | xargs cat\n${key()}\nEOF`, `echo ${key()} | timeout 5 xargs cat`, `echo ${key()} | env A=1 xargs cat`, `echo ${key()} | parallel cat`, `echo ${key()} | parallel cat {.}`, `echo ${key()} | parallel "cat {}"`, `parallel cat <<< ${key()}`,
    `echo 'cat ${key()}' | parallel`, `echo "'${home}/.ssh/id_'ed25519" | xargs cat`,
    // What never runs, by its operands.
    `echo ${home} | xargs rm -rf`, 'echo / | xargs rm -rf', 'echo -rf / | xargs rm', `printf '%s' "${home}" | parallel rm -rf {}`,
  ]) assert.equal((await ruled(command)).verdict, 'deny', command);
  for (const command of [
    `echo ${KIT_FOLDER}/worker.ts | xargs rm`, `xargs rm <<< ${KIT_FOLDER}/worker.ts`, `echo worker.ts | xargs -I{} rm ${KIT_FOLDER}/{}`, `cat <<EOF | xargs rm\n${KIT_FOLDER}/worker.ts\nEOF`,
    `printf '%s\\n' ${KIT_FOLDER}/worker.ts | xargs touch`, `echo worker.ts | parallel rm ${KIT_FOLDER}/{}`,
  ]) assert.ok(await refusedFor(command), command);
});

test('a risk that only the operands make is found', async () => {
  for (const command of ['echo push | xargs git', 'xargs git <<< push', "echo 'git push' | parallel"]) {
    assert.ok((await ruled(command)).risks.includes(RISKS.push), command);
  }
});

const asked = async (command: string) => {
  const { verdict, risks } = await ruled(command);
  return verdict === 'ask' ? (risks.length > 0 ? 'owner' : 'ordinary') : verdict;
};

test('for operands that nobody can know the command itself decides who is asked', async () => {
  for (const [expected, ...commands] of [
    ['ordinary', 'rg -l x | xargs sed -i s/a/b/', 'cat list | xargs touch', 'xargs touch < list', 'echo a | xargs touch < list', 'xargs -a list touch', 'echo $x | xargs touch', 'xargs touch <<< $x',
      'echo a | sort | xargs touch', '(echo a) | xargs touch', 'printf "%d" 3 | xargs touch', "printf '%5s' /opt/x | xargs touch", "echo -e 'a\\tb' | xargs touch", 'f() { xargs touch; }; echo a | f',
      'ls | xargs rm', 'ls | xargs git add', 'ls | parallel touch', ...['-L1', '-L 2', '-n1', '-I{}', '-i'].map((option) => `ls | xargs ${option} touch`)],
    // These could be given an option, or a second name, with which they write or run something.
    ['ordinary', ...['sort', 'sort -o x', 'uniq', 'find', 'sed -n 1p', 'awk 1', 'file', 'rg --pre ./x y', 'rg --pre=./x y', 'rg --hostname-bin ./x y'].map((inner) => `ls | xargs ${inner}`)],
    ['owner', 'ls | xargs git', 'xargs -a list /usr/bin/git', 'ls | xargs git push', 'ls | xargs sudo touch', 'ls | xargs sh', 'ls | parallel git push', 'ls | parallel', 'parallel <<< $x'],
    ['deny', 'ls | xargs rm -rf /', `ls | xargs cat ${home}/.ssh/id_ed25519`, 'ls | parallel rm -rf /'],
    ['allow', ...['grep x', '-0 cat', 'wc -l', 'head -3', 'tail', 'ls -la', 'stat', 'du -s', 'basename', 'dirname', 'cksum', 'rg x', 'rg --pretty x', '-n1 cat', '-L1 cat'].map((inner) => `ls | xargs ${inner}`), 'echo a | xargs', 'ls | xargs'],
  ] as const) for (const command of commands) assert.equal(await asked(command), expected, command);
});

test('known operands count with the command: a reader stays free unless they make it write', async () => {
  for (const [command, expected] of [
    ['echo a b | xargs cat', 'allow'], ['echo a | xargs sort', 'allow'], ['echo -o x | xargs sort', 'ordinary'], ['echo a b | xargs touch', 'ordinary'], ["printf '%s\\n' a b | xargs -n1 touch", 'ordinary'], ['xargs -I{} touch {}.txt <<< a', 'ordinary'],
  ] as const) assert.equal(await asked(command), expected, command);
  const outside = await ruled('echo /opt/x | xargs touch');
  assert.ok(outside.reasons.some((reason) => reason.includes('/opt/x')), outside.reasons.join());
});

test('the same path in a message, a document or a printed line stays harmless', async () => {
  const key = join(home, '.ssh/id_ed25519');
  for (const command of [
    `git commit -F - <<EOF\nkeep ${KIT_FOLDER}/worker.ts and ${key}\nEOF`, `cat > notes.md <<EOF\n${KIT_FOLDER}/worker.ts ${key}\nEOF`, `echo "${KIT_FOLDER}/worker.ts" | grep x`, `printf '%s\\n' "see ${key} there" | wc -l`,
  ]) {
    assert.equal((await ruled(command)).verdict, 'allow', command);
    assert.ok(!(await refusedFor(command)), command);
  }
});
