// The kit's own rules against those of the Pi CLI: a table of calls with the verdict of both, and every pattern of the
// CLI's rule file. Where the CLI's permission extension is installed, the table's `cli` column is checked with it.
// No call runs.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/pi-roam/v1';
import { NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { checkRules } from '../rules/check.ts';
import { checkCommand } from '../rules/check-command.ts';
import { RISKS } from '../rules/risks.ts';
import { RULE_CASES, type RuleCase, type Verdict } from './rule-cases.ts';
import { KIT, newFolder } from './world.ts';

const POLICY = fileURLToPath(new URL('./cli-policy.json', import.meta.url));
/** Where Pi keeps the extension; it is only read. */
const EXTENSION = join(homedir(), '.pi/agent/npm/node_modules/@gotgenes/pi-permission-system');

let root: string;
let work: string;
let home: string;
before(async () => {
  root = await newFolder('cli-rules');
  [work, home] = [join(root, 'work'), join(root, 'home')];
  const files = ['work/.env', 'work/.env.example', 'work/sub/.env.local', 'work/src/a.ts', 'src', 'home/.ssh/id_ed25519', 'home/.ssh/id_ed25519.pub', 'home/.config/gh/hosts.yml', 'home/.codex/auth.json'];
  for (const file of files) {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), 'x');
  }
  await symlink('.env', join(work, 'settings-link'));
  await symlink(join(home, '.ssh/id_ed25519'), join(work, 'key-link'));
  await symlink('/opt', join(work, 'to-elsewhere'));
});
after(() => rm(root, { recursive: true, force: true }));

/**
 * Calls that leave the working folder for another one below /tmp, where the tests' folders are: both hosts let everybody
 * write there, so a test of its own looks at which files they name.
 */
const STAYS_IN_TMP = /\.\.|~\/(?:notes|x)/;

const textOf = ([call]: RuleCase) => (typeof call === 'string' ? call : `${call.tool} ${call.path}`);

async function inRoam([call]: RuleCase) {
  const env = new NodeExecutionEnv({ cwd: work });
  const at = { node: '/usr/bin/node', kit: '/opt/kit', home };
  if (typeof call === 'string') return checkRules({ tool: 'bash', arguments: { command: call }, path: undefined, env, at }, context);
  const path = call.path.startsWith('~') ? home + call.path.slice(1) : join(call.path.startsWith('/') ? '/' : work, call.path);
  return checkRules({ tool: call.tool, arguments: call, path, env, at }, context);
}

test('every call of the table gets the verdict of the CLI, or the one listed beside it', async (t) => {
  for (const each of RULE_CASES) {
    const [, cli, roam = cli] = each;
    if (STAYS_IN_TMP.test(textOf(each))) continue;
    await t.test(textOf(each), async () => {
      const { verdict, reasons } = await inRoam(each);
      assert.equal(verdict, roam, reasons.join('; '));
      if (verdict !== 'allow') assert.ok(reasons.length > 0);
    });
  }
});

test('leaving the working folder asks wherever it stands', () => {
  for (const each of RULE_CASES) {
    const call = each[0];
    if (typeof call !== 'string' || !STAYS_IN_TMP.test(call)) continue;
    const { touches } = checkCommand(call, '/work/project', '/home/u');
    assert.ok(touches.some(({ path, writes }) => writes && !path.startsWith('/work/project')), call);
  }
});

