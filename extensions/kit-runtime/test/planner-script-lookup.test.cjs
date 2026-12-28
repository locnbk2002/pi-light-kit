'use strict';
// The planner's lookup finds the kit's own set-active-plan.cjs in a git
// install, never the script of another product.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

test('the planner finds the git-installed script and ignores a Claude plugin', { skip: process.platform === 'win32' }, t => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'planner lookup ')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const planner = fs.readFileSync(path.join(__dirname, '../../../agents/planner.md'), 'utf8');
  const lookup = /^script="\$\((find .*)\)"\n(test -n "\$script" && node "\$script" )\{plan-dir\}$/m.exec(planner);
  assert.ok(lookup, 'planner.md holds the lookup command');
  const project = path.join(root, 'project');
  const agentDir = path.join(root, '.pi/agent');
  const kit = path.join(agentDir, 'git/github.com/owner/pi-light-kit/extensions/kit-runtime/scripts/set-active-plan.cjs');
  const other = path.join(root, '.claude/plugins/cache/x/scripts/set-active-plan.cjs');
  fs.mkdirSync(project);
  for (const file of [kit, other]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  const PATH = process.env.PATH;
  const find = variables => spawnSync('sh', ['-c', lookup[1]], {
    cwd: project, env: { PATH, ...variables }, encoding: 'utf8',
  }).stdout.trim();
  assert.equal(find({ HOME: root }), kit);
  assert.equal(find({ HOME: '/nonexistent', PI_CODING_AGENT_DIR: agentDir }), kit);

  // `node ""` exits 0, so an unfound script must fail before it, or it reads as an activated plan.
  const whole = variables => spawnSync('sh', ['-c', `script="$(${lookup[1]})"\n${lookup[2]}plans/x`], { cwd: project, env: { PATH, ...variables } }).status;
  assert.equal(whole({ HOME: root }), 0);
  assert.notEqual(whole({ HOME: '/nonexistent' }), 0);
});
