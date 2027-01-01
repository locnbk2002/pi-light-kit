// The question on the page: the exact call, where it would run, and the buttons. The same in the chat and in the Inbox;
// Pi Roam draws the frame, the heading (`headline`) and the reasons (`why`) around it.
//
// Every text of the call is a child of an element, so React writes it as text. A long one starts folded, with its size
// beside it, and can be allowed only after it was opened. An answer names the card (`digest`) it is for.

import { Button, Notice, Stack, Text } from '@earendil-works/elanor-react';
import { type RequestFormProps, useMessages, useTargetNames } from '@earendil-works/pi-roam/v1/web';
import type { ThingId } from '@earendil-works/pi-roam/v1';
import { type ReactNode, useMemo, useState } from 'react';
import styles from './card.module.css';
import { onlyUnclear } from '../guards/rules/unclear.ts';
import { ALLOWED_MAX, type ShownCall, type Verdict } from './contract.ts';
import { messages } from './messages.ts';
import { TakeBack, useAllowances, useCoverText, useOfferText } from './session-list.tsx';

type Props = RequestFormProps<ShownCall, Verdict>;

/** What fits a phone's screen together with the buttons. */
const FOLDED_LINES = 12;
const FOLDED_CHARACTERS = 700;

export function ApprovalForm({ input, workspace, canAnswer, pending, failed, answer, mine, session, request, status }: Props) {
  const { t } = useMessages(messages);
  const { path, target, options, folder, risks, digest, things, plugins, cover } = input;
  const coverText = useCoverText();
  const offerText = useOfferText();
  const allowances = useAllowances(cover === undefined ? undefined : session);
  // Who may take it back may give it, and nobody else.
  const offered = cover !== undefined && allowances.kind === 'ready' && allowances.held.can.answer !== undefined ? cover : undefined;
  const full = offered !== undefined && allowances.kind === 'ready' && allowances.held.data.allowed.length >= ALLOWED_MAX;
  const forSession = full ? undefined : offered;
  const given = allowances.kind === 'ready' ? allowances.held.data.allowed.find((one) => one.request === request) : undefined;
  // Only a card that has something to offer looks at what is allowed already.
  const unoffered = cover === undefined || (offered === undefined && allowances.kind !== 'loading');
  const long = input.lines > FOLDED_LINES || input.text.length > FOLDED_CHARACTERS;
  const [opened, setOpened] = useState(false);
  const escaped = [input.text, path, target, folder, ...options.flatMap(({ name, value }) => [name, value]),
    ...things.map(({ name }) => name), ...plugins.flatMap(({ name, where, says }) => [name, where, says])].some((text) => text?.includes('\\u{'));
  return (
    <Stack align="stretch" gap="small" className={styles.question} data-kit-approval="">
      <dl className={styles.facts}>
        {input.kind === 'tool' && <Fact name={t('tool')}>{input.tool}</Fact>}
        {path !== undefined && <Fact name={t('file')}>{path}</Fact>}
        {target !== undefined && <Fact name={t('target')}>{target}</Fact>}
        {options.map(({ name, value }) => <Fact key={name} name={t('option')}>{`${name} = ${value}`}</Fact>)}
        {things.map(({ id, kind, name }) => <Fact key={id} name={t('thing')}>{`${name} (${kind}, ${id})`}</Fact>)}
        {folder !== undefined && <Fact name={t('folder')}>{folder}</Fact>}
        {input.machine !== undefined && <Fact name={t('machine')}><Machine id={input.machine} at={workspace} /></Fact>}
      </dl>
      {plugins.length > 0 && <Plugins plugins={plugins} />}
      {input.text !== '' && <CallText input={input} long={long} onOpen={() => setOpened(true)} />}
      {escaped && <Text className={styles.hint}>{t('escaped')}</Text>}
      {risks.length > 0 && <Text className={styles.warning}>{t('ownerOnly', risks.join('; '))}</Text>}
      {given !== undefined && session !== undefined && (
        <div className={styles.given} data-kit-allowed="">
          <div>
            <Text className={styles.warning}>{t('allowedInSession')}</Text>
            <Text className={styles.hint}>{coverText(given.cover)}</Text>
          </div>
          <TakeBack session={session} allowance={given} />
        </div>
      )}
      {given === undefined && mine != null && (
        <Text className={styles.warning}>
          {t(!mine.allow ? 'youRefused' : mine.session === true && status !== 'open' && allowances.kind === 'ready' ? 'allowedBefore' : 'youAllowed')}
        </Text>
      )}
      {failed && (
        <Notice.Root live={false} semantic="negative">
          <Notice.Icon />
          <Notice.Title role="alert">{t('failed')}</Notice.Title>
        </Notice.Root>
      )}
      {canAnswer && (
        <div className={styles.actions}>
          <div className={styles.hints}>
            {(forSession === undefined || (long && !opened)) && <Text className={styles.hint}>{t(long && !opened ? 'openFirst' : 'onceOnly')}</Text>}
            {unoffered && <Text className={styles.hint} data-kit-once="">{t(whyOnce(input))}</Text>}
            {full && <Text className={styles.hint} data-kit-full="">{t('sessionFull', ALLOWED_MAX)}</Text>}
            {forSession !== undefined && (
              <div data-kit-cover="">
                <Text className={styles.hint}>{`${offerText(forSession).offers} ${t('offerEnds')}`}</Text>
                <details className={styles.more}>
                  <summary>{t('more')}</summary>
                  {offerText(forSession).more}
                </details>
              </div>
            )}
          </div>
          <div className={styles.buttons}>
            <Button type="button" hierarchy="secondary" disabled={pending} onClick={() => void answer({ allow: false, card: digest })}>
              {t('refuse')}
            </Button>
            {forSession !== undefined && (
              <Button
                type="button" hierarchy="secondary" disabled={pending || (long && !opened)}
                onClick={() => void answer({ allow: true, card: digest, session: true })}
              >
                {t('allowInSession')}
              </Button>
            )}
            <Button type="button" hierarchy="primary" disabled={pending || (long && !opened)} onClick={() => void answer({ allow: true, card: digest })}>
              {t('allow')}
            </Button>
          </div>
        </div>
      )}
    </Stack>
  );
}

