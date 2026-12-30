// The texts people read on the card.
import { kitPlugin } from '../../../plugin.ts';

export const messages = kitPlugin.messages({
  en: {
    title: 'Allow this?',
    ownerTitle: 'Owner: allow this?',
    allow: 'Allow once',
    refuse: 'Refuse',
    folder: 'Folder',
    machine: 'Machine',
    file: 'File',
    target: 'Leads to',
    // The names of options come from the agent: on their own they could pass for one of these.
    option: 'Option',
    tool: 'Tool',
    // By its kind, such as `pi.markdown-documents.document`.
    thing: 'Names',
    plugins: 'Plugin code that would run',
    wholePlugins: 'Your answer holds for all code of these plugins as it is now. The changed files named here are only those that could be told.',
    unfixed: 'No fixed version: nobody can look at this code before it runs.',
    ownerOnly: (risks: string) => `Only the owner may answer: ${risks}.`,
    onceOnly: 'Allows exactly this call, once.',
    long: (lines: number, characters: number) => `Long text: ${lines.toLocaleString('en')} lines, ${characters.toLocaleString('en')} characters.`,
    escaped: 'Characters that a page does not show are written as \\u{…}. Where the call has such text itself, its backslash is doubled.',
    openFirst: 'Open the whole text before you allow it.',
    left: (lines: number, characters: number) => (lines > 1 ? `${lines.toLocaleString('en')} lines not shown` : `${characters.toLocaleString('en')} characters not shown`),
    showAll: 'Show all',
    showLess: 'Show less',
    youAllowed: 'You allowed it.',
    youRefused: 'You refused it.',
    failed: 'Your answer did not arrive. Try again.',
  },
});
