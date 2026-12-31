// What happens to commands around the skills of an installed kit. Started by root-policy.sh on a system where the kit
// really belongs to root: for each place of a kit, a real session makes each call, and it has to end as expected.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { callAnswer, World } from './world.ts';
import { COMMANDS_FOR_OWN_KIT, commandsFor, OWN_KIT, PLACES } from './skill-commands.ts';

const AT_ONCE = 6;
const SESSIONS = 6;

const outcomeOf = (text: string) => (/needs a person's approval/.test(text) ? 'asks' : /Tool call blocked/.test(text) ? 'refused' : 'runs');

const wrong: string[] = [];
for (const [kit, expected] of [...PLACES.map((place) => [place, commandsFor(place)] as const), [OWN_KIT, COMMANDS_FOR_OWN_KIT] as const]) {
  const world = await World.start({
    installedAt: kit,
    prepare: async ({ home }) => {
      await mkdir(join(home, '.config/pi/skills/mine/scripts'), { recursive: true });
      await writeFile(join(home, '.config/pi/skills/mine/scripts/own.cjs'), '');
      await symlink(join(kit, 'worker.ts'), join(home, '.config/pi/skills/mine/scripts/linked.cjs'));
      await symlink(join(kit, 'skills'), join(home, '.config/pi/skills/kit'));
    },
  });
  try {
    await world.proveFolders();
    execFileSync('git', ['init', '-q', world.folder]);
    await writeFile(join(world.folder, 'own.cjs'), 'console.log("own")');
    await mkdir(join(world.home, 'pi-light-kit/skills/x/scripts'), { recursive: true });
    await writeFile(join(world.home, 'pi-light-kit/skills/x/scripts/x.cjs'), '');
    // An agent's page shows only its last calls, so each session makes a few.
    const left = [...expected];
    await Promise.all(Array.from({ length: SESSIONS }, async () => {
      for (let some = left.splice(0, AT_ONCE); some.length > 0; some = left.splice(0, AT_ONCE)) {
        const results = await world.run(some.map(({ command }) => callAnswer('bash', { command })));
        assert.equal(results.length, some.length);
        some.forEach(({ command, outcome, says }, index) => {
          const { text } = results[index]!;
          if (says !== undefined && !says.test(text)) wrong.push(`${command}\n  in ${kit}: did not do its work: ${text.slice(0, 500)}`);
          else if (outcomeOf(text) !== outcome) wrong.push(`${command}\n  in ${kit}: ${outcomeOf(text)}, not ${outcome}: ${text.slice(0, 500)}`);
        });
      }
    }));
    console.log(`checked ${expected.length} commands with the kit in ${kit}`);
  } finally {
    await world.close();
  }
}
assert.deepEqual(wrong, [], wrong.join('\n'));
