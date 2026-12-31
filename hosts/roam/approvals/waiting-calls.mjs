#!/usr/bin/env node
// Lists every call that waits for a person, in all sessions of a Pi Roam, and withdraws them, before the kit is updated
// or removed there. The steps around it are in the kit's README.md, "Before an update, a rollback or a removal".
//
//   node waiting-calls.mjs refuse <data folder>     from now on every call of every agent is refused
//   node waiting-calls.mjs list <data folder>       what waits now; changes nothing
//   node waiting-calls.mjs withdraw <data folder>   withdraws it all, then lists again
//   node waiting-calls.mjs resume <data folder>     calls are checked as usual again
//
// `pi-roam status` names the data folder. Run it as the user Pi Roam runs as, while Pi Roam runs with the kit on.
// It can allow no call. Exit code of `list` and `withdraw`: 0 only when every call was refused all the time it looked and
// it found nothing left; 1 when something is left, or calls were not refused all the time; 2 when it could not look.
//
// What it cannot see, it says (`NOT_SEEN`): it is one step of several, and not a proof that nothing is left.
//
// Plain JavaScript with no imports from the kit, so that it runs with any Node, also from another checkout.

import { connect } from 'node:net';
import { resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';

/** The server's side: waiting-command.ts. */
const COMMAND = 'locbt-kit-waiting-calls';
const ASK_MS = 120_000;
/** How long agents that were told "refused" get to end their turn. */
const SETTLE_MS = 30_000;
const LISTED = 200;

const USAGE = 'usage: waiting-calls.mjs refuse | list | withdraw | resume <data folder of the Pi, as `pi-roam status` names it>';

const NOT_SEEN = [
  'NOT CHECKED, because Pi Roam offers no way to:',
  '  - a call that was being checked while its session was archived, before it asked anybody',
  '  - agents whose session has not reported yet that they are at work; reports can come late',
  '  - programs that calls started earlier and that still run',
  'So follow the order in the README: with calls still refused, restart Pi Roam and run `list` again before you change the kit.',
];

/** Something that leaves unknown whether calls wait. */
class Unchecked extends Error {}

/**
 * One command to the server in `folder`, through the socket Pi Roam's own command line uses. Pi Roam documents the
 * command registry but not what is written to the socket, so any other answer than the expected one is an error.
 */
export function askServer(folder, args, ms = ASK_MS) {
  // A path below a long folder may be too long for a socket, so the folder is entered and the name alone is used.
  process.chdir(folder);
  return new Promise((done, fail) => {
    const socket = connect({ path: 'server.sock' });
    const end = (settle, value) => {
      socket.destroy();
      settle(value);
    };
    let text = '';
    socket.setTimeout(ms, () => end(fail, new Unchecked(`Pi Roam did not answer within ${ms / 1000} s`)));
    socket.once('error', (error) => end(fail, new Unchecked(`Pi Roam in ${folder} cannot be reached (${error.message}). It has to run, as this user`)));
    socket.once('close', () => fail(new Unchecked('Pi Roam closed the connection without an answer')));
    socket.setEncoding('utf8');
    socket.once('connect', () => socket.write(`${JSON.stringify({ kind: 'command', name: COMMAND, args })}\n`));
    socket.on('data', (part) => {
      text += part;
      const line = text.indexOf('\n');
      if (line < 0) return;
      let answer;
      try {
        answer = JSON.parse(text.slice(0, line));
      } catch {
        return end(fail, new Unchecked('Pi Roam answered something that is not JSON'));
      }
      if (answer?.kind === 'answer') return end(done, answer.value);
      const why = {
        unknown: 'its server does not have this kit, or it is switched off: calls that wait would not be checked when they wake',
        starting: 'it is still starting; try again in a moment',
        failed: String(answer?.error),
      }[answer?.kind];
      end(fail, new Unchecked(`Pi Roam did not run the command: ${why ?? JSON.stringify(answer).slice(0, 200)}`));
    });
  });
}

/**
 * Since when every call is refused, and its number: that goes up each time somebody runs `refuse` after a `resume`, so
 * the same number twice says that calls were refused all the time between. `null`: they are not refused.
 */
function refusingOf(state) {
  const refusing = state?.refusing;
  if (refusing !== null && !(Number.isInteger(refusing?.since) && Number.isInteger(refusing.number))) throw new Unchecked('the kit did not say whether calls are refused');
  return refusing;
}
const isSame = (one, other) => one?.number === other?.number;

/**
 * Everything that waits, all pages of it, the sessions still at work, and how many are archived. `ask` sends one command. `refusing` is `null`
 * too when calls were allowed at some time meanwhile: what was read before that says nothing any more.
 */
export async function look(ask) {
  const refusing = refusingOf(await ask({ do: 'state' }));
  const calls = [];
  let pages = 0;
  for (let after; ;) {
    const page = await ask({ do: 'page', ...(after === undefined ? {} : { after }) });
    if (!Array.isArray(page?.rows)) throw new Unchecked('a page of the waiting calls was not understood');
    pages++;
    calls.push(...page.rows);
    if (page.next === null) break;
    if (typeof page.next !== 'string' || page.next === after) throw new Unchecked('the list of waiting calls has no end');
    after = page.next;
  }
  const working = await ask({ do: 'working' });
  if (!Array.isArray(working?.sessions) || !Array.isArray(working.unknown)) throw new Unchecked('the list of sessions at work was not understood');
  const archived = (await ask({ do: 'archived' }))?.sessions;
  if (archived !== null && !Number.isInteger(archived)) throw new Unchecked('the number of archived sessions was not understood');
  const same = isSame(refusingOf(await ask({ do: 'state' })), refusing);
  return { refusing: same ? refusing : null, changed: !same, calls, pages, working: working.sessions, unknown: working.unknown, archived };
}

const isDone = ({ refusing, calls, working, unknown }) => refusing !== null && calls.length === 0 && working.length === 0 && unknown.length === 0;

/** Control characters written out: a title comes from an agent and must not steer the terminal. */
const plain = (text) => String(text).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (sign) => `\\u{${sign.codePointAt(0).toString(16)}}`);

