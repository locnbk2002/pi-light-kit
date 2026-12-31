// Two facts about archived sessions that Pi Roam tells no plugin, read from its own tables as version 1.12 has them. The
// tables are no documented part of Pi Roam: each is compared with what is expected before it is read, and tests hold it.
//
// The last archive: Pi Roam closes the open questions of a session it archives, but keeps a yes that was given already,
// and a restored session goes on where it stopped. Nothing says of a restored session that it was archived. But Pi Roam
// writes the time of every archive down, in the archive's own commit, never takes it back, and each is later than the one
// before. So a yes older than the last archive may be one from before its session was archived, and a younger one never
// is, whether the session slept or the server restarted meanwhile. An archive of something else counts as well: then the
// agent asks once more.
import type { Context } from '@earendil-works/pi-roam/v1';
import type { ServerRuntime } from '@earendil-works/pi-roam/v1/server';
import { SessionWorkspace } from '@earendil-works/pi-roam/v1/sessions';

type Store = Pick<ServerRuntime['store'], 'table' | 'read'>;

const CLOCK = { name: 'pi.things.store:pi.things.archive-clock', columns: { archivedAt: 'int' } };
const WORKSPACES = { name: 'pi.things.store:pi.things.workspaces', columns: { kind: 'str', archivedAt: 'int' } };

/** When something in this Pi was archived last, in milliseconds, `0` for never; `undefined` when that cannot be told. */
export const lastArchive = (store: Store, context: Context): Promise<number | undefined> =>
  numberFrom(store, CLOCK, `SELECT coalesce(max("archivedAt"), 0) AS "number" FROM "${CLOCK.name}"`, [], context);

/** How many sessions are archived now; `undefined` when that cannot be told. */
export const archivedSessions = (store: Store, context: Context): Promise<number | undefined> =>
  numberFrom(store, WORKSPACES, `SELECT count(*) AS "number" FROM "${WORKSPACES.name}" WHERE "kind" = ? AND "archivedAt" <> 0`, [SessionWorkspace.name], context);

type Table = { readonly name: string; readonly columns: Readonly<Record<string, string>> };

async function numberFrom(store: Store, { name, columns }: Table, sql: string, values: string[], context: Context): Promise<number | undefined> {
  const table = store.table(name);
  // Looked at before anything is read: Pi Roam stops its whole store at a query that fails.
  if (table?.version !== 1 || table.state !== 'ready') return undefined;
  if (Object.entries(columns).some(([column, type]) => table.columns[column]?.type !== type)) return undefined;
  const [row] = await store.read((database) => database.all<{ number: unknown }>(sql, ...values), context);
  return Number.isSafeInteger(row?.number) ? (row!.number as number) : undefined;
}
