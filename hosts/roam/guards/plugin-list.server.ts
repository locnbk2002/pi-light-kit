// The server's side of the plugin list: read only, from what Pi Roam itself keeps, for the workers of its sessions.

import { dirname } from 'node:path';
import { allow, constant, type Context, deny, epochOf, type FacetHost, type FollowAttach, type PiRoamPrincipal, type PluginRow } from '@earendil-works/pi-roam/v1';
import { type ListedSource, ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { type PluginList, PluginLists } from './plugin-list.ts';

const STARTED = epochOf(performance.timeOrigin);
type Source = PluginList['sources'][number];
type Artifact = NonNullable<ListedSource['wanted']>;

export function servePluginList(host: FacetHost<PiRoamPrincipal>): void {
  host.serve(PluginLists, (_params, _principal, _admitted, self) => {
    const runtime = self.registry(ServerRuntime);
    return {
      read: async ({ source }, ctx) => {
        const { plugins } = runtime.value;
        const [marks, lastApply, listing] = await Promise.all([now(plugins.marks, ctx), now(plugins.lastApply, ctx), now(plugins.sources.listed, ctx)]);
        const rows = plugins.rows().all;
        const shippedRoot = rows.find(({ rootRequired }) => rootRequired)?.root;
        if (shippedRoot === undefined || listing.kind !== 'ready') throw new Error('Pi Roam is still finding its plugins');
        const waits = new Set<string>([...marks.dirty, ...marks.install]);
        return {
          plugins: rows.map((row) => ({
            name: row.manifest?.name ?? row.plugin,
            folder: row.rootRequired ? row.dir : `${row.root}/${row.plugin.split('/')[0]}`,
            shipped: row.rootRequired,
            on: mayRun(row),
            changed: waits.has(row.plugin),
          })),
          base: [...marks.base],
          own: dirname(shippedRoot),
          since: Math.max(STARTED, lastApply?.appliedAt ?? 0),
          sources: listing.sources.map(({ source, label, wanted }) => ({ source, label, folder: folderOf(source), revision: wanted === null ? null : revisionOf(wanted) })),
          asked: source === undefined ? null : readSource(plugins.sources.request(source, undefined)),
        };
      },
    };
  }, {
    admit: ({ session }, principal) =>
      constant(principal.kind === 'worker' && principal.session === session ? allow({}) : deny("the session's own worker only")),
  });
}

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
