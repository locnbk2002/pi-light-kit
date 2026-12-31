// The kit on Pi Roam's server: the two requests a call can wait for, the record of who answered them, and the command
// that lists and withdraws what waits.
//
// Who answered comes from Pi Roam's own store, never from a worker. A worker names its request with the conversation,
// call, task and action it was raised for and the card it was to show; the server checks that the request is one of the
// kit's and of that very session, writes all this down once, and afterwards says something about the request only to who
// names the same. An answer names the card it is for, and Pi Roam's server takes it only when that is the card stored
// with the request. So a yes to a request with other content on its card never counts for the call.

import {
  allow, constant, type Context, contribute, deny, type FacetHost, type FacetSelf, forbidden, invalid, type PersonId, type PiRoamPrincipal,
  Question, type RequestId, type RequestOutcome, SessionRequests, until,
} from '@earendil-works/pi-roam/v1';
import { checkValue, RequestOutcomeOf, ServerCommands, ServerRuntime, serveRequestTypes, Things } from '@earendil-works/pi-roam/v1/server';
import { SessionRemoved } from '@earendil-works/pi-roam/v1/server/sessions';
import { kitPlugin } from '../../../plugin.ts';
import { ALLOWED_MAX, type Answer, Answers, approvalRequests, EditorApproval, OwnerApproval, QUESTIONS, type ShownCall, Verdict } from './contract.ts';
import { cardDigest } from './digest.ts';
import { lastArchive } from './pi-roam-store.ts';
import { coverOf, serveAllowances } from './session-allowances.ts';
import { QuestionStore, serveQuestions } from './store.ts';
import { serveLiveSessions, WAITING_COMMAND, waitingCommand } from './waiting-command.ts';

const requests = approvalRequests((card, answer) => {
  if (answer.card !== cardDigest(card)) throw invalid('args', 'locbt.kit: this answer is for another card');
  if (answer.session === true && !mayLast(card, answer)) throw invalid('args', 'locbt.kit: this can only be allowed once');
});

/** Whether `answer` may count for the whole session: only a yes to a card that offered it, and never to a high-risk one. */
const mayLast = ({ cover, risks }: ShownCall, { allow }: Verdict): boolean => allow && cover !== undefined && risks.length === 0;

