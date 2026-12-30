// A restart whose call Pi Roam repeats after a crash, with Pi Roam's own tool in a real session: the kit's copy kills the
// worker once, after a person allowed the restart and before the tool has kept anything.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { script, World } from './world.ts';
import { YesPerson } from './yes-person.ts';

const person = new YesPerson();
let world: World;
/** A file that kills the worker right before the next tool of the gate starts, and one that stands for a server started earlier. */
let [kill, earlier] = ['', ''];
let restarts = 0;

const RESTART = 'pi__control__plugins__restart';
const START = 'return tool.execute(plain(checked), ';
const SERVER_START = 'serverStart: readServerStart(session),';

before(async () => {
  world = await World.start({
    supervised: () => { restarts++; },
    prepare: async (made) => {
      await person.prepare(made);
      const folder = await made.newFolder('crash');
      [kill, earlier] = [join(folder, 'kill'), join(folder, 'earlier')];
      const change = async (file: string, from: string, to: string, imports: string) => {
        const path = join(made.kit, file);
        const text = await readFile(path, 'utf8');
        assert.equal(text.split(from).length, 2, file);
        await writeFile(path, `${imports}\n${text.replace(from, () => to)}`);
      };
      await change('hosts/roam/guards/gate.ts', START, `if (existsSync(${JSON.stringify(kill)})) { rmSync(${JSON.stringify(kill)}); process.kill(process.pid, 'SIGKILL'); }\n          ${START}`,
        "import { existsSync, rmSync } from 'node:fs';");
      // All servers of a test run in its own process, so an earlier start has to be told.
      await change('worker.ts', SERVER_START, `serverStart: async (context) => (existsSync(${JSON.stringify(earlier)}) ? 1 : readServerStart(session)(context)),`, '');
    },
  });
});
after(() => world?.close());

test('a restart that was cut off before it began does not begin by itself', async () => {
  await writeFile(kill, '');
  const [result] = await world.run([script(`return await tools.${RESTART}({})`)]);
  assert.equal(existsSync(kill), false, result!.text);
  assert.match(result!.text, /cut off before the server restarted.*Make the call again/);
  assert.equal(restarts, 0);
  assert.equal(person.questions().length, 1);
});

test('one that was cut off by a restart says so, and starts no other one', async () => {
  // The yes was for an earlier server; the repeated run finds the real one.
  await Promise.all([writeFile(kill, ''), writeFile(earlier, '')]);
  const session = await world.session([script(`return await tools.${RESTART}({})`), 'Done.']);
  const finished = world.send(session).then(() => world.finished(session));
  while (existsSync(kill)) await new Promise((resolve) => setTimeout(resolve, 1));
  await rm(earlier);
  const [result] = await finished;
  assert.equal(result!.isError, false, result!.text);
  assert.match(result!.text, /restarted/i);
  assert.equal(restarts, 0);
});
