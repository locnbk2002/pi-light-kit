// Questions of subagents beside the main conversation, in a real page on a desktop and on a phone. Runs only when asked,
// with a Chromium, like card.test.ts.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import type { SessionId } from '@earendil-works/pi-roam/v1';
import { type Browser, BROWSER_SKIP, DESKTOP, type PagePerson, PHONE, SHOTS, type Viewport } from '@earendil-works/pi-roam/v1/testing';
import { callAnswer, eventually, script, World } from '../../guards/test/world.ts';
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

const CHIP = '[data-kit-waiting]';
const LIST = '[data-kit-waiting-list]';
const page = (session: SessionId, viewport: Viewport, as: PagePerson = world.owner) => signedInPage(world, open, `/at/w/${session}`, viewport, as, 'light');
const makes = (file: string) => callAnswer('bash', { command: `env A=1 touch ${file}` });
const fits = (browser: Browser) => browser.evaluate('document.documentElement.scrollWidth <= innerWidth');

/** A session whose subagents make these calls, one after the other. */
async function spawned(agents: Readonly<Record<string, readonly string[]>>): Promise<SessionId> {
  const all = await Promise.all(Object.entries(agents).map(async ([name, calls]) => ({ name, task: 'Go.', model: await world.model([...calls, 'Report.']) })));
  const session = await world.session([script(`return await Promise.all(${JSON.stringify(all)}.map((one) => tools.pi__subagents__tools__spawn(one)))`), 'Waiting.']);
  await world.send(session);
  await who.asked(session, all.length);
  return session;
}
async function press(browser: Browser, label: string): Promise<void> {
  const button = `Array.from(document.querySelectorAll('${LIST} button')).find((each) => each.textContent.trim() === ${JSON.stringify(label)})`;
  await browser.wait(`${button} !== undefined && !${button}.disabled`);
  await browser.evaluate(`document.querySelector('[data-press]')?.removeAttribute('data-press'); ${button}.setAttribute('data-press', '')`);
  await browser.click('[data-press]');
}
const listed = (text: string) => `document.querySelector('${LIST}')?.textContent.includes(${JSON.stringify(text)}) === true`;

for (const [name, viewport] of [['desktop', DESKTOP], ['phone', PHONE]] as const) {
  test(`${name}: the main conversation says which subagent waits, and each answer there lets it go on`, { skip: BROWSER_SKIP }, async () => {
    const files = ['once', 'session', 'refused', 'last'].map((file) => `${name}-${file}.txt`);
    const session = await spawned({ reviewer: files.map(makes) });
    const browser = await page(session, viewport);
    await browser.wait(`document.querySelector('${CHIP}')?.checkVisibility() === true`);
    await browser.wait(`document.querySelector('${CHIP}').textContent === 'reviewer waits for your approval'`);
    assert.equal(await fits(browser), true);
    await browser.settled(CHIP);
    await browser.screenshot(join(SHOTS, `subagent-waits-${name}.png`));

    await browser.click(CHIP);
    await browser.wait(listed(files[0]!));
    await browser.wait(listed('From the subagent reviewer'));
    assert.equal(await fits(browser), true);
    await browser.settled(LIST);
    await browser.screenshot(join(SHOTS, `subagent-question-${name}.png`));
    for (const [index, label] of ['Allow once', 'Allow in this session', 'Refuse', 'Allow once'].entries()) {
      // The list closes when nothing waits, and the next question brings the button back.
      await eventually('the question is there', async () => {
        if (await browser.evaluate(listed(files[index]!))) return true;
        if (await browser.evaluate(`document.querySelector('${LIST}') === null && document.querySelector('${CHIP}')?.checkVisibility() === true`)) await browser.click(CHIP).catch(() => {});
        return false;
      });
      await press(browser, label);
      await eventually('it was answered', async () => !(await browser.evaluate(listed(files[index]!))));
    }
    await eventually('the last one ran', () => world.made(files[3]!));
    assert.deepEqual(files.map((file) => world.made(file)), [true, true, false, true]);
    await browser.wait(`document.querySelector('${CHIP}') === null && document.querySelector('${LIST}') === null`);
  });
}

test('several subagents are counted, an answer elsewhere settles it here too, and who may not answer sees none', { skip: BROWSER_SKIP }, async () => {
  // Before the questions: Pi Roam settles who may answer one when it is asked.
  const mai = await who.person('Mai', 'editor');
  const session = await spawned({ one: [makes('many-one.txt')], two: [callAnswer('bash', { command: 'git push origin main' })] });
  const browser = await page(session, PHONE);
  await browser.wait(`document.querySelector('${CHIP}')?.textContent === '2 subagents wait for 2 approvals'`);
  const editor = await page(session, DESKTOP, mai);
  // The push is for the owner alone.
  await editor.wait(`document.querySelector('${CHIP}')?.textContent === 'one waits for your approval'`);
  await browser.click(CHIP);
  await browser.wait(listed('git push origin main'));
  await browser.wait(listed('many-one.txt'));
  assert.equal(await fits(browser), true);
  await browser.settled(LIST);
  await browser.screenshot(join(SHOTS, 'subagent-questions-phone.png'));
  const [first] = (await who.asked(session, 2)).filter(({ input }) => input.text.includes('many-one'));
  await who.answer(first!.request, true);
  await editor.wait(`document.querySelector('${CHIP}') === null`);
  await browser.wait(`document.querySelector('${CHIP}')?.textContent === 'two waits for your approval'`);
  await who.archive(session, true);
  await browser.wait(`document.querySelector('${CHIP}') === null`);
});

test('a question of the main agent itself is not said twice', { skip: BROWSER_SKIP }, async () => {
  const session = await world.session([makes('main-only.txt'), 'Done.']);
  await world.send(session);
  const [asked] = await who.asked(session);
  const browser = await page(session, DESKTOP);
  await browser.wait(`document.querySelector('[data-kit-approval]') !== null`);
  await new Promise((resolve) => setTimeout(resolve, 2_000));
  assert.equal(await browser.evaluate(`document.querySelector('${CHIP}') === null`), true);
  await who.decline(asked!.request);
});
