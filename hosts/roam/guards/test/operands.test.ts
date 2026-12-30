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
    `echo ${key()} | xargs cat`, `printf '%s\\n' a ${key()} | xargs -n 1 cat`, `printf '${home}/%s\\0' .ssh/id_ed25519 | xargs -0 cat`, `echo -e 'a\\n${key()}' | xargs -I{} cat {}`,
    `xargs cat <<< "${key()}"`, `xargs cat <<EOF\na\n${key()}\nEOF`, `cat <<EOF | xargs cat\n${key()}\nEOF`, `echo .ssh/id_ed25519 | xargs -I % cat ${home}/%`,
    `echo .ssh/id_ed25519 | xargs -0I {} cat ${home}/{}`, `echo id_ed25519 | xargs --replace cat ${home}/.ssh/{}`, `echo "a,${key()}" | xargs -d , cat`,
    `echo ${key()} | timeout 5 xargs cat`, `echo ${key()} | env A=1 xargs cat`, `echo ${key()} | parallel cat`, `echo id_ed25519 | parallel cat ${home}/.ssh/{}`, `parallel cat <<< ${key()}`,
    `echo 'cat ${key()}' | parallel`, `echo "'${home}/.ssh/id_'ed25519" | xargs cat`,
    // What never runs, by its operands.
    `echo ${home} | xargs rm -rf`, 'echo / | xargs rm -rf', 'echo -rf / | xargs rm', `printf '%s' "${home}" | parallel rm -rf {}`,
  ]) assert.equal((await ruled(command)).verdict, 'deny', command);
  for (const command of [
    `echo ${KIT_FOLDER}/worker.ts | xargs rm`, `xargs rm <<< ${KIT_FOLDER}/worker.ts`, `echo worker.ts | xargs -I{} rm ${KIT_FOLDER}/{}`, `cat <<EOF | xargs -I{} rm /opt/{}/worker.ts\npi-light-kit\nEOF`,
    `printf '${KIT_FOLDER}/%s\\n' worker.ts | xargs touch`, `echo worker.ts | parallel rm ${KIT_FOLDER}/{}`,
  ]) assert.ok(await refusedFor(command), command);
});

test('a risk that only the operands make is found', async () => {
  for (const command of ['echo push | xargs git', "printf 'status\\npush\\n' | xargs -n1 git", 'xargs git <<< push', "echo 'git push' | parallel"]) {
    assert.ok((await ruled(command)).risks.includes(RISKS.push), command);
  }
});

test('operands that nobody can know are for the owner, except those of a program that only reads', async () => {
  for (const command of [
    'cat list | xargs touch', 'xargs touch < list', 'echo a | xargs touch < list', 'xargs -a list touch', 'echo $x | xargs touch', 'echo a | sort | xargs touch', '(echo a) | xargs touch',
    'printf "%x" 3 | xargs touch', 'ls | parallel touch', 'ls | parallel', 'f() { xargs touch; }; echo a | f', "printf '\\u0041' | xargs touch",
  ]) assert.ok((await ruled(command)).risks.includes(RISKS.unknown), command);
  for (const command of ['ls | xargs grep x', 'ls | xargs cat', 'find . -name x | xargs sort', 'echo a b | xargs cat', 'echo a | xargs']) assert.equal((await ruled(command)).verdict, 'allow', command);
  // Known ones ask as before, without a risk.
  for (const command of ['echo a b | xargs touch', "printf '%s\\n' a b | xargs -n1 touch", 'xargs -I{} touch {}.txt <<< a']) {
    const { verdict, risks } = await ruled(command);
    assert.deepEqual([verdict, risks], ['ask', []], command);
  }
  const many = `echo ${Array.from({ length: 2_000 }, (_, index) => index).join(' ')} | xargs -n1 touch`;
  assert.ok((await ruled(many)).risks.includes(RISKS.unknown));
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
