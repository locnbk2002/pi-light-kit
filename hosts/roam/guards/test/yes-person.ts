// A stand-in for the person who answers, in the kit's copy under test: allows everything unless told to say no, writes
// the questions down, and lets a test change a file while a question waits.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Question } from '../approvals.ts';
import type { World } from './world.ts';

export class YesPerson {
  #asked = '';

  /** Puts the stand-in into the kit's copy, before its server starts. */
  readonly prepare = async (world: World): Promise<void> => {
    this.#asked = join(await world.newFolder('asked'), 'questions');
    const worker = join(world.kit, 'worker.ts');
    const [asked, meanwhile, no] = ['', '.meanwhile', '.no'].map((end) => JSON.stringify(this.#asked + end));
    const allows = `approvals: { unasked: async () => undefined, ended: async () => {}, decide: async ({ call, ...question }) => {
      appendFileSync(${asked}, JSON.stringify({ ...question, call: { name: call.name } }) + '\\n');
      if (existsSync(${meanwhile})) for (const [file, text] of JSON.parse(readFileSync(${meanwhile}, 'utf8'))) writeFileSync(file, text);
      rmSync(${meanwhile}, { force: true });
      return existsSync(${no}) ? { kind: 'block', reason: 'The person said no.' } : { kind: 'run' };
    } },`;
    const text = await readFile(worker, 'utf8');
    const changed = `import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';\n${text.replace(/approvals: withAutomaticYes\([\s\S]*?askPeople\(session, leftovers, \(\) => bell\.ring\(\)\)\)\),/, () => allows)}`;
    assert.ok(changed.includes(allows));
    await writeFile(worker, changed);
  };

  /** The questions the person got since `forget`. */
  questions(): readonly Question[] {
    return existsSync(this.#asked) ? readFileSync(this.#asked, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [];
  }

  /** The tools the questions were about. */
  askedFor(): readonly string[] {
    return this.questions().map(({ call }) => call.name);
  }

  /** While the next question waits, these files get these texts. */
  meanwhile(...files: readonly (readonly [file: string, text: string])[]): void {
    writeFileSync(`${this.#asked}.meanwhile`, JSON.stringify(files));
  }

  /** Says no to everything until `forget`. */
  refuse(): void {
    writeFileSync(`${this.#asked}.no`, '');
  }

  forget(): void {
    writeFileSync(this.#asked, '');
    for (const end of ['meanwhile', 'no']) rmSync(`${this.#asked}.${end}`, { force: true });
  }
}
