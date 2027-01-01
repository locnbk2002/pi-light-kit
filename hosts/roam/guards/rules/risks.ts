// What makes a call high-risk: only the owner of this Pi may allow it then. Everything else that asks is an ordinary
// question for people who may change things in the session.
//
// These are the classes the gate can recognise, by the name of a tool or program and by the place of a file. A program
// that pushes or deploys under another name (`make release`, a script) is not recognised: text rules prevent accidents.

import { ASKS } from '../tool-rules.ts';
import { UNCLEAR } from './unclear.ts';

/** The classes, each in the words a person reads after "Only the owner may answer:". */
export const RISKS = {
  push: 'pushes to a remote repository',
  merge: 'merges on the server of a repository',
  release: 'makes or changes a release',
  publish: 'publishes a package or image',
  deploy: 'changes something deployed',
  plugins: 'changes which code runs in Pi Roam',
  settings: "changes Pi Roam's settings, its data or the guards",
  sessions: 'changes sessions, projects or the work of their agents',
  access: 'changes who can reach what',
  credentials: 'reads or changes something secret',
  root: "runs with an administrator's rights",
  machine: 'installs programs for the whole machine',
  unknown: 'runs something that nobody has reviewed',
  /** The only one that may be allowed for a whole session. */
  unclear: UNCLEAR,
} as const;
export type Risk = keyof typeof RISKS;

/** Why a dotenv file asks; the gate leaves it out where the privacy guard asked already. */
export const DOTENV = 'it names a dotenv file, which may hold secrets';
/** How the other questions about secret files end. */
export const KEY_FOLDER = 'a folder of keys';
export const MAY_MATCH_SECRETS = 'which may match files with secrets';
/** Whether a reason of the rules says that a call names a file with secrets. Those are denied in the Pi CLI. */
export const namesSecretFile = (reason: string): boolean => reason === DOTENV || reason.endsWith(`, ${KEY_FOLDER}`) || reason.endsWith(`, ${MAY_MATCH_SECRETS}`);

/**
 * Tools whose questions are ordinary: they change content in this place, or cost a little money. Every other tool that
 * asks is the owner's: whatever changes Pi Roam itself (plugins, settings, sessions, access, connected servers), what
 * may show a secret, and also a tool no list knows, because nobody has looked at what it can do.
 */
const ORDINARY = new Set([
  'pi__canvas__board__change', 'pi__canvas__board__erase',
  'pi__html_widgets__widget__make', 'pi__html_widgets__widget__write', 'pi__html_widgets__widget__edit',
  'pi__html_widgets__widget__run', 'pi__html_widgets__widget__change_state',
  'pi__markdown_documents__document__write',
  'pi__model_tools__tools__classify', 'pi__model_tools__tools__generate_images',
  'pi__ports__forwards__close',
  'pi__things__workspace__request',
]);

const OWNERS: readonly (readonly [RegExp, Risk])[] = [
  [/^pi__control__plugins__/, 'plugins'],
  [/^pi__mcp__server__(?:config|ask_sign_in)$|^pi__providers__model_provider__config$/, 'credentials'],
  [/^pi__mcp__(?:server|files)__/, 'plugins'],
  [/^pi__sessions__session__|^pi__coding__project__|^pi__agent_to_agent__messages__(?:send|stop)$|^pi__things__workspace__(?:archive|restore|remove|move)$/, 'sessions'],
  [/^pi__things__workspace__|^pi__agent_to_agent__messages__inbox$|^pi__ports__forwards__open$|^pi__public_address__/, 'access'],
  [/^pi__/, 'settings'],
];

/** What makes a tool other than the four guarded ones high-risk, as the texts of the classes. */
export function toolRisks(name: string): readonly string[] {
  if (ORDINARY.has(name)) return [];
  // Named by its class only when it is one of Pi Roam's own, reviewed tools.
  const known = Object.hasOwn(ASKS, name) ? OWNERS.find(([pattern]) => pattern.test(name))?.[1] : undefined;
  return [RISKS[known ?? 'unknown']];
}
