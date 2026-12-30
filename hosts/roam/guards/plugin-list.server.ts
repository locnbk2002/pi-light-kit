// The server's side of the plugin list: read only, from what Pi Roam itself keeps, for the workers of its sessions.

import { dirname, join } from 'node:path';
import { allow, constant, type Context, deny, epochOf, type FacetHost, type FollowAttach, type PiRoamPrincipal, type PluginRow } from '@earendil-works/pi-roam/v1';
import { type ListedSource, ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { type PluginList, PluginLists } from './plugin-list.ts';

const STARTED = epochOf(performance.timeOrigin);
type Source = NonNullable<PluginList['asked']>;
type Artifact = NonNullable<ListedSource['wanted']>;

export function servePluginList(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(PluginLists, (_params, _principal, _admitted, self) => {
    const runtime = self.registry(ServerRuntime);
    return {
      started: async () => STARTED,
      read: async ({ source }, ctx) => {
        const { plugins, dataDir, config } = runtime.value;
        const [marks, lastApply, listing, owed, { problems }] = await Promise.all([
          now(plugins.marks, ctx), now(plugins.lastApply, ctx), now(plugins.sources.listed, ctx), now(plugins.owed, ctx), now(plugins.discovery, ctx),
        ]);
        const rows = plugins.rows().all;
        const shippedRoots = new Set(rows.filter(isShipped).map(({ root }) => root));
        const [shippedRoot] = shippedRoots;
        // Pi Roam keeps a link to each source in this folder, also to a folder somewhere else.
        const links = join(dataDir, 'plugin-sources');
        if (shippedRoot === undefined || listing.kind !== 'ready') throw new Error('Pi Roam is still finding its plugins');
        const waits = new Set<string>([...marks.dirty, ...marks.install]);
        return {
          plugins: rows.map((row) => ({
            name: row.manifest?.name ?? row.plugin,
            folder: isShipped(row) || row.dir === row.root ? row.dir : join(row.root, repositoryOf(row.plugin)),
            dir: row.dir,
            shipped: isShipped(row),
            on: mayRun(row),
            offByDefault: row.switch?.kind === 'free' && !row.switch.on && row.switch.from === 'default',
            changed: waits.has(row.plugin),
          })),
          base: [...marks.base],
          own: dirname(shippedRoot),
          since: Math.max(STARTED, lastApply?.appliedAt ?? 0),
          sources: listing.sources.map((listed) => ({
            source: listed.source, label: listed.label, folder: folderOf(listed.source), revision: listed.wanted === null ? null : revisionOf(listed.wanted),
            waits: listed.admitted && listed.case !== 'current' && listed.case !== 'dropped', inFile: listed.layer === 'file',
          })),
          roots: [...new Set([links, ...policyFolders(config.piConfig, plugins.sources), ...[...rows, ...problems].map(({ root }) => root).filter((root) => !shippedRoots.has(root))])],
          owed: [
            ...Object.entries(owed.plugins).map(([name, to]) => ({ name, folder: null, on: to === 'on' })),
            ...owed.repositories.map(({ repository, source }) => ({
              name: listing.sources.find((one) => one.source === source)?.label ?? source, folder: join(links, repository), on: true,
            })),
          ],
          asked: source === undefined ? null : readSource(plugins.sources.request(source, undefined)),
        };
      },
    };
  }, {
    admit: ({ session }, principal) =>
      constant(principal.kind === 'worker' && principal.session === session ? allow({}) : deny("the session's own worker only")),
  });
}

/** Whether Pi Roam came with it. A folder the device policy names is as required, and still somebody else's code. */
const isShipped = ({ origin }: PluginRow): boolean => origin === 'earendil';

/** The folders the device policy names as sources: one of them may hold no plugin now, and so be in no other list. */
function policyFolders({ layers: { admin } }: ServerRuntime['config']['piConfig'], sources: ServerRuntime['plugins']['sources']): readonly string[] {
  const files = admin.kind === 'read' ? admin.sources : admin.kind === 'unreadable' ? admin.held?.sources ?? [] : [];
  return files.flatMap(({ source, value }) => (value.plugins?.sources ?? []).flatMap((text) => {
    const read = sources.request(text, source.kind === 'file' ? dirname(source.path) : undefined);
    return read.kind === 'request' ? folderOf(read.source) ?? [] : [];
  }));
}

/** The folder of a plugin's repository in its root: the first part of its path there, two for `@scope/name`. */
const repositoryOf = (plugin: string): string => plugin.split('/').slice(0, plugin.startsWith('@') ? 2 : 1).join('/');

/** Whether `row` runs, or would once it is whole or nothing stands before it: only a switch that is off says no. */
const mayRun = ({ switch: current }: PluginRow): boolean => current === null || current.kind === 'required' || current.on;

const folderOf = (source: string): string | null => (source.startsWith('dir:') ? source.slice('dir:'.length) : null);

const revisionOf = (artifact: Artifact): string | null =>
  artifact.kind === 'npm' ? `version ${artifact.version}` : artifact.kind === 'git' ? `commit ${artifact.commit}` : null;

/** What a request read from text stands for: an exact version or a whole commit in it is a fixed revision. */
function readSource(read: { readonly kind: 'request'; readonly source: string; readonly label: string; readonly request: string } | { readonly kind: 'refused' }): Source | null {
  if (read.kind === 'refused') return null;
  const { source, label, request } = read;
  const version = /^npm:@?[^@]+@(\d+\.\d+\.\d+(?:[-+][\w.+-]+)?)$/.exec(request)?.[1];
  const commit = source.startsWith('git:') ? /@([\da-f]{40})$/.exec(request)?.[1] : undefined;
  return { source, label, folder: folderOf(source), revision: version !== undefined ? `version ${version}` : commit !== undefined ? `commit ${commit}` : null };
}

/** The value `attach` follows now, read once. */
async function now<T>(attach: FollowAttach<T>, context: Context): Promise<T> {
  const attached = await attach({ advance: () => {}, end: () => {} }, context);
  if (attached === undefined) throw new Error('Pi Roam gave no answer');
  attached.detach();
  return attached.value;
}
