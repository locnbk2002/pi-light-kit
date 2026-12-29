// The kit's own rules for the four guarded tools: which commands and files ask a person or never run. The guard
// scripts are asked before; the strictest answer of both counts.
//
// Files are looked up on the machine of the call with links followed, so a link with a harmless name leads to no other
// answer. Rules prevent accidents; they are no sandbox: a program that builds a path or a command by itself gets past.

import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';
import type { Installation } from '../installation.ts';
import { realPlace } from '../roam-settings.ts';
import type { GuardedTool } from '../tool-rules.ts';
import { checkCommand, type Finding, glob, type Touch } from './check-command.ts';
import { DEVICES, OPEN_FOLDERS, SECRET_FILES, SECRET_FOLDERS } from './command-rules.ts';
import { DOTENV, RISKS } from './risks.ts';

/** `reasons` complete "because …"; `risks` are the texts of what makes it high-risk. */
export type Ruled = { readonly verdict: 'allow' | 'ask' | 'deny'; readonly reasons: readonly string[]; readonly risks: readonly string[] };

type Call = {
  readonly tool: GuardedTool;
  readonly arguments: Readonly<Record<string, unknown>>;
  /** The file of a `read`, `write` or `edit`, in full. */
  readonly path: string | undefined;
  readonly env: ExecutionEnv;
  readonly at: Installation;
};

/** More words than this are too many to look up; a person decides then. */
const MAX_TOUCHES = 1_000;
const MAX_NAMED = 3;

export async function checkRules({ tool, arguments: args, path, env, at }: Call, context: Context): Promise<Ruled> {
  const { findings, touches } = tool === 'bash'
    ? checkCommand(String(args.command), env.cwd, at.home)
    : { findings: [], touches: [{ path: path!, writes: tool !== 'read', sure: true, contents: true }] };
  if (touches.length > MAX_TOUCHES) return ruled([...findings, { verdict: 'ask', reason: 'names too many files to check' }]);
  return ruled([...findings, ...(await fileFindings(touches, env, at, context))]);
}

function ruled(findings: readonly Finding[]): Ruled {
  const denied = findings.filter(({ verdict }) => verdict === 'deny');
  const counted = denied.length > 0 ? denied : findings;
  return {
    verdict: denied.length > 0 ? 'deny' : findings.length > 0 ? 'ask' : 'allow',
    reasons: [...new Set(counted.map(({ reason }) => `it ${reason}`))],
    risks: [...new Set(counted.flatMap(({ risk }) => (risk === undefined ? [] : [RISKS[risk]])))],
  };
}

async function fileFindings(touches: readonly Touch[], env: ExecutionEnv, at: Installation, context: Context): Promise<readonly Finding[]> {
  const findings: Finding[] = [];
  const outside = new Set<string>();
  const cwd = env.cwd.replace(/(.)\/+$/, '$1');
  const own = [cwd, (await realPlace(env, cwd, context)) ?? cwd, ...OPEN_FOLDERS];
  const mayWrite = (path: string) => DEVICES.has(path) || path.startsWith('/dev/fd/') || own.some((folder) => isWithin(path, folder));

  const seen = new Map<string, Touch>();
  for (const touch of touches) {
    const known = seen.get(touch.path);
    const either = (name: 'writes' | 'sure' | 'contents') => touch[name] || known?.[name] === true;
    seen.set(touch.path, { path: touch.path, writes: either('writes'), sure: either('sure'), contents: either('contents') });
  }
  await Promise.all([...seen.values()].map(async ({ path, writes, sure, contents }) => {
    // A pattern is judged by the folder it stands in, and by what it could match.
    const pattern = /[*?[]/.test(path);
    const place = pattern ? path.slice(0, path.slice(0, path.search(/[*?[]/)).lastIndexOf('/')) || '/' : path;
    let real: string | undefined;
    if (sure) real = (await realPlace(env, place, context)) ?? undefined;
    else {
      const found = await env.canonicalPath(place, context);
      if (!found.ok) return;
      real = found.value;
    }
    // A link that leads nowhere yet may lead anywhere.
    if (writes && (!mayWrite(place) || real === undefined || !mayWrite(real))) outside.add(path);
    const names = pattern ? [path, `${real ?? place}${path.slice(place.length)}`] : [path, real ?? path];
    findings.push(...names.flatMap((name) => secretFinding(name, at.home, pattern, contents)));
  }));
  if (outside.size > 0) {
    const named = [...outside].slice(0, MAX_NAMED).join(', ');
    const more = outside.size > MAX_NAMED ? ` and ${outside.size - MAX_NAMED} more` : '';
    findings.push({ verdict: 'ask', reason: `can write to ${named}${more}, outside the folder it works in` });
  }
  return findings;
}

const fold = (path: string) => path.normalize('NFC').toLowerCase();
const isWithin = (path: string, folder: string) => {
  const root = folder.replace(/\/+$/, '');
  return path === root || path.startsWith(`${root}/`) || (root === '' && path.startsWith('/'));
};

/** What makes a file secret. Letter case never matters: on macOS other cases name the same file. */
function secretFinding(name: string, home: string, pattern: boolean, contents: boolean): readonly Finding[] {
  const path = fold(name);
  const at = (rule: string) => fold(rule.replace(/^~(?=\/)/, home));
  for (const folder of SECRET_FOLDERS) if (contents && path === at(folder)) return [{ verdict: 'ask', reason: `names ${name}, a folder of keys`, risk: 'credentials' }];
  for (const { path: secret, except, deny } of SECRET_FILES) {
    if (!glob(at(secret)).test(path) || (except !== undefined && glob(at(except)).test(path))) continue;
    return deny
      ? [{ verdict: 'deny', reason: `names ${name}, which holds sign-ins or keys`, risk: 'credentials' }]
      : [{ verdict: 'ask', reason: DOTENV.replace(/^it /, ''), risk: 'credentials' }];
  }
  if (pattern && contents) {
    // Which files the shell puts in its place is known only then: could it be a secret one?
    const made = globOfShell(path);
    const folder = path.slice(0, path.lastIndexOf('/') + 1);
    // `*` leaves out names that start with a dot.
    const dotted = path[folder.length] === '.';
    const samples = SECRET_FILES.flatMap(({ path: secret }) => {
      const full = at(secret);
      return full.startsWith('*') ? (dotted ? [`${folder}.env`, `${folder}.env.local`, `${folder}.envrc`] : []) : [full.replace(/\*/g, 'x'), full.replace(/id_\*/, 'id_ed25519')];
    });
    return samples.some((sample) => made.test(sample)) ? [{ verdict: 'ask', reason: `names ${name}, which may match files with secrets`, risk: 'credentials' }] : [];
  }
  return [];
}

/** A pattern of the shell for one path; `*` never crosses a folder. A bracket that is never closed stands for itself. */
function globOfShell(pattern: string): RegExp {
  const parts = pattern.split(/(\*+|\?|\[[^\]/]+\])/).map((part) => {
    if (part.startsWith('*')) return '[^/]*';
    if (part === '?' || /^\[.+\]$/.test(part)) return '[^/]';
    return part.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${parts.join('')}$`, 's');
}
