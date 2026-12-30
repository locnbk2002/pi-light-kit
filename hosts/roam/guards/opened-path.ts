// The file a tool will open. `read` and `edit` look for other spellings when nothing has the name they were given, the
// way macOS writes some names: the guards have to judge the file found, not the name typed.
//
// Pi Roam does not export this search, so it is repeated here, in the same order; a test compares it with the tools.

import type { Context } from '@earendil-works/pi-roam/v1';
import type { ExecutionEnv } from '@earendil-works/pi-roam/v1/worker';

/** What Pi Roam's file calls answer. */
type Answered<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Error };

function valueOf<T>(answer: Answered<T>): T {
  if (!answer.ok) throw answer.error;
  return answer.value;
}

/** The full path of `path`, exactly as written: what `write` makes or replaces. */
export const fullPath = async (env: ExecutionEnv, path: string, context: Context): Promise<string> =>
  valueOf(await env.absolutePath(path, context));

/**
 * The file `read` and `edit` open for `path`: the first of its spellings that exists, else the path as written.
 * `path` is the spelling to give the tool, so that it opens this file and looks no further.
 */
export async function openedPath(
  env: ExecutionEnv,
  path: string,
  context: Context,
): Promise<{ readonly path: string; readonly full: string }> {
  const [written, ...others] = spellings(path);
  const first = { path, full: await fullPath(env, written!, context) };
  if (others.length === 0 || valueOf(await env.exists(first.full, context))) return first;
  for (const spelling of others) {
    const full = await fullPath(env, spelling, context);
    if (valueOf(await env.exists(full, context))) return { path: spelling, full };
  }
  return first;
}

function spellings(path: string): readonly string[] {
  const addresses = path.startsWith('file://') ? addressForms(path) : undefined;
  return [...new Set(addresses === undefined ? forms(path) : [path, ...addresses])];
}

/** The other spellings of a file address, each name in it changed and written back on its own. */
function addressForms(address: string): readonly string[] | undefined {
  let url: URL;
  let names: string[][];
  try {
    url = new URL(address);
    names = url.pathname.split('/').map((name) => forms(decodeURIComponent(name)));
  } catch {
    return undefined;
  }
  const changed: string[] = [];
  for (let form = 1; form < names[0]!.length; form++) {
    if (names.every((name) => name[form] === name[0])) continue;
    const varied = new URL(url);
    varied.pathname = names.map((name) => encodeURIComponent(name[form]!).replace(/%3A/gi, ':')).join('/');
    changed.push(varied.href);
  }
  return changed;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const forms = (path: string): string[] => [...variants(path), ...variants(path.replace(UNICODE_SPACES, ' '))];

/** A narrow no-break space before AM and PM, accents as separate marks, a curly apostrophe. */
function variants(path: string): readonly string[] {
  const decomposed = path.normalize('NFD');
  return [
    path,
    path.replace(/ (AM|PM)\./gi, '\u202F$1.'),
    decomposed,
    path.replace(/'/g, '\u2019'),
    decomposed.replace(/'/g, '\u2019'),
  ];
}