test('what only the owner may allow is told apart, however it is put', async () => {
  const cases: readonly (readonly [command: string, risk: keyof typeof RISKS | undefined])[] = [
    ['git push', 'push'], ['env A=1 git push', 'push'], ['sh -c "git push"', 'push'], ['echo main | xargs git push', 'push'], ['gh pr merge 3', 'merge'],
    ['gh release create v1', 'release'], ['npm publish', 'publish'], ['kubectl delete pod x', 'deploy'], ['gh auth token', 'credentials'], ['cat .env', 'credentials'],
    ['sudo ls', 'root'], ['gh api -X PUT repos/a/b/pulls/3/merge', 'unknown'], ['ssh build-host git push', 'unknown'], ['$X push', 'unknown'],
    ['git reset --hard', undefined], ['echo x > /opt/x', undefined], ['curl https://example.com', undefined],
    // For the whole machine, or only for this project.
    ['npm install -g x', 'machine'], ['pnpm add --global x', 'machine'], ['yarn global add x', 'machine'], ['brew install x', 'machine'], ['pip install x', 'machine'],
    ['pip install --user x', 'machine'], ['python3 -m pip install x', 'machine'], ['.venv/bin/pip install x', undefined], ['. .venv/bin/activate && pip install x', undefined], ['pip install -t lib x', undefined],
    // Nobody can read these for sure.
    ['case $x in a) ls;; esac', 'unknown'], ['echo "unfinished', 'unknown'], ['cd $DIR && ls', 'unknown'], ['rm -rf $DIR', 'unknown'], ['git -C $DIR status', 'unknown'],
    // Another program through a variable.
    ['GIT_SSH_COMMAND=./x git fetch', 'unknown'], ['LD_PRELOAD=./x.so ls', 'unknown'], ['env BASH_ENV=./x bash script.sh', 'unknown'], ['export GIT_EDITOR=./x', 'unknown'],
    // A text that can be read is judged by what it says.
    ['sh -c "ls"', undefined], ['eval ls', undefined],
  ];
  for (const [command, risk] of cases) {
    const { verdict, risks } = await inRoam([command, 'ask']);
    assert.equal(verdict, 'ask', command);
    if (risk === undefined) assert.deepEqual(risks, [], command);
    else assert.ok(risks.includes(RISKS[risk]), `${command}: ${risks.join()}`);
  }
});

/** What a command touches from /work/project, far from the folders where everybody may write. */
const written = (command: string) => checkCommand(command, '/work/project', '/home/u').touches.filter(({ writes }) => writes).map(({ path }) => path);
const asksAs = (command: string) => checkCommand(command, '/work/project', '/home/u').findings;

test('a file is judged from every folder the command may be in by then', () => {
  const both = ['/other/f', '/work/other/f'];
  const cases: readonly (readonly [command: string, paths: readonly string[]])[] = [
    // The change of folder may not happen, or happens somewhere else.
    ['false && cd /tmp; echo x > ../other/f', both], ['cd /tmp & echo x > ../other/f', ['/work/other/f']], ['true || cd /tmp; echo x > ../other/f', both],
    ['if [ -d x ]; then cd /tmp; fi; echo x > ../other/f', both], ['while read x; do cd /tmp; done; echo x > ../other/f', both], ['for i in 1 2; do echo x > ../other/f; cd /tmp; done', both],
    ['(cd /tmp); echo x > ../other/f', ['/work/other/f']], ['x=$(cd /tmp); echo x > ../other/f', ['/work/other/f']], ['{ cd /tmp; } & echo x > ../other/f', ['/work/other/f']],
    ['cd /tmp; echo x > ../other/f', both], ['cd /tmp\necho x > ../other/f', both], ['sh -c "cd /tmp"; echo x > ../other/f', ['/work/other/f']],
    ['f() { cd /tmp; }; echo x > ../other/f', ['/work/other/f']], ['cd /tmp; cd -; echo x > ../other/f', both], ['pushd /tmp; popd; echo x > ../other/f', both],
    // It happened for sure.
    ['cd /tmp && echo x > ../other/f', ['/other/f']], ['cd /tmp || exit 1; echo x > ../other/f', ['/other/f']], ['f() { cd /tmp; }; f && echo x > ../other/f', ['/other/f']],
    ['cd sub && echo x > ../other/f', ['/work/project/other/f']], ['{ cd /tmp && ls; } && echo x > ../other/f', ['/other/f']],
  ];
  for (const [command, paths] of cases) {
    const found = written(command).filter((path) => path.endsWith('/other/f'));
    for (const path of paths) assert.ok(found.includes(path), `${command}: ${path} is not among ${found.join()}`);
    if (paths.length === 1) assert.deepEqual([...new Set(found)], paths, command);
  }
  // A pipe's last part may run in the shell itself.
  for (const command of ['cd /tmp | true; echo x > ../other/f', 'ls | cd /tmp; echo x > ../other/f', 'if true; then cd /tmp; else echo x > ../other/f; fi']) {
    assert.ok(written(command).includes('/work/other/f'), command);
  }
});

