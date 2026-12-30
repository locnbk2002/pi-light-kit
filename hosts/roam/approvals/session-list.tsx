// What is allowed in a session until somebody takes it back: on the card whose answer allowed it, and as a list of all of
// it, a view of the session among its files and terminals.

import { Button, Text } from '@earendil-works/elanor-react';
import type { SessionId } from '@earendil-works/pi-roam/v1';
import { ErrorLine, plugin, RowList, useAction, useHeld, useMessages, ValueRow } from '@earendil-works/pi-roam/v1/web';
import { TimeAgo } from '@earendil-works/pi-roam/v1/web/sessions';
import type { SidePartProps } from '@earendil-works/pi-roam/v1/web/transcript';
import styles from './card.module.css';
import { type Allowance, type Cover, SessionAllowances } from './contract.ts';
import { messages } from './messages.ts';

/** The list, opened from the "+" menu of a session's views. */
export const AllowancesView = plugin("locbt.kit").sidePart<undefined>('session-allowances');

const READ = ['allowed'] as const;

/** The page's hold of what is allowed in `session`; `answer` is there for who may answer its ordinary questions. */
export const useAllowances = (session: SessionId | undefined) => useHeld(SessionAllowances, session && { session }, READ);

/** What `cover` allows, in plain words. */
export function useCoverText(): (cover: Cover) => string {
  const { t } = useMessages(messages);
  return ({ files }) => (files === undefined ? t('coversCommand') : t(files.changes ? 'coversChanges' : 'coversReads', files.folder));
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

export function AllowedInSession({ session }: SidePartProps<undefined>) {
  const { t } = useMessages(messages);
  const covers = useCoverText();
  const hold = useAllowances(session);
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
