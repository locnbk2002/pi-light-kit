// Whether a person's words plainly ask for exactly this call. Pure.
//
// Strict and small on purpose. The whole message has to be the request: with a condition, a second task, a "don't" or
// anything else around it, a person is asked. The same goes for a command with one option more than the words name.

/** The call, as the gate checked it. */
export type CheckedCall = {
  readonly tool: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The file of a `read`, in full, and where that leads with links followed. */
  readonly path?: string | undefined;
  readonly target?: string | undefined;
};

/** A branch, tag or remote. No sign in it means anything to Git or a shell, and it never ends in a full stop. */
const NAME = '[A-Za-z0-9_](?:[A-Za-z0-9_./-]*[A-Za-z0-9_/-])?';
const PUSH = new RegExp(`^push (?:to )?(?:the )?(?:branch )?(${NAME})(?: branch)?(?: to (?:the remote )?(${NAME}))?$`, 'i');
const PUSHES = new RegExp(`^git push (${NAME}) (${NAME})$`);
/** The remote of a push that names none: the name Git itself gives to the one a repository comes from. */
const USUAL_REMOTE = 'origin';

/** Without a way to merge in the words, a plain merge is meant: `--merge` or no option. */
const MERGE = /^(?:(squash|rebase)(?: and |-))?merge (?:the )?(pr|mr|pull request|merge request) ?[#!]?(\d+)$/i;
const MERGES_PR = /^gh pr merge (\d+)(?: --(merge|squash|rebase))?$/;
const MERGES_MR = /^glab mr merge (\d+)(?: --(squash|rebase))?(?: (?:-y|--yes))?$/;

const READ = /^(?:read|show|show me|open) (\S+)$/i;

/** Whether `words` as a whole ask for exactly this call. */
export function asksFor(words: string, { tool, arguments: args, path, target }: CheckedCall): boolean {
  const said = plain(words);
  if (said === undefined) return false;
  if (tool === 'read') {
    const file = READ.exec(said)?.[1];
    return file !== undefined && target !== undefined && target === path && Object.keys(args).length === 1 && (file === args.path || file === path);
  }
  if (tool !== 'bash' || typeof args.command !== 'string') return false;
  const command = args.command.trim();
  // The command itself, typed out: then it is that one, letter by letter.
  if (command !== '' && [words.trim(), said, said.replace(/^run /i, '')].some((text) => unquoted(text) === command)) return true;
  const [, remote, branch] = PUSHES.exec(command) ?? [];
  if (branch !== undefined) {
    const [, named, to = USUAL_REMOTE] = PUSH.exec(said) ?? [];
    return named === branch && to === remote;
  }
  const [, how, kind = '', number] = MERGE.exec(said) ?? [];
  if (number === undefined) return false;
  const [, merged, by] = (/^(?:pr|pull request)$/i.test(kind) ? MERGES_PR : MERGES_MR).exec(command) ?? [];
  // How to merge counts too: a squash nobody named is not what was asked for.
  return merged === number && (by === 'merge' ? undefined : by) === how?.toLowerCase();
}

/** Whether `words` ask for some push, merge or file in the ways above. */
export function asksInWords(words: string): boolean {
  const said = plain(words);
  return said !== undefined && [PUSH, MERGE, READ].some((form) => form.test(said));
}

/** The command `words` are, if they are one: typed out, perhaps after "run". */
export const typedCommand = (words: string): string | undefined => {
  const said = plain(words);
  return said === undefined ? undefined : unquoted(said.replace(/^run /i, ''));
};

const LONGEST = 500;

/** One line without the politeness around it; `undefined` for a question, more lines or a long text. */
function plain(words: string): string | undefined {
  const line = words.trim();
  if (line === '' || line.length > LONGEST || /[\r\n?]/.test(line)) return undefined;
  return line.replace(/^please,? /i, '').replace(/[.!]+$/, '').replace(/,? (?:please|now)$/i, '').trim();
}

const unquoted = (text: string) => /^`([^`]+)`$/.exec(text)?.[1]?.trim() ?? text;