export function serveApprovals(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
  serveRequestTypes(self, Object.values(requests));
  serveQuestions(host);
  serveLiveSessions(host);
  const allowances = serveAllowances(host);

  host.serve(Answers, ({ session }, _principal, _admitted, own) => {
    const questions = own.get(QuestionStore, {});
    const things = own.get(Things, {});
    const runtime = own.registry(ServerRuntime);
    const { give, covering } = allowances({ questions, runtime });
    const outcomeOf = (request: RequestId, context: Context) => runtime.value.host.root(async (root) => {
      const held = await root.get(RequestOutcomeOf, { request });
      return until(held.outcome, () => true, root);
    }, context);
    /** When something was archived last; never told: then nothing said before counts. */
    const archived = async (context: Context) => (await lastArchive(runtime.value.store, context)) ?? Number.POSITIVE_INFINITY;
    return {
      ownerSaid: async ({ person, at }, ctx) => person === (await things.owner({}, ctx)) && at > (await archived(ctx)),
      ownerAnswered: async ({ request }, ctx) => {
        // As the calling worker: Pi Roam refuses a request that another session raised.
        const { type } = await (await ctx.get(SessionRequests, { session })).read({ request }, ctx);
        if (type !== Question.name) return null;
        const [owner, outcome] = [await things.owner({}, ctx), await outcomeOf(request, ctx)];
        if (outcome.kind !== 'resolved' || outcome.at <= (await archived(ctx))) return null;
        const [answer] = outcome.answers;
        if (outcome.answers.length !== 1 || answer?.person !== owner || checkValue(Question.answer, answer.answer) !== undefined) return null;
        return (answer.answer as { text: string }).text;
      },
      owner: async (_args, ctx) => ({ person: await things.owner({}, ctx) }),
      record: async ({ request, shown, ...about }, ctx) => {
        // As the calling worker: Pi Roam refuses a request that another session raised.
        const { type } = await (await ctx.get(SessionRequests, { session })).read({ request }, ctx);
        if (!QUESTIONS.has(type)) throw forbidden('locbt.kit: this request is not one of the kit');
        // Then no yes could ever count, so nobody is asked for one.
        if ((await lastArchive(runtime.value.store, ctx)) === undefined) throw forbidden('locbt.kit: this version of Pi Roam does not say when a session was archived');
        // The answer names the card Pi Roam stored with the request, so what it offers counts only when it is this one.
        if (shown !== undefined && cardDigest(shown) !== about.card) throw forbidden('locbt.kit: this is another card');
        const cover = type === EditorApproval.name && shown?.risks.length === 0 ? shown.cover : undefined;
        await questions.add({ request, session, type, ...about, ...(cover === undefined ? {} : { cover }) }, ctx);
        return null;
      },
      answer: async ({ request, mayLast: stillOffered, ...about }, ctx) => {
        const known = await questions.get({ request }, ctx);
        const same = (['conversation', 'call', 'task', 'action', 'card'] as const).every((name) => known?.[name] === about[name]);
        if (known === null || known.session !== session || !same) {
          throw forbidden('locbt.kit: this question is not known for this session, conversation, call, action and card');
        }
        if (!known.waiting) throw forbidden('locbt.kit: the call of this question ended');
        if ((await questions.refusing({}, ctx)) !== null) throw forbidden('locbt.kit: every call is refused at the moment');
        const owner = await things.owner({}, ctx);
        const outcome = await outcomeOf(request, ctx);
        // Read after the answer, so an archive that came between the two is seen.
        const archivedAt = await archived(ctx);
        const said = answerOf(outcome, { card: known.card, ownerOnly: known.type === OwnerApproval.name, archivedAt }, owner);
        if (said.kind !== 'allowed' || !said.session) return said;
        if (stillOffered !== true) {
          await questions.endAllowance({ request, session }, ctx);
          return { kind: 'void', why: 'its folder may not be allowed for a whole session any more' };
        }
        const { by: { person, name = '' }, at } = said;
        const now = await give({ session, request, person, by: name, at }, ctx);
        if (now === 'given') return said;
        // Taken back before this call ran, it does not cover this call either.
        return { kind: 'void', why: now === 'ended' ? 'what was allowed in this session has ended'
          : `${ALLOWED_MAX} things are allowed in this session already, and there can be no more; a person can take some of them back, or allow this call once` };
      },
      covered: async ({ call, request }, ctx) => {
        const found = await covering(session, call, request, ctx);
        if (found === undefined) return null;
        const { files } = coverOf(found.cover);
        return { request: found.request, by: found.by, at: found.at, ...(files === undefined ? {} : { folder: files.folder }) };
      },
      ended: async ({ request }, ctx) => {
        await questions.ended({ request, session }, ctx);
        return null;
      },
      refusing: (_args, ctx) => questions.refusing({}, ctx),
      waiting: async (_args, ctx) => (await questions.waitingOf({ session }, ctx)).map(({ request, task }) => ({ request, task })),
    };
  }, {
    admit: ({ session }, principal) =>
      constant(principal.kind === 'worker' && principal.session === session ? allow({}) : deny('locbt.kit: only for the session itself')),
  });

  contribute(host, kitPlugin.id('questions-of-removed-sessions'), (own) => {
    const questions = own.get(QuestionStore, {});
    own.contribute(SessionRemoved, async (session, ctx) => {
      await questions.forget({ session }, ctx);
    });
  });

  contribute(host, kitPlugin.id('waiting-command'), (own) => {
    const questions = own.get(QuestionStore, {});
    const things = own.get(Things, {});
    const runtime = own.registry(ServerRuntime);
    own.contribute(ServerCommands, {
      name: WAITING_COMMAND,
      run: (context, args) => waitingCommand({ questions, things, runtime: () => runtime.value }, args, context),
    });
  });
}

type Outcome = { readonly kind: 'open' } | { readonly kind: 'gone' } | RequestOutcome;

/** `archivedAt`: when something in this Pi was archived last. */
type About = { readonly ownerOnly: boolean; readonly card: string; readonly archivedAt: number };

/** What a stored outcome means for the call. Only a plain yes, of somebody who may give it, allows. */
export function answerOf(outcome: Outcome, asked: About, owner: PersonId): Answer {
  switch (outcome.kind) {
    case 'open': return { kind: 'open' };
    case 'expired': return { kind: 'expired' };
    case 'closed':
    case 'gone': return { kind: 'closed' };
    case 'declined': return { kind: 'refused', by: byOf(outcome.by, outcome.name, owner), at: outcome.at };
    case 'resolved': {
      const [answer] = outcome.answers;
      // Without a name behind it, for example because that person was removed since, a yes counts for nothing.
      if (answer === undefined) return { kind: 'refused', at: outcome.at };
      const by = byOf(answer.person, answer.name, owner);
      const said = [outcome.result, answer.answer].map((value) => (checkValue(Verdict, value) === undefined ? (value as Verdict) : undefined));
      if (!said.every((verdict) => verdict?.allow === true) || (asked.ownerOnly && !by.owner)) return { kind: 'refused', by, at: outcome.at };
      if (!said.every((verdict) => verdict?.card === asked.card)) return { kind: 'void', why: 'the person was shown something else' };
      if (outcome.at <= asked.archivedAt) return { kind: 'void', why: 'this session, or something else in this Pi, was archived before the call ran' };
      return { kind: 'allowed', by, at: outcome.at, session: said.every((verdict) => verdict?.session === true) };
    }
  }
}

const byOf = (person: PersonId, name: string | undefined, owner: PersonId) =>
  ({ person, ...(name === undefined ? {} : { name }), owner: person === owner });
