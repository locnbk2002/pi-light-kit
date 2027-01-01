// Uploads of the optional plugin `rolandkakonyi.browser`, for which a stand-in is here: a file that may hold secrets never
// reaches a web page, also while approvals are automatic.
import assert from 'node:assert/strict';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { people } from '../../approvals/test/people.ts';
import { BROWSER_UPLOAD } from '../tool-rules.ts';
import { script, World } from './world.ts';

const PLUGIN = fileURLToPath(new URL('./browser', import.meta.url));
const uploads = (path: unknown) => script(`return await tools.${BROWSER_UPLOAD}(${JSON.stringify({ selector: '#file', path })})`);

let world: World;
let who: ReturnType<typeof people>;
before(async () => {
  world = await World.start({ questions: 'open', plugins: [PLUGIN] });
  who = people(world);
  const at = (...path: string[]) => join(world.folder, ...path);
  await mkdir(at('config'));
  await mkdir(at('dist'));
  await Promise.all([at('photo.png'), at('dist', 'app.zip'), at('.env'), at('config', '.env.production'), at('server.pem'), at('.env.example')].map((file) => writeFile(file, 'x')));
  await symlink('.env', at('notes.txt'));
  await symlink('config', at('linked'));
});
after(() => world?.close());

test('a file that may hold secrets is refused without a question, also by another name, and the others are uploaded', async () => {
  const refused = ['.env', './config/../.env', join(world.folder, '.env'), 'config/.env.production', 'linked/.env.production', 'notes.txt', 'server.pem'];
  const allowed = ['photo.png', 'dist/app.zip', '.env.example'];
  const session = await world.session([...[...refused, ...allowed].map(uploads), 'Done.']);
  await who.automatic(session, true);
  await world.send(session);
  const results = await world.finished(session);
  for (const [i, path] of refused.entries()) {
    assert.match(results[i]!.text, /the file may hold secrets, and a web page can send it anywhere\. No approval opens this/, path);
    assert.doesNotMatch(results[i]!.text, /Uploaded|Nobody was asked/, path);
  }
  for (const [i, path] of allowed.entries()) assert.ok(results[refused.length + i]!.text.includes(`Uploaded ${path}`), results[refused.length + i]!.text);
});

test('any other upload asks the owner while approvals are not automatic, and a secret one does not', async () => {
  const session = await world.session([uploads('.env'), uploads('photo.png'), 'Done.']);
  await world.send(session);
  const [asked] = await who.asked(session);
  assert.match(asked!.input.text, /photo\.png/);
  assert.match(asked!.input.reasons.join(), /puts a file into a web page/);
  await who.answer(asked!.request, true);
  const [secret, photo] = await world.finished(session);
  assert.match(secret!.text, /may hold secrets/);
  assert.match(photo!.text, /Uploaded photo\.png/);
});
