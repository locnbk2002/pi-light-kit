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
    tool: 'Tool',
    ownerOnly: (risks: string) => `Only the owner may answer: ${risks}.`,
    onceOnly: 'Allows exactly this call, once.',
    long: (lines: number, characters: number) => `Long text: ${lines.toLocaleString('en')} lines, ${characters.toLocaleString('en')} characters.`,
    omitted: (characters: number) => `${characters.toLocaleString('en')} characters in the middle are not shown here.`,
    left: (lines: number, characters: number) => (lines > 1 ? `${lines.toLocaleString('en')} lines not shown` : `${characters.toLocaleString('en')} characters not shown`),
    showAll: 'Show all',
    showLess: 'Show less',
    youAllowed: 'You allowed it.',
    youRefused: 'You refused it.',
    failed: 'Your answer did not arrive. Try again.',
  },
});
