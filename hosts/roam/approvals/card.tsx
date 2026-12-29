// The question on the page: the exact call, where it would run, and two buttons. The same in the chat and in the Inbox;
// Pi Roam draws the frame, the heading (`headline`) and the reasons (`why`) around it.
//
// Every text of the call is a child of an element, so React writes it as text. A long one starts folded, with its size
// beside it, and says so; the answer buttons stand below it.

import { Button, Notice, Stack, Text } from '@earendil-works/elanor-react';
import { type RequestFormProps, useMessages, useTargetNames } from '@earendil-works/pi-roam/v1/web';
import type { ThingId } from '@earendil-works/pi-roam/v1';
import { type ReactNode, useMemo, useState } from 'react';
import styles from './card.module.css';
import type { ShownCall } from './contract.ts';
import { messages } from './messages.ts';

type Props = RequestFormProps<ShownCall, { readonly allow: boolean }>;

/** What fits a phone's screen together with the buttons. */
const FOLDED_LINES = 12;
const FOLDED_CHARACTERS = 700;

export function ApprovalForm({ input, workspace, canAnswer, pending, failed, answer, mine }: Props) {
  const { t } = useMessages(messages);
  const { path, folder, risks, omitted } = input;
  return (
    <Stack align="stretch" gap="small" data-kit-approval="">
      <dl className={styles.facts}>
        {input.kind === 'tool' && <Fact name={t('tool')}>{input.tool}</Fact>}
        {path !== undefined && <Fact name={t('file')}>{path}</Fact>}
        {folder !== undefined && <Fact name={t('folder')}>{folder}</Fact>}
        {input.machine !== undefined && <Fact name={t('machine')}><Machine id={input.machine} at={workspace} /></Fact>}
      </dl>
      {input.text !== '' && <CallText input={input} />}
      {omitted > 0 && <Text className={styles.warning}>{t('omitted', omitted)}</Text>}
      {risks.length > 0 && <Text className={styles.warning}>{t('ownerOnly', risks.join('; '))}</Text>}
      {mine != null && <Text className={styles.warning}>{t(mine.allow ? 'youAllowed' : 'youRefused')}</Text>}
      {failed && (
        <Notice.Root live={false} semantic="negative">
          <Notice.Icon />
          <Notice.Title role="alert">{t('failed')}</Notice.Title>
        </Notice.Root>
      )}
      {canAnswer && (
        <div className={styles.actions}>
          <Text className={styles.hint}>{t('onceOnly')}</Text>
          <Stack align="center" direction="row" gap="small">
            <Button type="button" hierarchy="secondary" disabled={pending} onClick={() => void answer({ allow: false })}>
              {t('refuse')}
            </Button>
            <Button type="button" hierarchy="primary" disabled={pending} onClick={() => void answer({ allow: true })}>
              {t('allow')}
            </Button>
          </Stack>
        </div>
      )}
    </Stack>
  );
}

function Fact({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div className={styles.fact}>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** The machine by the name people gave it; by its id for who may not see it. */
function Machine({ id, at }: { readonly id: string; readonly at: Props['workspace'] }) {
  // An id Pi Roam's own server wrote for this session's location.
  const thing = id as ThingId;
  const things = useMemo(() => [thing], [thing]);
  return useTargetNames({ things, at }).things.get(thing)?.name ?? id;
}

function CallText({ input: { text, lines, characters } }: { readonly input: ShownCall }) {
  const { t } = useMessages(messages);
  const [whole, setWhole] = useState(false);
  const long = lines > FOLDED_LINES || text.length > FOLDED_CHARACTERS;
  return (
    <Stack align="stretch" gap="xSmall">
      {/* Reachable by keyboard, because it scrolls. */}
      <pre className={styles.text} data-folded={long && !whole ? '' : undefined} tabIndex={0}>{long && !whole ? folded(text, (left, size) => t('left', left, size)) : text}</pre>
      {long && (
        <Stack align="center" direction="row" gap="small" wrap="wrap">
          <Text className={styles.warning}>{t('long', lines, characters)}</Text>
          <Button type="button" density="compact" hierarchy="tertiary" aria-expanded={whole} onClick={() => setWhole(!whole)}>
            {t(whole ? 'showLess' : 'showAll')}
          </Button>
        </Stack>
      )}
    </Stack>
  );
}

/** The start and the end of a long text, with what is missing between them said in its place. */
function folded(text: string, left: (lines: number, characters: number) => string): string {
  const lines = text.split('\n');
  const [start, end] = lines.length > FOLDED_LINES
    ? [lines.slice(0, FOLDED_LINES - 3).join('\n'), lines.slice(-3).join('\n')]
    : [text, ''];
  // Few lines can be long as well.
  const head = start.length > FOLDED_CHARACTERS ? start.slice(0, FOLDED_CHARACTERS - 200) : start;
  const tail = end === '' ? text.slice(-200) : end.slice(-200);
  const middle = text.slice(head.length, text.length - tail.length).replace(/^\n|\n$/g, '');
  return `${head}\n[… ${left(middle.split('\n').length, middle.length)} …]\n${tail}`;
}
