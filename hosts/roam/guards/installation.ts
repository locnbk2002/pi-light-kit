// Where Node and the kit are on the machine a session works on, always as full paths: a shell there may have no `node`.
//
// - On the machine Pi Roam runs on, they are found without any setting: the Node that runs Pi Roam, and this plugin's
//   own folder, which is the kit.
// - Any other machine needs the file `pi-light-kit.json` in the folder of its device policy, which only root may write:
//   { "node": "/usr/bin/node", "kit": "/opt/pi-light-kit" }
//   The same file, where it exists, also decides on the machine Pi Roam runs on.
//
// Anything missing or unreadable is an error, and the gate then blocks the call.

import { pluginFile } from '@earendil-works/chord/plugins';
import type { Context } from '@earendil-works/pi-roam/v1';
import { type ExecutionEnv, NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';

/** Full paths on one machine. */
export type Installation = {
  readonly node: string;
  /** The kit's folder, the one with `plugin.json`. */
  readonly kit: string;
  /** The home folder of the user whose files the tools reach. */
  readonly home: string;
};

/** The setting file, on Linux and on macOS. */
export const SETTING_FILES = ['/etc/pi/pi-light-kit.json', '/Library/Application Support/Pi/pi-light-kit.json'] as const;

/** The guards' folder in the kit. */
export const guardFolder = (kit: string) => `${kit}/extensions/kit-runtime`;

/** Node and the kit on the machine this worker runs on. */
export function ownInstallation(): Pick<Installation, 'node' | 'kit'> {
  return { node: process.execPath, kit: pluginFile('.') };
}

/** The file system of the machine this worker runs on: every environment there has this id, no other machine's does. */
const THIS_MACHINE = new NodeExecutionEnv({ cwd: '/' }).id;

export async function findInstallation(
  env: ExecutionEnv,
  own: Pick<Installation, 'node' | 'kit'>,
  context: Context,
): Promise<Installation> {
  const home = await env.absolutePath('~', context);
  if (!home.ok) throw new Error(`the home folder is unknown (${home.error.message})`);
  for (const file of SETTING_FILES) {
    const text = await env.readTextFile(file, context);
    if (text.ok) return { ...parseSetting(file, text.value), home: home.value };
    if (text.error.code !== 'not_found' && text.error.code !== 'not_directory') {
      throw new Error(`${file} cannot be read (${text.error.message})`);
    }
  }
  if (env.id !== THIS_MACHINE) {
    throw new Error(`this machine does not say where Node and pi-light-kit are: it needs ${SETTING_FILES.join(' or, on macOS, ')}`);
  }
  return { ...own, home: home.value };
}

export function parseSetting(file: string, text: string): Pick<Installation, 'node' | 'kit'> {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`${file} is not valid JSON`);
  }
  const { node, kit } = (value ?? {}) as { readonly node?: unknown; readonly kit?: unknown };
  if (!isFullPath(node) || !isFullPath(kit)) throw new Error(`${file} must name "node" and "kit" as full paths`);
  return { node, kit: kit.replace(/\/+$/, '') };
}

const isFullPath = (value: unknown): value is string => typeof value === 'string' && /^\/[^\0\r\n]+$/.test(value);
