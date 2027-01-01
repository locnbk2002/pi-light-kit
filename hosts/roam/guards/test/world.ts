// What the tests of the rules and the gate share: where the kit is, and throwaway folders.
import { mkdtemp, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export { BACKGROUND_CONTEXT as context } from '@earendil-works/pi-roam/v1';

/** The kit under test: the checkout's root. */
export const KIT = fileURLToPath(new URL('../../../../', import.meta.url)).replace(/\/$/, '');

/** A new folder below the test's temporary folder, by its real path. */
export async function newFolder(name: string): Promise<string> {
  return realpath(await mkdtemp(join(tmpdir(), `roam-guards-${name}-`)));
}
