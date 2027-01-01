// Which calls a person's own words can allow, and whether words could be such a request at all.
import { checkCommand } from '../guards/rules/check-command.ts';
import { RISKS } from '../guards/rules/risks.ts';
import { asksInWords, typedCommand } from './plain-request.ts';

/** What words can allow. Changes to Pi Roam, access, whole machines and unknown programs ask every time. */
export const NAMEABLE: ReadonlySet<string> = new Set([RISKS.push, RISKS.merge, RISKS.release, RISKS.publish, RISKS.deploy, RISKS.credentials]);

/** Whether `words` could name a call that only they allow: rather yes than no, because nothing is allowed by this. */
export function mayNameCall(words: string | undefined, home: string): boolean {
  if (words === undefined) return false;
  if (asksInWords(words)) return true;
  const command = typedCommand(words);
  if (command === undefined) return false;
  const { findings, touches } = checkCommand(command, '/', home);
  // To these rules a sentence is a program they do not know, whose words may be files: nothing in it is sure.
  return (findings.length > 0 || touches.some(({ sure }) => sure)) && findings.every(({ risk }) => risk !== undefined && NAMEABLE.has(RISKS[risk]));
}
