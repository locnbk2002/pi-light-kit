// A real page of a `World`, signed in as one of its people.
import { SIGN_IN_STORAGE } from '@earendil-works/pi-roam/v1';
import { SignIns } from '@earendil-works/pi-roam/v1/server/sign-in';
import { Browser, type PagePerson, type Viewport } from '@earendil-works/pi-roam/v1/testing';
import type { World } from '../../guards/test/world.ts';

/** At `path`, signed in as `as`. It is added to `open`, for the test to close. */
export async function signedInPage(world: World, open: Browser[], path: string, viewport: Viewport, as: PagePerson, scheme: 'light' | 'dark'): Promise<Browser> {
  const browser = await Browser.start();
  open.push(browser);
  browser.allowWarnings('only the card matters here');
  await browser.size(viewport);
  await browser.colorScheme(scheme);
  const origin = `http://127.0.0.1:${world.server.port}`;
  await browser.open(`${origin}/_pi-roam/signed-in`);
  const { token } = await world.asServer(async (ctx) => (await ctx.get(SignIns, {}))
    .issue({ person: as.person, name: as.name, provider: 'test', subject: as.person, label: 'test', kind: 'browser' }, ctx));
  await browser.evaluate(`localStorage.setItem(${JSON.stringify(SIGN_IN_STORAGE)}, ${JSON.stringify(token)})`);
  await browser.open(origin + path);
  return browser;
}
