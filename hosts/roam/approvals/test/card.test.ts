// The card in a real page, on a desktop and on a phone: what it shows of a call, and that its buttons decide. Runs only
// when asked, with a Chromium: PI_ROAM_BROWSER_TESTS=1 CHROMIUM_BIN=<binary> PI_ROAM_SHOTS=<folder for pictures>.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { epochNow, type RequestId, type SessionId } from '@earendil-works/pi-roam/v1';
import { type Browser, BROWSER_SKIP, DESKTOP, type PagePerson, PHONE, SHOTS, type Viewport } from '@earendil-works/pi-roam/v1/testing';
import { callAnswer, eventually, script, scriptValue, World } from '../../guards/test/world.ts';
import { ALLOWED_MAX, EditorApproval } from '../contract.ts';
import { QuestionStore } from '../store.ts';
import { people } from './people.ts';
import { signedInPage } from './signed-in-page.ts';

let world: World;
let who: ReturnType<typeof people>;
const open: Browser[] = [];
before(async () => {
  if (BROWSER_SKIP) return;
  await mkdir(SHOTS, { recursive: true });
  world = await World.start({ questions: 'open' });
  who = people(world);
});
afterEach(async () => {
  for (const page of open.splice(0)) await page.close();
});
after(() => world?.close());

const CARD = '[data-kit-approval]';

/** A page signed in as `as`, at `path`. */
const page = (path: string, viewport: Viewport, as: PagePerson = world.owner, scheme: 'light' | 'dark' = 'light') => signedInPage(world, open, path, viewport, as, scheme);

const at = (session: SessionId) => `/at/w/${session}`;
/** Opens the Inbox as a person does: by its button beside the list of sessions, which a phone keeps in a drawer. */
async function openInbox(browser: Browser): Promise<void> {
  const inbox = `document.querySelector('button[aria-label^="Inbox"], a[aria-label^="Inbox"]')`;
  await browser.wait(`document.querySelector('${CARD}') !== null`);
  if (await browser.evaluate(`${inbox} === null || !${inbox}.checkVisibility()`)) await browser.click('header button');
  await browser.wait(`${inbox}?.checkVisibility() === true`);
  // The drawer still moves for a moment, and a press then can miss.
  await eventually('the Inbox opened', async () => {
    const opened = await browser.evaluate(`document.body.textContent.includes('Requests from your agents')`);
    if (!opened && await browser.evaluate(`${inbox}?.checkVisibility() === true`)) await browser.click('[aria-label^="Inbox"]');
    return opened === true;
  });
}
const shot = async (browser: Browser, name: string, of = CARD) => {
  await browser.settled(of);
  await browser.screenshot(join(SHOTS, `${name}.png`));
};
/** Whether nothing on the page is wider than its window. */
const fits = (browser: Browser) => browser.evaluate('document.documentElement.scrollWidth <= innerWidth');

const button = (label: string) => `Array.from(document.querySelectorAll('${CARD} button')).find((each) => each.textContent.trim() === ${JSON.stringify(label)})`;
async function press(browser: Browser, label: string): Promise<void> {
  await browser.wait(`${button(label)} !== undefined && !${button(label)}.disabled`);
  await browser.evaluate(`document.querySelector('[data-press]')?.removeAttribute('data-press'); ${button(label)}.setAttribute('data-press', '')`);
  await browser.click('[data-press]');
}

/** Whether the buttons that answer the last question stand beside each other. */
const oneRow = (browser: Browser) => browser.evaluate(`(() => {
  const all = Array.from(document.querySelectorAll('${CARD} button')).filter((each) => ['Refuse', 'Allow in this session', 'Allow once'].includes(each.textContent.trim())).slice(-3);
  return all.length === 3 && new Set(all.map((each) => each.getBoundingClientRect().top)).size === 1;
})()`);

async function asking(...answers: readonly string[]): Promise<SessionId> {
  const session = await world.session([...answers, 'Done.']);
  await world.send(session);
  await who.asked(session);
  return session;
}

