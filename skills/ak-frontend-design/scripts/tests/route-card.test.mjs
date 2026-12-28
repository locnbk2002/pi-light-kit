// Node 22+, local Chromium and playwright@1.62.1. No download on invocation.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { findBrowser } from '../render-check.mjs';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
const executablePath = findBrowser().path;
const skip = !chromium || !executablePath ? 'Needs playwright@1.62.1 and a local Chromium' : false;

test('a stop reached by touch, history, keyboard and reload has the same content', { skip }, async (t) => {
  const html = readFileSync(new URL('../../assets/route-card.html', import.meta.url));
  const server = createServer((_, res) => res.end(html));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const browser = await chromium.launch({ executablePath });
  t.after(() => browser.close());
  const page = await browser.newPage({ hasTouch: true, viewport: { width: 375, height: 812 } });
  const stops = page.getByRole('link');
  async function check(time, stop) {
    await page.getByRole('heading', { name: stop, exact: true }).waitFor();
    assert.equal(await page.locator('time').innerText(), time);
    assert.equal(await page.locator('[aria-current="step"]').innerText(), time);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  }
  for (const [query, time, stop, last] of [['', '08:35', 'Bridge', 'Quay'], ['?late', '17:36', 'Chợ Đêm', 'Bình An']]) {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.goto('http://127.0.0.1:' + server.address().port + '/' + query);
    assert.equal(await page.title(), 'River service');
    assert.equal(await page.locator('main#schedule').count(), 1);
    await page.keyboard.press('Tab');
    await page.keyboard.press('Tab');
    assert.ok(await stops.nth(1).evaluate(link => link.matches(':focus-visible') && getComputedStyle(link).outlineStyle !== 'none'));
    await page.keyboard.press('Enter');
    await check(time, stop);
    assert.equal(await page.locator('h1').evaluate(el => getComputedStyle(el).animationName), 'arrive');
    await stops.last().tap();
    await page.getByRole('heading', { name: last }).waitFor();
    await page.goBack();
    await check(time, stop);
    await page.setViewportSize({ width: 1440, height: 900 });
    await check(time, stop);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.reload();
    await check(time, stop);
    await stops.first().click();
    await stops.nth(1).click();
    await check(time, stop);
    assert.equal(await page.locator('h1').evaluate(el => getComputedStyle(el).animationName), 'none');
  }
});
