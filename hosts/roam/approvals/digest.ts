// Digests that stand for a call and for the card a person was shown of it.
import { createHash } from 'node:crypto';
import type { ShownCall } from './contract.ts';

/** SHA-256 of `value` as JSON, with the keys of every object in order: the order they were written in is no difference. */
export const digestOf = (value: unknown): string => createHash('sha256').update(JSON.stringify(value, (_key, part: unknown) =>
  typeof part === 'object' && part !== null && !Array.isArray(part)
    ? Object.fromEntries(Object.entries(part).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    : part)).digest('hex');

/** The digest of everything on a card but itself. */
export const cardDigest = ({ digest: _digest, ...card }: Omit<ShownCall, 'digest'> & { readonly digest?: string }): string => digestOf(card);