test('a folder that changes again and again, or in too many ways, is for the owner', () => {
  for (const command of ['while true; do cd sub; rm x; done', `${Array.from({ length: 40 }, (_, index) => `cd d${index}`).join('; ')}; rm x`]) {
    assert.ok(asksAs(command).some(({ risk, reason }) => risk === 'unknown' && /folder/.test(reason)), command);
  }
});

test('an option that names a folder counts like a change to it', () => {
  const cases: readonly (readonly [command: string, path: string])[] = [
    ['git -C sub -C ../.. checkout -- a/f', '/work/a/f'], ['git -C /srv/repo checkout -- a/f', '/srv/repo/a/f'], ['make -C /srv a/f', '/srv/a/f'], ['make --directory=/srv a/f', '/srv/a/f'], ['make -C/srv a/f', '/srv/a/f'],
    ['env -C /srv touch a/f', '/srv/a/f'], ['env --chdir=/srv touch a/f', '/srv/a/f'], ['npm --prefix /srv run x -- a/f', '/srv/a/f'], ['npm run x --prefix /srv -- a/f', '/srv/a/f'], ['pnpm --dir /srv x a/f', '/srv/a/f'],
    ['yarn --cwd /srv x a/f', '/srv/a/f'], ['cargo -C /srv run a/f', '/srv/a/f'], ['tar -C /srv -xf a/f', '/srv/a/f'], ['sudo -D /srv touch a/f', '/srv/a/f'], ['env -C /srv sh -c "echo > a/f"', '/srv/a/f'],
  ];
  for (const [command, path] of cases) assert.ok(written(command).includes(path), `${command}: ${written(command).join()}`);
});

test('no limit hides what never runs', async () => {
  const many = Array.from({ length: 1_500 }, (_, index) => `f${index}`).join(' ');
  const nested = 'env '.repeat(14);
  const commands: readonly (readonly [command: string, verdict: Verdict])[] = [
    [`cat ${many}`, 'ask'], [`cat ${many} ~/.ssh/id_ed25519`, 'deny'], [`cat ${many} key-link`, 'deny'],
    [`${nested}ls`, 'ask'], [`${nested}rm -rf /`, 'deny'], ['case $x in a) ls;; esac; rm -rf /', 'deny'], ['echo "x; rm -rf ~', 'deny'],
    ['cd / && rm -rf *', 'deny'], ['cd ~; rm -rf ./*', 'deny'], ['cd / && rm -rf .', 'deny'],
  ];
  for (const [command, expected] of commands) {
    const { verdict, risks, reasons } = await inRoam([command, expected]);
    assert.equal(verdict, expected, `${command.slice(0, 40)}: ${reasons.join('; ')}`);
    if (expected === 'ask') assert.ok(risks.includes(RISKS.unknown), command.slice(0, 40));
  }
});

test('the reasons of a call have one order, however fast its files are looked up', async () => {
  const command = 'cat .env ~/.gnupg/*; cp a /opt/b /opt/a; git push; curl https://example.com';
  const env = new NodeExecutionEnv({ cwd: work });
  const slow = Object.create(env, { canonicalPath: { value: async (path: string, inner: typeof context) => {
    await new Promise((resolve) => setTimeout(resolve, Math.random() * 20));
    return env.canonicalPath(path, inner);
  } } }) as NodeExecutionEnv;
  const at = { node: '/usr/bin/node', kit: '/opt/kit', home };
  const runs = await Promise.all(Array.from({ length: 8 }, () => checkRules({ tool: 'bash', arguments: { command }, path: undefined, env: slow, at }, context)));
  for (const { reasons, risks } of runs) assert.deepEqual([reasons, risks], [runs[0]!.reasons, runs[0]!.risks]);
});