/** Why the card offers nothing for the whole session, as the name of its text. */
function whyOnce({ kind, risks, cover }: ShownCall) {
  if (cover !== undefined) return 'onceNotHere';
  if (!onlyUnclear(risks)) return 'onceRisk';
  if (kind === 'command') return risks.length > 0 ? 'onceUnclear' : 'oncePlaces';
  return kind === 'file' ? 'onceFile' : 'onceTool';
}

function Fact({ name, children }: { readonly name: string; readonly children: ReactNode }) {
  return (
    <div className={styles.fact}>
      <dt>{name}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/** Every plugin and source by itself: never folded, because this is what the answer is about. */
function Plugins({ plugins }: { readonly plugins: ShownCall['plugins'] }) {
  const { t } = useMessages(messages);
  return (
    <section aria-label={t('plugins')}>
      <Text className={styles.warning}>{t('plugins')}</Text>
      <ul className={styles.plugins}>
        {plugins.map(({ name, where, says, unfixed }, index) => (
          // One plugin can be there twice, from two places.
          <li key={index}>
            <strong>{name}</strong>
            <span>{says}</span>
            <span className={styles.where}>{where}</span>
            {unfixed && <span className={styles.warning}>{t('unfixed')}</span>}
          </li>
        ))}
      </ul>
      {plugins.some(({ unfixed }) => !unfixed) && <Text className={styles.hint}>{t('wholePlugins')}</Text>}
    </section>
  );
}

/** The machine by the name people gave it; by its id for who may not see it. */
function Machine({ id, at }: { readonly id: string; readonly at: Props['workspace'] }) {
  // An id Pi Roam's own server wrote for this session's location.
  const thing = id as ThingId;
  const things = useMemo(() => [thing], [thing]);
  return useTargetNames({ things, at }).things.get(thing)?.name ?? id;
}

type CallTextProps = { readonly input: ShownCall; readonly long: boolean; readonly onOpen: () => void };

function CallText({ input: { text, lines, characters }, long, onOpen }: CallTextProps) {
  const { t } = useMessages(messages);
  const [whole, setWhole] = useState(false);
  const toggle = () => {
    if (!whole) onOpen();
    setWhole(!whole);
  };
  return (
    <Stack align="stretch" gap="xSmall">
      {/* Reachable by keyboard, because it scrolls. */}
      <pre className={styles.text} data-folded={long && !whole ? '' : undefined} tabIndex={0}>{long && !whole ? folded(text, (left, size) => t('left', left, size)) : text}</pre>
      {long && (
        <Stack align="center" direction="row" gap="small" wrap="wrap">
          <Text className={styles.warning}>{t('long', lines, characters)}</Text>
          <Button type="button" density="compact" hierarchy="tertiary" aria-expanded={whole} onClick={toggle}>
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
