// One search at a time per user, because two Codex runs that renew the same sign-in at once can invalidate it.
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

// Longer than any search may take. Ends the wait for a process that only got the number of a crashed one.
const TOO_OLD_MS = 15 * 60 * 1000;

function isAbandoned(text, file) {
  const pid = Number(text.split(' ')[0]);
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if (error.code === 'ESRCH') return true;
  }
  return Date.now() - fs.statSync(file).mtimeMs > TOO_OLD_MS;
}

/**
 * @param {string} home the user's home folder
 * @returns {(() => void)|null} the function that frees the lock, or null while another search runs
 */
export function takeSearchLock(home) {
  const folder = path.join(home, '.cache', 'pi-light-kit');
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  const lock = path.join(folder, 'web-search.lock');
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`;
  const own = path.join(folder, `web-search.${mine.replace(' ', '.')}`);
  fs.writeFileSync(own, mine, { mode: 0o600 });
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        fs.linkSync(own, lock); // appears complete, or not at all when there is one already
        return () => { if (fs.readFileSync(lock, 'utf8') === mine) fs.unlinkSync(lock); };
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      try {
        const held = fs.readFileSync(lock, 'utf8');
        if (!isAbandoned(held, lock)) return null;
        // Move it away before removing it: when another search was faster, this is its lock, and it goes back.
        const moved = `${own}.old`;
        fs.renameSync(lock, moved);
        const same = fs.readFileSync(moved, 'utf8') === held;
        if (!same) fs.linkSync(moved, lock);
        fs.unlinkSync(moved);
        if (!same) return null;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error; // freed in the meantime
      }
    }
    return null;
  } finally {
    fs.unlinkSync(own);
  }
}
