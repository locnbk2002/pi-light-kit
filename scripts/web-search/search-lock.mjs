// One search at a time per user, because two Codex runs that renew the same sign-in at once can invalidate it.
import fs from 'node:fs';
import path from 'node:path';

// The first releases of Node 24 print a warning when this module loads. Only that one is kept back.
function loadQuietly(name) {
  const { emitWarning } = process;
  process.emitWarning = (warning, ...rest) => { if (!String(warning).startsWith('SQLite is an experimental feature')) emitWarning.call(process, warning, ...rest); };
  try {
    return process.getBuiltinModule(name);
  } finally {
    process.emitWarning = emitWarning;
  }
}
const { DatabaseSync } = loadQuietly('node:sqlite');

const SQLITE_BUSY = 5;

/**
 * The lock is SQLite's lock on an empty file. The system itself frees it when the process ends, however it ends, so
 * there is never an old lock to judge or to clear away. The file stays.
 *
 * @param {string} home the user's home folder
 * @returns {(() => void)|null} the function that frees the lock, or null while another search runs
 */
export function takeSearchLock(home) {
  const folder = path.join(home, '.cache', 'pi-light-kit');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const database = new DatabaseSync(path.join(folder, 'web-search-lock.sqlite'));
  try {
    database.exec('PRAGMA journal_mode = OFF; BEGIN EXCLUSIVE'); // no second file, as nothing is ever written
  } catch (error) {
    database.close();
    if (error.errcode === SQLITE_BUSY) return null;
    throw error;
  }
  return () => { if (database.isOpen) database.close(); };
}