function report({ refusing, changed, calls, pages, working, unknown, archived }, say) {
  if (changed) say('Calls were refused only a part of the time: somebody ran `resume` or `refuse` meanwhile. Start again with `refuse`.');
  else say(refusing === null
    ? 'Calls are NOT refused: agents can still start new ones and ask for more approvals. Run `refuse` first.'
    : `Every call is refused since ${new Date(refusing.since).toISOString()}.`);
  say(`${calls.length} waiting call${calls.length === 1 ? '' : 's'} (${pages} page${pages === 1 ? '' : 's'} read)${calls.length > 0 ? ':' : '.'}`);
  for (const { session, state, conversation, title, open, askedAt } of calls.slice(0, LISTED)) {
    const what = [state === 'archived' ? 'ARCHIVED session' : 'session', session, 'conversation', conversation].join(' ');
    say(`  ${new Date(askedAt).toISOString()}  ${plain(what)}: ${plain(title)} [${open ? 'question open' : 'question closed, call not ended'}]`);
  }
  if (calls.length > LISTED) say(`  … and ${calls.length - LISTED} more`);
  if (working.length > 0) say(`${working.length} session${working.length === 1 ? ' still has' : 's still have'} agents at work; stop them and their subagents:`);
  for (const session of working.slice(0, LISTED)) say(`  session ${plain(session)}`);
  if (unknown.length > 0) say(`${unknown.length} session${unknown.length === 1 ? ' has' : 's have'} never said how they stand; \`withdraw\` starts and asks them.`);
  if (archived !== 0) {
    say(archived === null
      ? 'ARCHIVED SESSIONS WERE NOT LOOKED INTO, and how many there are cannot be told.'
      : `${archived} archived session${archived === 1 ? ' was' : 's were'} NOT LOOKED INTO.`);
    say('  An update of the kit is safe: its calls are checked when it is restored. Before you remove the kit, or go back to a version');
    say('  without these checks, restore, stop and empty every archived session that had work, or never restore it without the kit.');
  }
}

async function set(on, ask, say) {
  const refusing = refusingOf(await ask({ do: 'refuse', on }));
  if ((refusing !== null) !== on) throw new Unchecked('the kit did not switch it');
  say(on ? 'Every call of every agent is refused from now on. Next: `withdraw`.' : 'Calls are checked as usual again.');
  return 0;
}
export const refuse = (ask, say) => set(true, ask, say);
export const resume = (ask, say) => set(false, ask, say);

export async function list(ask, say) {
  const found = await look(ask);
  report(found, say);
  return isDone(found) ? 0 : 1;
}

export async function withdraw(ask, say, settleMs = SETTLE_MS) {
  let found = await look(ask);
  const { refusing } = found;
  if (refusing === null) {
    report(found, say);
    say('Nothing was withdrawn: new questions would only follow.');
    return 1;
  }
  let unchecked = false;
  const sessions = [...new Set([...found.calls.map(({ session }) => session), ...found.unknown])];
  for (const [index, session] of sessions.entries()) {
    const { waiting, why, stopped } = (await ask({ do: 'withdraw', session, refusal: refusing.number })) ?? {};
    const count = `${index + 1}/${sessions.length} session ${plain(session)}`;
    // Questions asked since then are for people. What is said below then is that calls were allowed.
    if (stopped === true) break;
    if (waiting === 0) say(`${count}: nothing waits`);
    else if (Number.isInteger(waiting)) say(`${count}: ${waiting} still wait`);
    else {
      unchecked = true;
      say(`${count}: CANNOT BE CHECKED, because ${plain(why ?? 'its answer was not understood')}`);
    }
  }
  // Lifted and set again in between is as good as lifted.
  const lookAgain = async () => {
    const now = await look(ask);
    return isSame(now.refusing, refusing) ? now : { ...now, refusing: null, changed: true };
  };
  const end = Date.now() + settleMs;
  found = await lookAgain();
  while (!isDone(found) && !found.changed && !unchecked && Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    found = await lookAgain();
  }
  report(found, say);
  if (unchecked) return 2;
  return isDone(found) ? 0 : 1;
}

async function main([what, folder, ...more]) {
  const run = { refuse, list, withdraw, resume }[what];
  if (run === undefined || folder === undefined || more.length > 0) {
    console.error(USAGE);
    return 2;
  }
  const at = resolve(folder);
  const say = (line) => console.log(line);
  try {
    const code = await run((args) => askServer(at, args), say);
    if (run === list || run === withdraw) {
      if (code !== 0) say('NOT DONE: do not update, switch off or remove the kit yet.');
      else for (const line of ['CHECKED: every call is refused, no call the kit knows of waits, and no session reports an agent at work.', ...NOT_SEEN]) say(line);
    }
    return code;
  } catch (error) {
    console.error(`CANNOT BE CHECKED: ${error instanceof Error ? error.message : error}.\nDo not update, switch off or remove the kit yet.`);
    return 2;
  }
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = await main(process.argv.slice(2));
