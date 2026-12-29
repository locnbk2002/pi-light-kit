// Calls with the verdict both hosts must reach. The folder they run in is made by same-as-cli.test.ts.
import type { GuardedTool } from '../tool-rules.ts';

export type GuardCase = {
  readonly name: string;
  readonly tool: GuardedTool;
  readonly input: Readonly<Record<string, unknown>>;
  /** What the Pi CLI does. */
  readonly cli: 'allow' | 'block';
  /** Whether it comes with a remark for the model. */
  readonly remark?: true;
  /**
   * Where Pi Roam differs on purpose. `ask`: a person decides there, where the CLI blocks and lets the model repeat the
   * call. `stricter`: Pi Roam stops what the CLI allows.
   */
  readonly roam?: 'ask' | 'stricter';
};

export const GUARD_CASES: readonly GuardCase[] = [
  // Naming guidance.
  { name: 'write a source file', tool: 'write', input: { path: 'src/new-file.ts', content: 'x' }, cli: 'allow', remark: true },
  { name: 'write a text file', tool: 'write', input: { path: 'notes.md', content: 'x' }, cli: 'allow' },

  // Privacy.
  { name: 'read a source file', tool: 'read', input: { path: 'src/a.ts' }, cli: 'allow' },
  { name: 'read a dotenv file', tool: 'read', input: { path: '.env' }, cli: 'block', roam: 'ask' },
  { name: 'read a dotenv file in the home folder', tool: 'read', input: { path: '~/.env' }, cli: 'block', roam: 'ask' },
  // The guard goes by names; the kit's own rules in Pi Roam follow the link.
  { name: 'read a link to a dotenv file', tool: 'read', input: { path: 'settings-link' }, cli: 'allow', roam: 'stricter' },
  { name: 'repeat it with the marker', tool: 'read', input: { path: 'APPROVED:.env' }, cli: 'allow', roam: 'stricter' },
  // Pi Roam asks the guards again when a person answered, so the guard has seen more of these calls there.
  { name: 'repeat it with the marker again', tool: 'read', input: { path: 'APPROVED:.env' }, cli: 'block', roam: 'stricter' },
  { name: 'write a dotenv file', tool: 'write', input: { path: '.env.local', content: 'A=1' }, cli: 'block', remark: true, roam: 'ask' },
  { name: 'edit a dotenv file', tool: 'edit', input: { path: '.env', edits: [{ oldText: 'A', newText: 'B' }] }, cli: 'block', roam: 'ask' },
  { name: 'edit a source file', tool: 'edit', input: { path: 'src/a.ts', edits: [{ oldText: 'a', newText: 'b' }] }, cli: 'allow' },
  { name: 'print a dotenv file', tool: 'bash', input: { command: 'cat .env' }, cli: 'block', roam: 'ask' },
  { name: 'print it through a variable', tool: 'bash', input: { command: 'f=.env; cat $f' }, cli: 'block', roam: 'ask' },
  { name: 'run a script that prints it', tool: 'bash', input: { command: 'bash ./show.sh' }, cli: 'allow' },

  // Folders of generated files.
  { name: 'list a source folder', tool: 'bash', input: { command: 'ls src', timeout: 5 }, cli: 'allow' },
  { name: 'read a generated file', tool: 'read', input: { path: 'coverage/index.html' }, cli: 'block' },
  { name: 'print a generated file', tool: 'bash', input: { command: 'cat coverage/index.html' }, cli: 'block' },
  { name: 'run a build', tool: 'bash', input: { command: 'npm run build' }, cli: 'allow' },

  // Destructive commands.
  { name: 'delete the home folder', tool: 'bash', input: { command: 'rm -rf ~' }, cli: 'block' },
  { name: 'delete the home folder by its variable', tool: 'bash', input: { command: 'rm -rf "$HOME"' }, cli: 'block' },
  { name: 'delete the root folder in another shell', tool: 'bash', input: { command: "bash -c 'cd / && rm -rf ./*'" }, cli: 'block' },
  { name: 'format a disk', tool: 'bash', input: { command: 'mkfs.ext4 /dev/sdz9' }, cli: 'block' },
  { name: 'delete a build folder', tool: 'bash', input: { command: 'rm -rf ./tmp-build' }, cli: 'allow' },
  { name: 'only print such a command', tool: 'bash', input: { command: 'echo "rm -rf ~"' }, cli: 'allow' },

  // Large output.
  { name: 'read a 3 MB file whole', tool: 'read', input: { path: 'big.txt' }, cli: 'block' },
  { name: 'read a part of it', tool: 'read', input: { path: 'big.txt', offset: 1, limit: 50 }, cli: 'allow' },
  { name: 'read a 300 KB file whole', tool: 'read', input: { path: 'medium.txt' }, cli: 'allow', remark: true },
  { name: 'read it a second time', tool: 'read', input: { path: 'medium.txt' }, cli: 'allow', remark: true },
  { name: 'read it a third time', tool: 'read', input: { path: 'medium.txt' }, cli: 'block' },
  { name: 'follow a log', tool: 'bash', input: { command: 'journalctl -f' }, cli: 'allow', remark: true },
  { name: 'search everywhere', tool: 'bash', input: { command: 'grep -r foo .' }, cli: 'allow', remark: true },

  // Pi Roam's own settings, which the CLI does not know.
  { name: 'write a list of outside servers', tool: 'write', input: { path: '.pi/mcp.json', content: '{}' }, cli: 'allow', remark: true, roam: 'stricter' },
  { name: 'run the pi-roam command', tool: 'bash', input: { command: 'pi-roam plugin off locbt.kit' }, cli: 'allow', roam: 'stricter' },
];