test('every pattern of the CLI\'s rule file has its counterpart', async () => {
  const { bash } = JSON.parse(readFileSync(POLICY, 'utf8')).permission as { bash: Record<string, Verdict | { action: Verdict }> };
  const patterns = Object.entries(bash).map(([pattern, action]) => {
    const source = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/ \*$/, '( .*)?').replace(/(?<!\.)\*/g, '.*');
    return { pattern, action: typeof action === 'string' ? action : action.action, matches: new RegExp(`^${source}$`, 's') };
  });
  /** As the CLI does it for one simple command: the last pattern that matches decides. */
  const inCli = (command: string) => patterns.findLast(({ matches }) => matches.test(command))!.action;
  /** Patterns that stand for text no real command has at that place, or that the table lists as a difference. */
  const left = new Set(['git --git-dir=* checkout*', 'bash -n *']);
  let compared = 0;
  for (const { pattern } of patterns) {
    if (pattern === '*' || left.has(pattern)) continue;
    const command = pattern
      .replace('rm *$*', 'rm $y').replace('rm *`*', 'rm `y`').replace('cd *$*', 'cd $y').replace('--no-preserve-root*', ' --no-preserve-root')
      .replace(/\*(?=:\/\/)/g, 'https').replace(/\*(?=-)/g, 'y ').replace(/:\*$/, ':80/y').replace(/(?<=\S)\*$/, '').replace(/\*/g, 'y').replace(/ {2,}/g, ' ');
    // The CLI's rules name one machine; here every `ssh` asks, as the table says.
    if (/^ssh /.test(command)) continue;
    const { verdict, reasons } = await inRoam([command, 'allow']);
    assert.equal(verdict, inCli(command), `${pattern}: ${command}: ${reasons.join('; ')}`);
    compared++;
  }
  assert.ok(compared > 280, `${compared} patterns compared`);
});

test("the table's column for the CLI is what its extension says", async (t) => {
  if (!existsSync(EXTENSION)) return t.skip('the Pi CLI and its permission extension are not installed here');
  // A copy, because the extension finds the CLI's packages beside itself, and writes only below its home folder.
  const modules = join(root, 'cli/node_modules');
  const beside = dirname(dirname(EXTENSION));
  for (const name of ['@gotgenes/pi-permission-system', 'jsonc-parser', 'tree-sitter-bash', 'web-tree-sitter', 'yaml', 'zod']) {
    await cp(join(beside, name), join(modules, name), { recursive: true, dereference: true });
  }
  const packages = fileURLToPath(new URL('../..', import.meta.resolve('@earendil-works/pi-coding-agent')));
  await mkdir(join(modules, '@earendil-works'), { recursive: true });
  for (const [name, from] of [
    ['@earendil-works/pi-coding-agent', join(KIT, 'node_modules/@earendil-works/pi-coding-agent')],
    ['@earendil-works/pi-tui', join(packages, 'pi-tui')], ['typebox', join(KIT, 'node_modules/typebox')],
  ] as const) await symlink(from, join(modules, name));
  await mkdir(join(home, '.pi/agent/extensions/pi-permission-system'), { recursive: true });
  await cp(POLICY, join(home, '.pi/agent/extensions/pi-permission-system/config.json'));

  const calls = RULE_CASES.map(([call]) => (typeof call === 'string' ? { tool: 'bash', input: { command: call } } : { tool: call.tool, input: { path: call.path } }));
  const script = fileURLToPath(new URL('./cli-permissions.ts', import.meta.url));
  const stdout = await new Promise<string>((resolve, reject) => {
    // An environment built from nothing: a variable of a running Pi would lead the extension to the person's own files.
    const child = execFile(process.execPath, [script, join(modules, '@gotgenes/pi-permission-system'), work], {
      env: { HOME: home, PATH: '/usr/bin:/bin' }, cwd: KIT, maxBuffer: 64 * 1024 * 1024,
    }, (error, out, err) => (error === null ? resolve(out) : reject(new Error(`${error.message}\n${err}`))));
    child.stdin!.end(JSON.stringify(calls));
  });
  const line = stdout.split('\n').find((text) => text.startsWith('ANSWERS '));
  assert.ok(line, stdout);
  const answers = JSON.parse(line.slice(8)) as { verdict: Verdict; reason: string }[];
  const wrong = RULE_CASES.flatMap((each, index) => (answers[index]!.verdict === each[1] || STAYS_IN_TMP.test(textOf(each))
    ? [] : [`${textOf(each)}: ${answers[index]!.verdict}, not ${each[1]}: ${answers[index]!.reason.slice(0, 200)}`]));
  assert.deepEqual(wrong, []);
});
