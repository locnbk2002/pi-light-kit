'use strict';
// Words echo and printf print are text, not paths, unless something in the
// same command reads them back: a program on the pipe, a process substitution
// or a variable set by `printf -v`.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { checkScoutBlock } = require('../hooks/lib/scout-checker.cjs');

const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'scout-printed-'));
const ignoreFile = path.join(fixture, 'ignore');
fs.writeFileSync(ignoreFile, 'ignored_dir/\n');
test.after(() => fs.rmSync(fixture, { recursive: true, force: true }));

const FILE = 'ignored_dir/pkg/data.txt';

function blocked(command) {
  return checkScoutBlock({
    toolName: 'Bash',
    toolInput: { command },
    options: { cwd: fixture, claudeDir: fixture, ckignorePath: ignoreFile, checkBroadPatterns: false },
  }).blocked;
}

test('a printed path that something reads back is checked', () => {
  for (const command of [
    `echo ${FILE} | bash -c 'read p; cat "$p"'`,
    `echo ${FILE} | bash read-paths.sh`,
    `echo ${FILE} | python3 -c 'print(open(input()).read())'`,
    `echo ${FILE} | timeout 5 python3 x.py`,
    `echo ${FILE} | cat | python3 x.py`,
    `echo ${FILE} | { python3 x.py; }`,
    `echo ${FILE} | node x.js`,
    `printf '%s\\n' ${FILE} | node x.js`,
    `echo ${FILE} | sed 's/.*/cat &/e'`,
    `f() { read p; cat "$p"; }; echo ${FILE} | f`,
    `while read p; do cat "$p"; done < <(echo ${FILE})`,
    `python3 x.py < <(echo ${FILE})`,
    `printf -v p ${FILE}; cat "$p"`,
    `printf -vp ${FILE}; cat "$p"`,
    `builtin printf -v 'a[0]' ${FILE}`,
    `echo ${FILE} | # comment\n python3 x.py`,
    `echo ${FILE} | 2>log python3 x.py`,
    `echo ${FILE} | (python3 x.py)`,
    `echo ${FILE} | while true; do python3 x.py; done`,
    `cat() { read p; command cat "$p"; }; echo ${FILE} | cat`,
    `alias grep='xargs cat'\necho ${FILE} | grep`,
    `function tee { xargs cat; }; echo ${FILE} | tee`,
    `eval 'cat() { xargs head; }'; echo ${FILE} | cat`,
    `echo ${FILE} | ./cat`,
    `echo ${FILE} | tee >(xargs cat)`,
    `coproc P { echo ${FILE}; }; read p <&3`,
    `p=$(echo ${FILE} | cat); cat "$p"`,
  ]) assert.equal(blocked(command), true, command);
});

test('a printed path nothing reads back stays text', () => {
  for (const command of [
    `echo wrote ${FILE}`,
    `echo wrote ${FILE} && npm test`,
    `npm run build 2>&1 | tail -5; echo wrote ${FILE}`,
    `echo ${FILE}; python3 x.py`,
    `echo ${FILE} || python3 x.py`,
    `echo ${FILE} | grep data`,
    `echo ${FILE} | tee log`,
    `printf 'wrote %s\\n' ${FILE}`,
    `printf -v message "wrote ${FILE}"`,
    `echo '{"path":"${FILE}"}' | python3 -m json.tool`,
    `echo ${FILE}; echo 'use <(cmd) for process substitution'`,
    `echo ${FILE}; echo 'a | python3 b'; npm test`,
    `cat <<EOF\nhi\nEOF\necho ${FILE}`,
    `printf '%s\\n' ignored_dir/functions/foo.js ${FILE} | grep '\\.js$'`,
    `echo ${FILE} | cat # source paths only`,
    `echo ${FILE} | grep function`,
    `echo ${FILE} | grep 'alias cat='`,
    `log() { date; }; echo ${FILE} | grep data`,
    `source env.sh && echo ${FILE} | tee log`,
    `export PATH="$HOME/bin:$PATH"; echo ${FILE} | tee log`,
    `eval "$(ssh-agent)"; echo ${FILE} | tee log`,
    `echo ${FILE}; for ((i=0;i<(3);i++)); do :; done`,
  ]) assert.equal(blocked(command), false, command);
});

test('a line of many commands is read in time close to its length', () => {
  const line = count => Array.from({ length: count }, (_, i) => `echo a/${i}; npm run b${i}`).join('; ');
  const time = (count) => {
    const start = process.hrtime.bigint();
    assert.equal(blocked(line(count)), false);
    return Number(process.hrtime.bigint() - start);
  };
  time(500);
  const small = time(1000);
  // Eight times the commands: about 8x when linear, 64x when quadratic.
  assert.ok(time(8000) < small * 30);
});
