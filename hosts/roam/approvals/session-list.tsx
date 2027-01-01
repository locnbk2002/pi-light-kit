// What is allowed in a session until somebody takes it back: on the card whose answer allowed it, and as a list of all of
// it, a view of the session among its files and terminals.

import { Button, Text } from '@earendil-works/elanor-react';
import type { Context, SessionId } from '@earendil-works/pi-roam/v1';
import { ErrorLine, plugin, RowList, SwitchRow, useAction, useHeld, useMessages, ValueRow } from '@earendil-works/pi-roam/v1/web';
import { TimeAgo } from '@earendil-works/pi-roam/v1/web/sessions';
import type { SidePartProps } from '@earendil-works/pi-roam/v1/web/transcript';
import { useEffect, useEffectEvent, useState } from 'react';
import styles from './card.module.css';
import { type Allowance, AutomaticApprovals, type Cover, SessionAllowances } from './contract.ts';
import { messages } from './messages.ts';

/** The list, opened from the "+" menu of a session's views. */
export const AllowancesView = plugin("locbt.kit").sidePart<undefined>('session-allowances');

const READ = ['allowed'] as const;

/** The page's hold of what is allowed in `session`; `answer` is there for who may answer its ordinary questions. */
export const useAllowances = (session: SessionId | undefined) => useHeld(SessionAllowances, session && { session }, READ);

/** What `cover` allows, in plain words. */
export function useCoverText(): (cover: Cover) => string {
  const { t } = useMessages(messages);
  return ({ files, ownerOnly }) => (files === undefined ? `${t('coversCommand')}${ownerOnly === true ? ` ${t('unclearEachTime')}` : ''}` : t(files.changes ? 'coversChanges' : 'coversReads', files.folder));
}

/** What the button on a question offers, in one sentence, and what else there is to know of it. */
export function useOfferText(): (cover: Cover) => { readonly offers: string; readonly more: string } {
  const { t } = useMessages(messages);
  return ({ files, ownerOnly }) => ({
    offers: files === undefined ? `${t('offersCommand')}${ownerOnly === true ? ` ${t('unclearEachTime')}` : ''}` : t(files.changes ? 'offersChanges' : 'offersReads', files.folder),
    more: `${t(files === undefined ? 'moreCommand' : 'moreFiles')} ${t('moreChecks')}`,
  });
}

/** "Take back" for one of them; nothing for who may not. */
export function TakeBack({ session, allowance }: { readonly session: SessionId; readonly allowance: Allowance }) {
  const { t } = useMessages(messages);
  const hold = useAllowances(session);
  const answer = hold.kind === 'ready' ? hold.held.can.answer : undefined;
  const action = useAction(answer);
  if (answer === undefined) return null;
  return (
    <>
      <Button
        type="button" density="compact" hierarchy="secondary" disabled={action.pending} aria-label={t('takeBackThis', allowance.title)}
        onClick={() => void action.run((ctx) => answer.takeBack({ request: allowance.request }, ctx))}
      >
        {t('takeBack')}
      </Button>
      <ErrorLine text={action.error} />
    </>
  );
}

/** The part of the hold that everybody in the session has. */
type Looks = NonNullable<Parameters<typeof useAction>[0]> & { readonly look: (args: Record<string, never>, ctx: Context) => Promise<unknown> };

/**
 * Has the server look what still holds: when the list opens, when a person comes back to the page, and when an entry came
 * or went (`count`), because what ended one may have ended others. Nothing tells the server of an archive by itself.
 */
function useLookAgain(list: Looks | undefined, count: number | undefined): void {
  const { overlap } = useAction(list);
  // A look that fails changes nothing: the list says what the server knew last, and no call relies on it.
  const again = useEffectEvent(() => {
    if (list !== undefined) void overlap((ctx) => list.look({}, ctx));
  });
  const ready = list !== undefined;
  useEffect(() => {
    if (ready) again();
  }, [ready, count]);
  useEffect(() => {
    const shows = () => {
      if (document.visibilityState === 'visible') again();
    };
    addEventListener('focus', shows);
    document.addEventListener('visibilitychange', shows);
    return () => {
      removeEventListener('focus', shows);
      document.removeEventListener('visibilitychange', shows);
    };
  }, []);
}

const SWITCHES = ['here', 'everywhere'] as const;

/** "Approve automatically", for this session and for all; only an owner can turn the switches. */
function Automatic({ session }: { readonly session: SessionId }) {
  const { t } = useMessages(messages);
  const hold = useHeld(AutomaticApprovals, { session }, SWITCHES);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const change = held?.can.switch;
  const action = useAction(change);
  const plain = held?.plain;
  const { overlap } = useAction(plain);
  const [others, setOthers] = useState(false);
  const on = held !== undefined && (held.data.here || held.data.everywhere);
  const look = useEffectEvent(() => {
    if (plain !== undefined) void overlap(async (ctx) => setOthers(await plain.others({}, ctx)));
  });
  useEffect(() => {
    if (on) look();
  }, [on]);
  if (held === undefined) return null;
  const turn = (everywhere: boolean) => (checked: boolean) => {
    if (change !== undefined) void action.run((ctx) => change.set({ everywhere, on: checked }, ctx));
  };
  return (
    <div data-kit-automatic={on ? 'on' : 'off'}>
      <RowList>
        <SwitchRow label={t('automaticHere')} checked={held.data.here} disabled={change === undefined || action.pending} onChange={turn(false)} />
        <SwitchRow label={t('automaticEverywhere')} checked={held.data.everywhere} disabled={change === undefined || action.pending} onChange={turn(true)} />
      </RowList>
      <Text className={styles.hint}>{t('automaticNote')}</Text>
      {on && others && <Text className={styles.warning}>{t('automaticOthers')}</Text>}
      <ErrorLine text={action.error} />
    </div>
  );
}

export function ApprovalsOfSession(props: SidePartProps<undefined>) {
  return (
    <>
      <Automatic session={props.session} />
      <AllowedInSession {...props} />
    </>
  );
}

function AllowedInSession({ session }: SidePartProps<undefined>) {
  const { t } = useMessages(messages);
  const covers = useCoverText();
  const hold = useAllowances(session);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  useLookAgain(held?.plain, held?.data.allowed.length);
  if (hold.kind === 'loading') return null;
  if (hold.kind !== 'ready') return <ErrorLine text={hold.kind === 'failed' ? hold.error : (hold.why ?? t('listUnavailable'))} />;
  const { allowed } = hold.held.data;
  return (
    <div className={styles.list} data-kit-allowances={allowed.length}>
      <Text className={styles.hint}>{t(allowed.length === 0 ? 'listEmpty' : 'listIntro')}</Text>
      <RowList>
        {allowed.map((one) => (
          <ValueRow
            key={one.request}
            label={<span className={styles.title}>{one.title}</span>}
            description={(
              <span className={styles.about}>
                <span className={styles.title}>{covers(one.cover)}</span>
                <span>{t('givenBy', one.by)} <TimeAgo at={one.at} /></span>
              </span>
            )}
            control={<TakeBack session={session} allowance={one} />}
          />
        ))}
      </RowList>
    </div>
  );
}
