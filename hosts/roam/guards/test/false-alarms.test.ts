// Ordinary commands that once asked the owner, each beside one that looks like it and must still ask or be refused.
import assert from 'node:assert/strict';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { BACKGROUND_CONTEXT as context } from '@earendil-works/pi-roam/v1';
import { NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import { settingsCommand } from '../roam-settings.ts';
import { checkCommand } from '../rules/check-command.ts';
import { checkRules } from '../rules/check.ts';
import { RISKS } from '../rules/risks.ts';
import { newFolder } from './world.ts';

let home: string;
let work: string;
before(async () => {
  home = await newFolder('alarms');
  work = join(home, 'project');
  await mkdir(work);
  await mkdir(join(home, '.config/pi/skills/web'), { recursive: true });
});
after(() => rm(home, { recursive: true, force: true }));

const ruled = (command: string) => checkRules({ tool: 'bash', arguments: { command }, path: undefined, env: new NodeExecutionEnv({ cwd: work }), home }, context);
/** Why `command` is high-risk, refused, or about Pi Roam itself. Its ordinary questions do not count. */
async function alarms(command: string): Promise<readonly string[]> {
  const { verdict, reasons, risks } = await ruled(command);
  const settings = await settingsCommand(new NodeExecutionEnv({ cwd: work }), command, { home, kit: '/opt/pi-light-kit', requires: [], pi: [] }, context);
  return [...(risks.length > 0 || verdict === 'deny' ? reasons : []), ...settings.map(({ what }) => what)];
}
const quiet = async (...commands: readonly string[]) => {
  for (const command of commands) assert.deepEqual(await alarms(command), [], command);
};
const loud = async (...commands: readonly string[]) => {
  for (const command of commands) assert.notDeepEqual(await alarms(command), [], command);
};
/** The whole answer of the kit's rules, ordinary questions included. */
const answer = async (command: string) => {
  const { verdict, risks } = await ruled(command);
  return verdict === 'ask' ? (risks.length > 0 ? 'owner' : 'editors') : verdict;
};
/** What `command` is judged by, without a disk. */
const checked = (command: string) => checkCommand(command, '/work', '/home/u');

test('a variable with one fixed value is judged by that value', async () => {
  await quiet(
    'W=~/code/work; mkdir -p $W; cd $W', 'd=/tmp/review.FUU408; ls $d; rm "$d/a.txt"', 'D=sub\nrm -rf "${D}/old"', 'A=/tmp/a; B=$A/b; rm -rf "$B"',
    'W=/tmp/x; for f in a b; do rm "$W/a"; done', 'W=/tmp/x; while IFS= read -r line; do rm "$W/a"; done < list', 'W=/tmp/x; git -C $W status', 'W=/tmp/x; f() { rm $W/a; }; f',
  );
  const deleted = (command: string) => checked(command).touches.filter(({ deletes }) => deletes !== undefined).map(({ path }) => path);
  assert.deepEqual(deleted('W=~/code; rm -rf $W/old'), ['/home/u/code/old']);
  assert.ok(deleted('W=~/code; cd $W && rm old').includes('/home/u/code/old'));
});

test('a known value is refused or asked about like the same text in its place', async () => {
  for (const command of ['W=/; rm -rf $W', 'W=~; rm -rf "$W"', 'W=/; rm -rf "${W}"*', 'K=~/.ssh/id_ed25519; cat $K', 'W=~/.ssh; cd $W && cat ./id_ed25519']) {
    assert.equal((await ruled(command)).verdict, 'deny', command);
  }
  const { touches } = checked('W=/opt/x; echo a > $W/b; cp a $W/c');
  for (const path of ['/opt/x/b', '/opt/x/c']) assert.ok(touches.some((touch) => touch.path === path && touch.writes), path);
  await loud('d=~/.config/pi/skills/web; cp a "$d/SKILL.md"', 'd=~/.config/pi; rm -rf $d', 'A=push; git $A origin main');
});

test('a variable that may have another value stays unknown', () => {
  for (const command of [
    // Never set, set by something else, or only later.
    'rm $1', 'rm "$X"', 'X=$(cat f); rm $X', 'X=$Y; rm $X', 'rm $X; X=/tmp/x', 'f() { rm $X; }; f; X=/tmp/x', 'cat <<E; X=/tmp/x\n$(rm $X)\nE', 'X=/tmp/x rm $X', 'X=/tmp/a Y=$X; rm $Y',
    // Set twice, or only perhaps.
    'X=/tmp/x; X=/; rm $X', 'X=/tmp/x; X+=/../..; rm $X', 'true && X=/tmp/x; rm $X', 'false || X=/tmp/x; rm $X', 'if a; then X=/tmp/x; fi; rm $X', 'while a; do X=/tmp/x; done; rm $X',
    '(X=/tmp/x); rm $X', 'X=/tmp/x | cat; rm $X', 'X=/tmp/x & rm $X', 'f() { X=/tmp/x; }; rm $X', 'X=/tmp/x > /no/file; rm $X', 'X=/tmp/x; f() { X=/; }; f; rm $X', 'X=/tmp/x; if a; then X=/; fi; rm $X',
    // Set without an assignment.
    'X=/tmp/x; read X; rm $X', 'X=/tmp/x; read -r X < f; rm $X', 'X=/tmp/x; read -ra X; rm $X', 'X=/tmp/x; read -aX; rm $X', 'X=/tmp/x; read $N; rm $X', 'X=/tmp/x; "re"ad X; rm $X', 'X=/tmp/x; builtin read X; rm $X',
    'X=/tmp/x; command -p read X; rm $X', 'X=/tmp/x; unset X; rm $X', 'X=/tmp/x; printf -v X /; rm $X', 'X=/tmp/x; printf -vX /; rm $X', 'X=/tmp/x; printf $A X; rm $X', 'X=/tmp/x; export X=/; rm $X',
    'X=/tmp/x; declare X=/; rm $X', 'X=/tmp/x; declare -n Y=X; Y=/; rm $X', 'X=/tmp/x; declare "X=/"; rm $X', 'X=/tmp/x; for X in / /etc; do rm $X; done', 'X=/tmp/x; mapfile X; rm $X', 'X=/tmp/x; getopts a X; rm $X',
    'X=/tmp/x; time X=/; rm $X', 'X=/tmp/x; time -p X=/; rm $X', 'X=/tmp/x; time X+=/..; rm $X', 'X=/tmp/x; time IFS=/; rm $X', 'X=/tmp/x; $C X; rm $X', 'X=/tmp/x; command $C X; rm $X', 'X=/tmp/x; X=(/ /etc); rm $X', 'X=/tmp/x; X[0]=/; rm $X', 'X=3; ((X++)); rm $X', 'X=3; echo $((X=4)); rm $X', 'X=3; echo $[X=4]; rm $X',
    'X=3; [[ X=4 -eq 4 ]]; rm $X', 'X=3; let X=4; rm $X', 'X=3; echo ${X:=4}; rm $X', 'X=3; echo ${Y:X=4}; rm $X', 'X=3; exec {X}>f; rm $X', 'X=3; echo $\\\n{X:=4}; rm $X',
    // The document goes on where a joined line only looks like its end.
    'cat <<E\na\\\nE\nX=/tmp/x\nE\nrm $X',
    // A name or a sign on two lines.
    "X=/tmp/x; cat <<'\\E'\n\\E\nX=/\nE\nrm $X", 'X=/tmp/x; X\\\n=/; rm $X', 'X=/tmp/x; XY=/; rm $X\\\nY', 'X=/tmp/x; X=\\\n(/ /etc); rm $X', 'X=/tmp/x; rm "$X\\\nY"',
    // What sets it stands somewhere else, or runs later.
    'X=/tmp/x; . ./f; rm $X', 'X=/tmp/x; source f; rm $X', 'X=/tmp/x; eval "$Y"; rm $X', "X=/tmp/x; eval 'X=/'; rm $X", "X=/tmp/x; trap 'X=/' DEBUG; rm $X", "X=/tmp/x; . /dev/stdin <<'E'\nX=/\nE\nrm $X",
    // The shell makes something else of the value.
    'X="/tmp/a /"; rm $X', "X='/tmp/*'; rm $X", "X='~/x'; rm $X", 'IFS=/; X=/tmp/x; rm $X', 'X=/tmp/x; export IFS=/; rm $X', "X=$'\\u0061'; rm $X", "X=$'/a'; Y=$X; rm $Y", 'PWD=/tmp; cd /; rm $PWD', 'RANDOM=3; rm $RANDOM', "X='a,/'; rm {$X,b}", 'X=; rm $X/a',
    // Another shell does not know it, and the kit's own stand-in for an unknown part is no variable of the text.
    "X=/tmp/x; sh -c 'rm $X'", 'bash -c "x=/tmp/x; rm $Y"',
  ]) assert.ok(checked(command).findings.some(({ risk }) => risk === 'unknown'), command);
});

test('a value is never a word of the shell itself', () => {
  // `$X` runs a program of that name here; it begins no branch and hides nothing behind it.
  for (const word of ['if', 'time', 'function', 'case', '{']) assert.ok(checked(`X=${word}; $X git push`).findings.length > 0, word);
});

test('the text of a file that is written says nothing about this command', async () => {
  const script = (body: string, before = 'cd ~/code/work') => `${before}; cat > docker/run.sh <<'E'\n${body}\nE`;
  await quiet(script('docker run -e HOME=/home/x img'), script('export HOME=/n\necho "$y/n"'), script('W=/other\n((W++))', 'W=~/code/work; cd $W'), script('read -p "ok [Y/n]" HOME'));
  // Here it does: it runs, or the shell fills it in.
  await loud(
    "so''urce /dev/stdin <<'E'\nHOME=/x\nE\ncd ~/a", "\\. /dev/stdin <<'E'\nHOME=/x\nE\ncd ~/a", "ev''al \"$(cat <<'E'\nHOME=/x\nE\n)\"; cd ~/a", "$S \"$(cat <<'E'\nHOME=/x\nE\n)\"; cd ~/a",
    // This one ends at the line `\\E`, so that what follows runs.
    "cat <<'\\E'\n\\E\nHOME=/x\nE\ncd ~/a",
    "cat <<~/'E'\n~/E\nHOME=/x\n/home/u/E\ncd ~/a", "cat <<E'F'\nEF\nHOME=/x\nE'F'\ncd ~/a",
    "cat() { . /dev/stdin; }; cat <<'E'\nHOME=/x\nE\ncd ~/a",
    "source /dev/stdin <<'E'\nHOME=/x\nE\ncd ~/a", 'cat <<E\n$(HOME=/x; cd ~/a)\nE', 'HOME=/x; cd ~/a', "bash <<'E'\nHOME=/x; cd ~/a\nE", "cat > a <<'E'\nx\nE\ncd $W");
  // Where the rest cannot be read, nobody knows that it is only a text.
  await loud("case $x in a) ;; esac; cat <<'E'\nHOME=/x\nE\ncd ~/a");
});

test('a here-document ends where the shell ends it', () => {
  const runs = (command: string) => checked(command).runs.map(({ program }) => program);
  for (const [start, end] of [['E', 'E'], ["'E'", 'E'], ['"E F"', 'E F'], ['\\E', 'E'], ["'\\E'", '\\E'], ['~/E', '~/E']]) {
    assert.deepEqual(runs(`cat <<${start}\nnone\n${end}\nlast`), ['cat', 'last'], start);
  }
  assert.deepEqual(runs('cat <<E\na\\\nE\nnone\nE\nlast'), ['cat', 'last']);
  assert.deepEqual(runs("cat <<'E'\na\\\nE\nlast"), ['cat', 'last']);
  assert.deepEqual(runs('cat <<E\na\\\\\nE\nlast'), ['cat', 'last']);
});

test('a list in braces is taken apart also beside quotes', async () => {
  const deleted = (command: string) => checked(command).touches.filter(({ deletes }) => deletes !== undefined).map(({ path }) => path);
  assert.deepEqual(deleted('W=/opt/x; rm "$W"/{a,../b}'), ['/opt/x/a', '/opt/b']);
  assert.deepEqual(deleted("rm '/opt/{a,b}'"), ['/opt/{a,b}']);
  assert.equal(await answer('W=/opt; rm "$W"/{a,b}'), 'editors');
  assert.equal(await answer('W=~; rm -rf "$W"/{a,../alarms-none/..,/}'), await answer('rm -rf ~/{a,../alarms-none/..,/}'));
  assert.equal(await answer('W=/tmp; rm -rf "$W"/{a,..}'), 'deny');
  // Which of its signs stand in quotes is not told apart.
  assert.equal(await answer('W=/tmp/x; rm "$W"/{"a,b",/}'), 'owner');
  assert.equal(await answer('W=/tmp/x; rm "$W"/{a,{b,c}}'), 'owner');
  assert.equal(await answer('W=/tmp/x; rm "$W"/{1..3}'), 'owner');
  assert.equal(await answer('W=/tmp/x; rm "$W"/{}'), 'allow');
});

test('the exact answer where a question went away', async () => {
  const cases: Readonly<Record<string, readonly string[]>> = {
    allow: ['W=/tmp/x; cd $W', 'd=/tmp/x; rm "$d/a.txt"', 'GH_TOKEN=$(gh auth token) gh repo view a/b', 'ssh -T git@github.com', "printf '/n' | tr '/' '/n'"],
    // Outside the working folder is still a question, but one that others than the owner may answer.
    editors: ['W=/opt/x; mkdir -p $W; cd $W', 'W=/opt/x; rm $W/a', "./printf '/n'", "./tr '/n' b"],
    owner: ['cd $W', 'rm "$d/a.txt"', 'GH_TOKEN=$(gh auth token) env', 'ssh git@github.com', 'W=push; git $W'],
    deny: ['W=/; rm -rf $W', 'W=~; rm -rf "$W"'],
  };
  for (const [expected, commands] of Object.entries(cases)) for (const command of commands) assert.equal(await answer(command), expected, command);
});

test('the words of printf and tr are text and no files', () => {
  const written = (command: string) => checked(command).touches.filter(({ writes, sure }) => writes && sure).map(({ path }) => path);
  assert.deepEqual(written("printf '/n' | tr '/' '/n'"), []);
  assert.deepEqual(written("printf '/n' > /opt/x"), ['/opt/x']);
  assert.deepEqual(written("printf '/n' | tee /n"), ['/n']);
});

test('pi-roam counts as the command only where it runs', async () => {
  await quiet(
    'gh search repos "pi-roam plugin"', 'gh search repos pi-roam', "npm search 'keywords:pi-roam-plugin'", 'npm search pi-roam', 'which node pi-roam', 'npm pack @earendil-works/pi-roam@1.12.0', 'npm view pi-roam version',
    'git clone https://github.com/x/pi-roam', 'gh repo view x/pi-roam', 'R=node_modules/@earendil-works/pi-roam; ls $R', 'R=node_modules/@earendil-works/pi-roam; npm test',
  );
  await loud(
    'pi-roam stop', 'npx pi-roam stop', 'npx @earendil-works/pi-roam@1.12.0 login', './node_modules/.bin/pi-roam stop', 'npm exec pi-roam stop', 'npm run pi-roam', 'pnpm dlx pi-roam stop', 'which pi-roam && pi-roam stop',
    'P=pi-roam; $P stop', 'P=pi-roam; npx $P stop', "P='pi-roam stop'; eval $P", "P='pi-roam stop'; sh -c \"$P\"", '$(which pi-roam) stop', 'which pi-roam | xargs -I{} {} stop', 'sh -c "pi-roam stop"', 'docker exec x pi-roam stop', 'tmux new pi-roam',
    'node node_modules/@earendil-works/pi-roam/dist/pi-roam.js login', "gh alias set x '!pi-roam stop'", 'npm install ~/.config/pi/plugins/pi-roam',
  );
});

test('a sign-in of gh that only gh gets does not ask', async () => {
  await quiet('GH_TOKEN=$(gh auth token --user a-b) gh repo view a/b', 'GITHUB_TOKEN="$(gh auth token -u x 2>/dev/null)" gh pr list', 'GH_TOKEN=$(gh auth token) gh api user');
  for (const command of [
    'gh auth token', 'echo $(gh auth token)', 'GH_TOKEN=$(gh auth token) env', 'GH_TOKEN=$(gh auth token) node x.js', 'GH_TOKEN=$(gh auth token); gh repo view', 'export GH_TOKEN=$(gh auth token); gh repo view',
    'GH_TOKEN=$(gh auth token >&2) gh repo view', 'GH_TOKEN=$(gh auth token 1>&2) gh repo view', 'GH_TOKEN=$(gh auth token 2>/dev/null >&2) gh repo view', 'GH_TOKEN=$(gh auth token >/dev/tty) gh repo view', 'GH_TOKEN=$(gh auth token)x gh repo view',
    'GH_TOKEN=$(gh auth token) gh my-extension', 'GH_TOKEN=$(gh auth token) gh extension exec x', 'GH_TOKEN=$(gh auth token) gh pr checkout 3', 'GH_TOKEN=$(gh auth token) gh repo clone a/b', 'GH_TOKEN=$(gh auth token) gh --repo a/b x',
    'GH_TOKEN=$(gh auth token) gh repo view --web', 'GH_TOKEN=$(gh auth token) gh repo view -w', 'GH_TOKEN=$(gh auth token) gh repo view $X', 'GH_TOKEN=$(gh auth token) gh repo view "$X"', 'GH_TOKEN=$(gh auth token) gh repo view "-$X"', 'GH_TOKEN=$(gh auth token) gh repo view a/b "--$X"', 'GH_TOKEN=$(gh auth token) gh repo fork --clone', 'GH_TOKEN=$(gh auth token) gh pr create',
    'X=$(gh auth token) gh repo view', 'GH_TOKEN=$X gh issue view "$(gh auth token)"', 'GH_TOKEN=$(gh auth token) gh issue view "$(gh auth token)"', 'GH_TOKEN=${X:-$(gh auth token)} gh repo view', 'GH_TOKEN=$(gh auth token | tee f) gh repo view',
    'GH_TOKEN=$(gh auth token > f) gh repo view', 'GH_TOKEN=$(gh auth token; gh auth token >&2) gh repo view', 'PATH=. GH_TOKEN=$(gh auth token) gh repo view', 'PATH=.; GH_TOKEN=$(gh auth token) gh repo view',
    'GH_HOST=x.example GH_TOKEN=$(gh auth token) gh repo view', 'gh() { env; }; GH_TOKEN=$(gh auth token) gh repo view', 'GH_TOKEN=$(gh auth token) ./gh repo view', 'GH_TOKEN=$(gh auth token) gh auth status -t', 'GH_TOKEN=$(gh auth token) gh $X',
  ]) assert.ok((await ruled(command)).risks.includes(RISKS.credentials), command);
  // What `gh` then does is judged as always.
  await loud('GH_TOKEN=$(gh auth token) gh pr merge 3');
});

test('a greeting to a known Git server does not ask', async () => {
  await quiet('ssh -T git@github.com', 'ssh -T git@gitlab.com 2>&1 || true', 'timeout 10 ssh -T git@github.com', 'ssh -T -o BatchMode=yes -o ConnectTimeout=5 git@github.com');
  await loud(
    'ssh -T git@github.com ls', 'ssh git@github.com', 'ssh -T git@example.com', 'ssh -T root@github.com', 'ssh -T github.com', 'ssh -T -o ProxyCommand=./x git@github.com', 'ssh -T -oProxyCommand=./x git@github.com', 'ssh -T -F x git@github.com',
    'cat list | xargs ssh -T git@github.com', 'xargs -n1 ssh -T git@github.com', 'parallel ssh -T git@github.com', 'fd a -x ssh -T git@github.com', 'fd a --exec-batch ssh -T git@github.com', 'find . -exec ssh -T git@github.com {} +', './ssh -T git@github.com', './timeout 10 ssh -T git@github.com', '/tmp/timeout 10 ssh -T git@github.com', 'npx ssh -T git@github.com', 'pnpm exec ssh -T git@github.com', 'PATH=. ssh -T git@github.com', 'export PATH=.:$PATH; ssh -T git@github.com', 'ssh -T -R 1:localhost:2 git@github.com', 'ssh -T $X git@github.com', 'ssh -T host git@github.com',
  );
  assert.equal(await answer('timeout 10 ssh -T git@github.com'), 'allow');
  for (const other of ['./timeout 10', '/tmp/timeout 10', 'npx', 'xargs', 'PATH=.']) assert.equal(await answer(`${other} ssh -T git@github.com`), 'owner', other);
});

test('reading a skills folder does not ask, and changing it does', async () => {
  await quiet(
    'd=~/.config/pi/skills/web; cat "$d"/{base,api}.md', 'sed -n 1,5p ~/.config/pi/skills/web/SKILL.md', "awk '{print $1}' ~/.config/pi/skills/web/SKILL.md", 'd=~/.config/pi/skills; ls $d; sort $d/web/SKILL.md | head',
  );
  await loud(
    'sed -i s/a/b/ ~/.config/pi/skills/web/SKILL.md', "sed -n 'w ~/.config/pi/skills/web/x' a", 'sort -o ~/.config/pi/skills/web/x a', 'touch ~/.config/pi/skills/web/x', './cat ~/.config/pi/skills/web/x',
    'rg --pre ./x a ~/.config/pi/skills/web/SKILL.md', 'sort --compress-program=./x ~/.config/pi/skills/web/SKILL.md', 'sort -T ~/.config/pi/skills/web a', "sed -n -e p -e'w ~/.config/pi/skills/web/x' a",
    "sed -n '-ew ~/.config/pi/skills/web/x' a", 'sed "$s" ~/.config/pi/skills/web/SKILL.md', 'sed -f x ~/.config/pi/skills/web/SKILL.md', "awk '{print > FILENAME}' ~/.config/pi/skills/web/SKILL.md", 'awk -f x ~/.config/pi/skills/web/SKILL.md',
    'd=~/.config/pi/skills/web; cp a "$d"/{x,y}', 'd=~/.config/pi/skills/web; echo x > $d/y', 'd=~/.config/pi/skills/web; eval "$z"; cp a $d/y', 'd=~/.config/pi/skills/web; cp a ${d%/}/y', 'for f in ~/.config/pi/skills/web/*; do cp a $f; done', 'd=~/.config/pi/skills/web; python3 x.py "$d"',
    'd=~/.config/pi/skills/web; cd $d && touch x', 'd=~/.config/pi/plugins; rm -rf "$d"', 'XDG_CONFIG_HOME=~/.config/pi; npm test',
    // A program may get the value without a word of the command that says so.
    'd=~/.config/pi/skills/web; export d; npm test', 'set -a; d=~/.config/pi/skills/web; npm test', 'set -o allexport; d=~/.config/pi/skills/web; npm test', 'd=~/.config/pi/skills/web; export d+=; npm test', 'd=~/.config/pi/skills/web; declare -x d; npm test', 'export $n; d=~/.config/pi/skills/web; npm test',
  );
  await quiet('set -eu; d=~/.config/pi/skills/web; export OTHER=1; cat $d/SKILL.md');
  // A question stays one for the owner, and what a person never allows an agent stays refused.
  const settings = async (command: string) => [...new Set((await settingsCommand(new NodeExecutionEnv({ cwd: work }), command, { home, kit: '/opt/pi-light-kit', requires: [], pi: [] }, context))
    .map(({ refused }) => (refused === undefined ? 'asks' : 'refused')))];
  assert.deepEqual(await settings('d=~/.config/pi/skills/web; cp a $d/y'), ['asks']);
  assert.deepEqual(await settings('d=~/.config/pi; cp a $d/pi.json'), ['refused']);
  assert.deepEqual(await settings('d=/opt/pi-light-kit; rm $d/worker.ts'), ['refused']);
});
