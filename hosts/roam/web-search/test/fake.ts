// The stand-in for Codex that the script's own tests use, as the tests here need it. No search ever leaves the machine.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp } from 'node:fs/promises';
import { join } from 'node:path';

type Call = { readonly kind: string; readonly args: readonly string[]; readonly input: string; readonly env: Readonly<Record<string, string>> };
/** What the stand-in does; see fake-codex.mjs. */
type Behaviour = Readonly<Record<string, unknown>>;
export type FakeCodex = {
  readonly program: string;
  readonly set: (behaviour: Behaviour) => void;
  readonly calls: () => readonly Call[];
  readonly searches: () => readonly Call[];
};

const script = (path: string) => import(new URL(`../../../../scripts/web-search/${path}`, import.meta.url).href);
const { makeFakeCodex, answer } = (await script('test/fake-codex.mjs')) as {
  readonly makeFakeCodex: (folder: string, behaviour: Behaviour) => FakeCodex;
  readonly answer: (reply: object) => readonly object[];
};
/** The script's codes for its failures. */
export const { EXIT_CODES } = (await script('search.mjs')) as { readonly EXIT_CODES: Readonly<Record<string, number>> };

export const SOURCE = 'https://example.com/france';
export const answers = (text: string): Behaviour => ({ events: answer({ found: true, answer: text, sources: [{ title: 'France', url: SOURCE }] }) });

/**
 * Puts all temporary files of this test process below a new folder outside `/tmp`, where agents write without a question
 * and no Codex may therefore lie. In the sandbox `/run` is empty, its own, and gone at the end.
 */
export async function leaveOpenFolders(): Promise<void> {
  assert.equal(process.env.TEST_SANDBOX, '1', 'these tests run only in scripts/test-sandbox.sh');
  process.env.TMPDIR = await mkdtemp('/run/web-search-');
}

/** Puts a stand-in into `folder`, which is made. */
export async function fakeCodex(folder: string, behaviour: Behaviour = answers('Paris.')): Promise<FakeCodex> {
  await mkdir(folder, { recursive: true });
  return makeFakeCodex(folder, behaviour);
}

/** Makes `home` one in which Codex was used, and answers with the place where a stand-in is found without a setting. */
export async function codexHome(home: string): Promise<string> {
  await mkdir(join(home, '.codex'), { recursive: true });
  return join(home, '.local/bin');
}

export const isRunning = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
