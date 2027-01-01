// The questions of a session's subagents beside its main conversation: a button below the message field says who waits, and
// opens the same cards as the Inbox. Pi Roam puts the card of a call into the conversation that made it, so a person in
// the main one sees nothing of it otherwise.
//
// It reads the person's own Inbox, so it shows only what they may answer now, and an answer here is the answer everywhere.

import { Button, Stack, Text } from '@earendil-works/elanor-react';
import { type RequestId, RequestInbox, type RequestView, type SessionId } from '@earendil-works/pi-roam/v1';
import type { ConversationKey } from '@earendil-works/pi-roam/v1/harness';
import { LockIcon, PageConnection, RequestSheet, SheetFrame, useAction, useHeld, useMessages, useRegistry, useRequest, useSheet } from '@earendil-works/pi-roam/v1/web';
import { useMainConversation, useSessionAgent } from '@earendil-works/pi-roam/v1/web/sessions';
import type { ComposerButtonProps } from '@earendil-works/pi-roam/v1/web/transcript';
import { useEffect, useState } from 'react';
import styles from './card.module.css';
import { QUESTIONS } from './contract.ts';
import { messages } from './messages.ts';

type Waiting = { readonly request: RequestId; readonly conversation: string };

const REVISION = ['revision'] as const;
const SUBAGENTS = ['subagents'] as const;
const PAGE = 100;
/** How soon the Inbox is read again after it could not be. */
const RETRY_MS = 5_000;
const SHEET = 'questions';

/** Below the message field of a main conversation; nothing anywhere else. */
export function WaitingSubagents({ where: { session, conversation } }: ComposerButtonProps) {
  return session === undefined || conversation === undefined ? null : <OfSession session={session} conversation={conversation} />;
}

function OfSession({ session, conversation }: { readonly session: SessionId; readonly conversation: ConversationKey }) {
  const main = useMainConversation(session);
  return main.kind === 'ready' && main.main === conversation ? <Questions session={session} main={conversation} /> : null;
}

function Questions({ session, main }: { readonly session: SessionId; readonly main: ConversationKey }) {
  const { t } = useMessages(messages);
  const agent = useSessionAgent(session, SUBAGENTS);
  const rows = agent.kind === 'ready' ? agent.held.data.subagents.rows : [];
  const nameOf = (key: string) => rows.find((row) => row.conversation === key)?.name;
  // Of the session's subagents alone: a conversation that was the main one before is none.
  const waiting = useWaiting(session, main).flatMap((one) => {
    const name = nameOf(one.conversation);
    return name === undefined ? [] : [{ ...one, name }];
  });
  const sheet = useSheet();
  const open = sheet.isOpen(SHEET);
  const none = waiting.length === 0;
  useEffect(() => {
    if (open && none) sheet.close();
  }, [open, none, sheet]);
  if (none) return null;
  const [first, ...others] = [...new Set(waiting.map((one) => one.name))];
  const label = others.length === 0 ? t('subagentWaits', first!, waiting.length) : t('subagentsWait', others.length + 1, waiting.length);
  return (
    <>
      <Button type="button" hierarchy="secondary" className={styles.waiting} data-kit-waiting={waiting.length} onClick={() => sheet.open(SHEET)}>
        <LockIcon />
        <span className={styles.waitingWords}>{label}</span>
      </Button>
      {/* Said aloud when it comes, because nobody may be looking at the foot of the page. */}
      <span role="status" className={styles.unseen}>{label}</span>
      {open && (
        <SheetFrame title={t('subagentQuestions')} onClose={sheet.close}>
          <Stack align="stretch" gap="large" data-kit-waiting-list="">
            {waiting.map((one) => <Question key={one.request} request={one.request} name={one.name} />)}
          </Stack>
        </SheetFrame>
      )}
    </>
  );
}

function Question({ request, name }: { readonly request: RequestId; readonly name: string }) {
  const { t } = useMessages(messages);
  const state = useRequest(request);
  return (
    <section className={styles.waitingQuestion} aria-label={t('fromSubagent', name)}>
      <RequestSheet state={state} requester={<Text className={styles.hint}>{t('fromSubagent', name)}</Text>} />
    </section>
  );
}

const NONE: readonly Waiting[] = [];

/** The kit's questions of the session's subagents that this person can answer now, the oldest first. */
function useWaiting(session: SessionId, main: ConversationKey): readonly Waiting[] {
  const hold = useHeld(RequestInbox, {}, REVISION);
  const held = hold.kind === 'ready' ? hold.held : undefined;
  const plain = held?.plain;
  const revision = held?.data.revision;
  const connection = useRegistry(PageConnection);
  const connected = connection === undefined || connection === 'connected';
  const { overlap } = useAction(plain);
  const [found, setFound] = useState<{ readonly from: unknown; readonly waiting: readonly Waiting[] }>();
  useEffect(() => {
    if (plain === undefined || !connected) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async () => {
      const waiting: Waiting[] = [];
      for (let after: RequestId | undefined; ;) {
        const reply = await overlap((ctx) => plain.actionablePage({ limit: PAGE, ...(after === undefined ? {} : { after }) }, ctx));
        if (!active) return;
        if (reply.kind !== 'done') {
          // What was read before may be settled by now.
          setFound(undefined);
          timer = setTimeout(() => void read(), RETRY_MS);
          return;
        }
        for (const row of reply.value.rows) {
          const conversation = subagentOf(row, session, main);
          if (conversation !== undefined) waiting.push({ request: row.request, conversation });
        }
        after = reply.value.next;
        if (after === undefined) break;
      }
      setFound({ from: plain, waiting: waiting.reverse() });
    };
    void read();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [plain, revision, connected, overlap, session, main]);
  // What another sign-in could answer says nothing about this one.
  return plain !== undefined && found?.from === plain ? found.waiting : NONE;
}

/** The conversation of the subagent of `session` that asks `row`, if it is a question of the kit from one. */
function subagentOf({ type, conversation }: Pick<RequestView, 'type' | 'conversation'>, session: SessionId, main: ConversationKey): string | undefined {
  return QUESTIONS.has(type) && conversation?.session === session && conversation.key !== main ? conversation.key : undefined;
}