for (const [name, viewport] of [['desktop', DESKTOP], ['phone', PHONE]] as const) {
  test(`${name}: shows the whole call and where it runs, and a press on "Allow once" runs it`, { skip: BROWSER_SKIP }, async () => {
    const command = `env STAGE=test touch ${name}.txt`;
    const session = await asking(callAnswer('bash', { command }));
    const browser = await page(at(session), viewport);
    await browser.wait(`document.querySelector('${CARD} pre') !== null`);
    // The machine's name comes a moment later.
    await browser.wait(`document.querySelector('${CARD}').textContent.includes('This device')`);
    const text = await browser.text(CARD);
    assert.ok(text.includes(command), text);
    assert.ok(text.includes(world.folder), text);
    assert.equal(await fits(browser), true);
    await shot(browser, `ordinary-${name}`);
    assert.ok(!world.made(`${name}.txt`));
    await press(browser, 'Allow once');
    await eventually('the command ran', () => world.made(`${name}.txt`));
    await browser.wait(`document.querySelector('${CARD} button') === null`);
    await shot(browser, `allowed-${name}`);
  });

  test(`${name}: text of the agent stays text, hidden characters show, and a long command says how long it is`, { skip: BROWSER_SKIP }, async () => {
    const lines = Array.from({ length: 60 }, (_, index) => `echo "step ${index}"`).join('\n');
    const command = `env A=1 sh -c '<img src=x onerror="document.title=1"> **bold** \u202Emoc.elpmaxe\u202C'\n${lines}\nenv A=1 rm -rf ./the-last-line`;
    const session = await asking(callAnswer('bash', { command, timeout: 30 }));
    const browser = await page(at(session), viewport, world.owner, 'dark');
    await browser.wait(`document.querySelector('${CARD} pre') !== null`);
    assert.equal(await browser.evaluate(`document.querySelector('${CARD} img, ${CARD} strong') === null`), true);
    const folded = await browser.text(CARD);
    assert.ok(folded.includes('<img src=x') && folded.includes('**bold**') && folded.includes('\\u{202e}'), folded);
    assert.ok(folded.includes('timeout = 30') && folded.includes('Characters that a page does not show are written as'), folded);
    assert.match(folded, /Long text: 62 lines, 998 characters/);
    assert.match(folded, /step 7"\n\[… 50 lines not shown …\]\n[\s\S]*the-last-line/);
    // Only what was opened can be allowed.
    assert.equal(await browser.evaluate(`${button('Allow once')}.disabled && !${button('Refuse')}.disabled`), true);
    assert.equal(await browser.evaluate(`${button('Allow in this session')} === undefined || ${button('Allow in this session')}.disabled`), true);
    assert.ok(folded.includes('Open the whole text before you allow it'));
    await shot(browser, `long-folded-${name}`);
    await press(browser, 'Show all');
    await browser.wait(`!${button('Allow once')}.disabled`);
    assert.ok((await browser.text(CARD)).includes('echo "step 40"'));
    assert.equal(await fits(browser), true);
    await shot(browser, `long-open-${name}`);
    await press(browser, 'Refuse');
    await world.finished(session);
    assert.match((await world.results(session))[0]!.text, /A person refused it/);
  });

  test(`${name}: "Allow in this session" says what it covers, and is taken back on the card and in the list`, { skip: BROWSER_SKIP }, async () => {
    const command = `env STAGE=test tee -a session-${name}.txt <<< ran`;
    const ran = async () => (await readFile(join(world.folder, `session-${name}.txt`), 'utf8').catch(() => '')).split('\n').length - 1;
    // Outside the folders where writing asks nobody. In the sandbox only /run can be written there.
    const above = process.env.TEST_SANDBOX === '1' ? '/run/media' : '/var/tmp';
    await mkdir(above, { recursive: true });
    const shelf = await mkdtemp(`${above}/roam-card-`);
    try {
      const calls = [callAnswer('bash', { command }), callAnswer('bash', { command }), callAnswer('write', { path: `${shelf}/one.txt`, content: 'x' })];
      const session = await world.session([...calls, 'Done.', calls[0]!, 'Done.']);
      await world.send(session);
      await who.asked(session);
      const browser = await page(at(session), viewport);
      await browser.wait(`document.querySelector('${CARD} [data-kit-cover]') !== null`);
      const text = await browser.text(CARD);
      for (const part of ['covers exactly this command, also from subagents.', 'It ends when somebody takes it back or archives anything in this Pi.']) assert.ok(text.includes(part), text);
      // What else there is to know shows after a press on "More".
      const more = `document.querySelector('${CARD} details')`;
      assert.equal(await browser.evaluate(`${more}.open`), false);
      await browser.click(`${CARD} details summary`);
      await browser.wait(`${more}.open && ${more}.textContent.includes('a new reason or risk asks again')`);
      assert.equal(await fits(browser), true);
      await shot(browser, `session-question-more-${name}`);
      await browser.click(`${CARD} details summary`);
      assert.ok(await oneRow(browser));
      // The one-time yes stays the main button.
      assert.deepEqual(await browser.evaluate(`Array.from(document.querySelectorAll('${CARD} button'), (each) => each.textContent.trim())`), ['Refuse', 'Allow in this session', 'Allow once']);
      assert.equal(await fits(browser), true);
      await shot(browser, `session-question-${name}`);
      await press(browser, 'Allow in this session');
      await browser.wait(`document.querySelector('${CARD} [data-kit-allowed]') !== null`);
      assert.match(await browser.text(`${CARD} [data-kit-allowed]`), /^Allowed in this session/);
      await shot(browser, `session-allowed-${name}`);

      await browser.wait(`document.body.textContent.includes('covers changing any file in ${shelf} and below')`);
      assert.equal(await ran(), 2);
      assert.ok(await oneRow(browser));
      await shot(browser, `session-question-folder-${name}`, `${CARD} [data-kit-cover]`);
      await press(browser, 'Allow in this session');
      await eventually('the file is there', async () => (await readFile(`${shelf}/one.txt`, 'utf8').catch(() => '')) === 'x');
      await world.finished(session);

      await browser.click('[data-coding-add]');
      const entry = `Array.from(document.querySelectorAll('[role="menuitem"], [role="dialog"] button')).find((each) => each.textContent.includes('Approvals'))`;
      await browser.wait(`${entry}?.checkVisibility() === true`);
      await browser.evaluate(`${entry}.setAttribute('data-open-list', '')`);
      await browser.click('[data-open-list]');
      await browser.wait(`document.querySelector('[data-kit-allowances="2"]')?.checkVisibility() === true`);
      // The switches stand above the list, and the owner can turn them.
      await browser.wait(`document.querySelector('[data-kit-automatic="off"]')?.checkVisibility() === true`);
      const first = `document.querySelector('[data-kit-automatic] [role="switch"], [data-kit-automatic] input')`;
      await browser.evaluate(`${first}.setAttribute('data-first-switch', '')`);
      await browser.click('[data-first-switch]');
      await browser.wait(`document.querySelector('[data-kit-automatic="on"]') !== null`);
      await browser.settled('[data-kit-automatic]');
      await browser.screenshot(join(SHOTS, `automatic-${name}.png`));
      await browser.click('[data-first-switch]');
      await browser.wait(`document.querySelector('[data-kit-automatic="off"]') !== null`);
      const list = await browser.text('[data-kit-allowances]');
      for (const part of [command, shelf, `Allowed by ${world.owner.name}`]) assert.ok(list.includes(part), list);
      assert.equal(await fits(browser), true);
      await browser.settled('[data-kit-allowances]');
      await browser.screenshot(join(SHOTS, `session-list-${name}.png`));
      await browser.click('[data-kit-allowances] button');
      await browser.wait(`document.querySelector('[data-kit-allowances="1"]') !== null`);
      assert.ok(!(await browser.text('[data-kit-allowances]')).includes(command));
      // It counts for the very next call.
      await world.send(session);
      const [again] = await who.asked(session);
      assert.equal(again!.input.text, command);
      await who.decline(again!.request);
      assert.equal(await ran(), 2);

      // An archive ends the other one, which no server tells: the list looks when the person comes back to the page.
      await who.archive(await world.session(['Done.']), true);
      await browser.evaluate(`dispatchEvent(new Event('focus'))`);
      await browser.wait(`document.querySelector('[data-kit-allowances="0"]') !== null`);
    } finally {
      await rm(shelf, { recursive: true, force: true });
    }
  });

  test(`${name}: the owner can allow a command nobody can read for sure, and a card without the button says why`, { skip: BROWSER_SKIP }, async () => {
    const session = await asking(callAnswer('bash', { command: `cd $(pwd) && touch unclear-${name}.txt` }), callAnswer('bash', { command: 'cd $(pwd) && git push nowhere main' }), callAnswer('bash', { command: '$NOTHING push' }));
    const browser = await page(at(session), viewport);
    await browser.wait(`document.querySelector('${CARD} [data-kit-cover]') !== null`);
    const text = await browser.text(CARD);
    for (const part of ['Only the owner may answer: nobody can tell beforehand what this command does.', 'covers exactly this command', 'It may do something else each time it runs']) assert.ok(text.includes(part), text);
    assert.ok(await oneRow(browser));
    assert.equal(await fits(browser), true);
    await shot(browser, `unclear-question-${name}`);
    await press(browser, 'Allow in this session');
    await eventually('the command ran', () => world.made(`unclear-${name}.txt`));
    for (const why of ['such a call is asked about every time', 'such as a push or a sign-in']) {
      await browser.wait(`document.querySelector('${CARD} [data-kit-once]')?.textContent.includes(${JSON.stringify(why)}) === true`);
      assert.equal(await browser.evaluate(`${button('Allow in this session')} === undefined`), true);
      assert.equal(await fits(browser), true);
      await shot(browser, `once-${why.includes('push') ? 'unclear' : 'push'}-${name}`, `${CARD} [data-kit-once]`);
      await press(browser, 'Refuse');
    }
    await world.finished(session);
  });

  test(`${name}: an owner's question in the Inbox names the risk, and an Editor sees only that there is one`, { skip: BROWSER_SKIP }, async () => {
    const session = await asking(callAnswer('bash', { command: 'git push origin main' }));
    const [asked] = await who.asked(session);
    const browser = await page(at(session), viewport);
    await openInbox(browser);
    await browser.wait(`document.body.textContent.includes('Waiting for me')`);
    await browser.screenshot(join(SHOTS, `inbox-${name}.png`));
    assert.ok((await browser.text('body')).includes('git push origin main'));
    const row = `Array.from(document.querySelectorAll('main a, main button, a, button')).find((each) => each.checkVisibility() && each.textContent.includes('git push origin main'))`;
    await browser.evaluate(`${row}.setAttribute('data-press', '')`);
    await browser.click('[data-press]');
    await browser.wait(`document.querySelector('${CARD} pre') !== null`);
    assert.match(await browser.text(CARD), /Only the owner may answer: pushes to a remote repository/);
    await shot(browser, `owner-inbox-${name}`);
    const editor = await who.person(`Mai ${name}`, 'editor');
    const other = await page(at(session), viewport, editor);
    // Pi Roam shows a request only to those it is addressed to.
    await other.wait(`document.body.textContent.includes('Agent sent a request')`);
    assert.equal(await other.evaluate(`document.querySelector('${CARD}') === null`), true);
    await other.screenshot(join(SHOTS, `owner-seen-by-editor-${name}.png`));
    await who.decline(asked!.request);
  });
}

test('phone: a session that holds as much as it can offers only "Allow once", and says why', { skip: BROWSER_SKIP }, async () => {
  const session = await world.session([callAnswer('bash', { command: 'env A=1 touch full.txt' }), 'Done.']);
  await world.asServer(async (ctx) => {
    const questions = await ctx.get(QuestionStore, {});
    for (let index = 0; index < ALLOWED_MAX; index++) {
      const request = `req-of-the-card-${index}` as RequestId;
      const about = { request, session, conversation: '1', call: 'c', task: '1', action: 'x', card: 'x', type: EditorApproval.name, title: `Run: ${index}` };
      await questions.add({ ...about, cover: { key: String(index), kinds: ['x'] } }, ctx);
      await questions.give({ request, person: world.owner.person, by: 'x', at: epochNow() }, ctx);
      await questions.ended({ request, session }, ctx);
    }
  });
  await world.send(session);
  await who.asked(session);
  const browser = await page(at(session), PHONE);
  await browser.wait(`document.querySelector('${CARD} [data-kit-full]') !== null`);
  assert.match(await browser.text(CARD), new RegExp(`${ALLOWED_MAX} things are allowed in this session already`));
  assert.equal(await browser.evaluate(`${button('Allow in this session')} === undefined`), true);
  await shot(browser, 'session-full-phone');
  await press(browser, 'Allow once');
  await eventually('the command ran', () => world.made('full.txt'));
});

test('an apply and an install name each plugin, and say when a source has no fixed version', { skip: BROWSER_SKIP }, async () => {
  const folder = join(world.server.dataDir, 'plugins/reading-list');
  await mkdir(folder, { recursive: true });
  const files = {
    'plugin.json': JSON.stringify({ name: 'acme.reading', version: '1.0.0', title: 'Reading list', description: 'What to read.' }),
    'plugin.ts': "import { plugin } from '@earendil-works/pi-roam/v1';\nexport const reading = plugin('acme.reading');\n",
    'server.ts': "import { defineFacet } from '@earendil-works/pi-roam/v1';\nexport default defineFacet(() => {});\n",
  };
  for (const [name, text] of Object.entries(files)) await writeFile(join(folder, name), text);
  for (const [name, viewport] of [['desktop', DESKTOP], ['phone', PHONE]] as const) {
    for (const [what, code, says] of [
      ['apply', 'return await tools.pi__control__plugins__apply({})', ['acme.reading', '/plugins/reading-list']],
      ['install', 'return await tools.pi__control__plugins__install({ source: "npm:@acme/polls" })', ['npm:@acme/polls', 'No fixed version']],
    ] as const) {
      const session = await asking(script(code));
      const [asked] = await who.asked(session);
      const browser = await page(at(session), viewport);
      await browser.wait(`document.querySelector('${CARD} ul') !== null`);
      const text = await browser.text(CARD);
      for (const each of says) assert.ok(text.includes(each), text);
      // Of code that is not here yet nobody can say that.
      assert.equal(text.includes('Your answer holds for all code of these plugins as it is now'), what === 'apply', text);
      assert.match(text, /Only the owner may answer: changes which code runs in Pi Roam/);
      assert.equal(await fits(browser), true);
      await shot(browser, `plugins-${what}-${name}`);
      await who.decline(asked!.request);
      await world.finished(session);
    }
  }
});

test('phone: the questions of one script stand below each other, in the chat and in the Inbox', { skip: BROWSER_SKIP }, async () => {
  const session = await asking(script(`return await Promise.all(Array.from({ length: 10 }, async (_, index) => {
    try { await tools.bash({ command: "env N=" + index + " touch ten-" + index + ".txt" }); return "ran"; } catch (error) { return "refused"; }
  }))`));
  // Pi Roam runs eight calls of a script at once; the last two ask when others are answered.
  await who.asked(session, 8);
  const browser = await page(at(session), PHONE);
  await browser.wait(`document.querySelectorAll('${CARD} pre').length >= 3`);
  assert.equal(await fits(browser), true);
  await browser.screenshot(join(SHOTS, 'many-questions-phone.png'));
  await openInbox(browser);
  await browser.wait(`document.body.textContent.includes('ten-7.txt')`);
  await browser.screenshot(join(SHOTS, 'many-questions-inbox-phone.png'));
  for (let left = 10; left > 0; left--) {
    const [asked] = await who.asked(session);
    await who.answer(asked!.request, /N=[02468] /.test(asked!.input.text));
  }
  await world.finished(session);
  assert.deepEqual(Array.from({ length: 10 }, (_, index) => world.made(`ten-${index}.txt`)), Array.from({ length: 10 }, (_, index) => index % 2 === 0));
});

test('phone: an edit shows the old and the new text, and where the file really is', { skip: BROWSER_SKIP }, async () => {
  const real = await world.newFolder('real');
  await writeFile(join(real, 'mine.envrc'), 'one\ntwo\n');
  await symlink(real, join(world.folder, 'linked'));
  const session = await asking(callAnswer('edit', { path: 'linked/mine.envrc', edits: [{ oldText: 'two', newText: 'three\nfour' }] }));
  const browser = await page(at(session), PHONE);
  await browser.wait(`document.querySelector('${CARD} pre') !== null`);
  const text = await browser.text(CARD);
  for (const part of ['Leads to', join(real, 'mine.envrc'), '- two\n+ three\n+ four']) assert.ok(text.includes(part), text);
  assert.equal(await fits(browser), true);
  await shot(browser, 'edit-phone');
  await press(browser, 'Allow once');
  await world.finished(session);
  assert.equal(await readFile(join(real, 'mine.envrc'), 'utf8'), 'one\nthree\nfour\n');
});

test('phone: a change of Pi Roam shows the tool and what was submitted, with its ids', { skip: BROWSER_SKIP }, async () => {
  const change = { plugins: ['pi.html-widgets', 'pi.canvas'], on: false };
  const session = await asking(script(`try { return await tools.pi__control__plugins__switch(${JSON.stringify(change)}); } catch (error) { return String(error); }`));
  const browser = await page(at(session), PHONE);
  await browser.wait(`document.querySelector('${CARD} pre') !== null`);
  const text = await browser.text(CARD);
  for (const part of ['pi__control__plugins__switch', ...change.plugins, '"on": false', 'Only the owner may answer: changes which code runs in Pi Roam']) assert.ok(text.includes(part), text);
  assert.equal(await fits(browser), true);
  await shot(browser, 'pi-change-phone');
  await press(browser, 'Refuse');
  await world.finished(session);
});

test("a widget's page cannot reach the card, its buttons or a person's sign-in", { skip: BROWSER_SKIP }, async () => {
  // Runs in the widget's frame on the owner's screen, while a question stands beside it.
  const code = `const tried = async (name, fn) => { try { return [name, 'reached', String(await fn())]; } catch (error) { return [name, 'stopped', error.name]; } };
    return [
      await tried('buttons', () => parent.document.querySelectorAll('button').length),
      await tried('top buttons', () => top.document.querySelectorAll('button').length),
      await tried('sign-in', () => localStorage.length),
      await tried('page sign-in', () => parent.localStorage.length),
      await tried('server', async () => (await fetch('${`http://127.0.0.1:${world?.server?.port ?? 0}`}/', { credentials: 'include' })).text()),
    ];`;
  const session = await world.session([script(`
    const { widget } = await tools.pi__html_widgets__widget__make({ name: 'Page', html: '<h1 id="w">widget</h1><script>document.title = "w"</script>' });
    const waiting = tools.bash({ command: 'env A=1 touch by-widget.txt' }).then(() => 'ran', () => 'did not run');
    await tools.pi__things__workspace__open({ thing: widget });
    let open = [];
    while (open.length === 0) open = (await tools.pi__html_widgets__widget__frames({ widget })).frames ?? [];
    const answer = await tools.pi__html_widgets__widget__run({ widget, frame: open[0].frame, code: ${JSON.stringify(code)} });
    return { answer, waiting: await waiting };`), 'Done.']);
  const browser = await page(at(session), DESKTOP);
  await world.send(session);
  const allow = async (tool: string) => {
    const find = async () => (await who.asked(session)).find(({ input }) => input.tool === tool);
    await eventually(`${tool} asks`, async () => (await find()) !== undefined);
    await who.answer((await find())!.request, true);
  };
  await allow('pi__html_widgets__widget__make');
  await eventually('the command asks', async () => (await who.asked(session)).some(({ input }) => input.tool === 'bash'));
  await allow('pi__things__workspace__open');
  await allow('pi__html_widgets__widget__run');
  await browser.screenshot(join(SHOTS, 'widget-beside-card.png'));
  const question = (await who.asked(session)).find(({ input }) => input.tool === 'bash')!;
  assert.ok(!world.made('by-widget.txt'));
  await who.decline(question.request);
  const { answer, waiting } = scriptValue((await world.finished(session))[0]!) as { answer: { ok: boolean; value: string[][] }; waiting: string };
  assert.equal(waiting, 'did not run');
  assert.equal(answer.ok, true, JSON.stringify(answer));
  assert.equal(answer.value.length, 5);
  for (const [name, outcome] of answer.value) assert.equal(outcome, 'stopped', `${name}: ${JSON.stringify(answer.value)}`);
});
