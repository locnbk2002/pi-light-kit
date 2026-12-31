// Where Node and the kit are, always as full paths: the Node that runs Pi Roam, and this plugin's own folder, which is
// the kit. Agents therefore work only on the machine Pi Roam runs on: on any other one nothing could check their calls.

import { readFileSync } from 'node:fs';
import { pluginFile } from '@earendil-works/chord/plugins';
import { type ExecutionEnv, NodeExecutionEnv } from '@earendil-works/pi-roam/v1/worker';

export type Installation = {
  readonly node: string;
  /** The kit's folder, the one with `plugin.json`. */
  readonly kit: string;
  /** The kit's version. */
  readonly version: string;
  /** The plugins the kit does not work without. */
  readonly requires: readonly string[];
  /** The home folder of the user whose files the tools reach. */
  readonly home: string;
};

/** The guards' folder in the kit. */
export const guardFolder = (kit: string) => `${kit}/extensions/kit-runtime`;

/** Node and the kit on the machine this worker runs on, as the kit loads now. */
export function ownInstallation(): Omit<Installation, 'home'> {
  const { version, requires } = JSON.parse(readFileSync(pluginFile('plugin.json'), 'utf8')) as { version: string; requires: string[] };
  return { node: process.execPath, kit: pluginFile('.'), version, requires };
}

/** The file system of the machine this worker runs on: every environment there has this id, no other machine's does. */
const THIS_MACHINE = new NodeExecutionEnv({ cwd: '/' }).id;

export const onThisMachine = (env: Pick<ExecutionEnv, 'id'>): boolean => env.id === THIS_MACHINE;
