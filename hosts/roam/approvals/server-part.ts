// The kit on Pi Roam's server: the two requests a call can wait for, the record of who answered them, and the command
// that lists and withdraws what waits.
//
// Who answered comes from Pi Roam's own store, never from a worker. A worker names its request with the conversation,
// call and action it was raised for; the server checks that the request is one of the kit's and of that very session,
// writes the four down once, and afterwards says something about the request only to who names the same four.

import {
  allow, constant, contribute, deny, type FacetHost, type FacetSelf, forbidden, type PersonId, type PiRoamPrincipal, type RequestOutcome,
  SessionRequests, until,
} from '@earendil-works/pi-roam/v1';
import { RequestOutcomeOf, ServerCommands, ServerRuntime, serveRequestTypes, Things } from '@earendil-works/pi-roam/v1/server';
import { SessionRemoved } from '@earendil-works/pi-roam/v1/server/sessions';
import { kitPlugin } from '../../../plugin.ts';
import { type Answer, Answers, OwnerApproval, QUESTIONS } from './contract.ts';
import { QuestionStore, serveQuestions } from './store.ts';
import { serveLiveSessions, WAITING_COMMAND, waitingCommand } from './waiting-command.ts';

/** The kit's requests by name. */
const TYPES = new Set<string>(QUESTIONS.map(({ name }) => name));

export function serveApprovals(host: FacetHost<PiRoamPrincipal>, self: FacetSelf): void {
  serveRequestTypes(self, QUESTIONS);
  serveQuestions(host);
  serveLiveSessions(host);

  host.serve(Answers, ({ session }, _principal, _admitted, own) => {
    const questions = own.get(QuestionStore, {});
    const things = own.get(Things, {});
    const runtime = own.registry(ServerRuntime);
    return {
      owner: async (_args, ctx) => ({ person: await things.owner({}, ctx) }),
      record: async ({ request, conversation, call, action, task, title }, ctx) => {
        // As the calling worker: Pi Roam refuses a request that another session raised.
        const { type } = await (await ctx.get(SessionRequests, { session })).read({ request }, ctx);
        if (!TYPES.has(type)) throw forbidden('locbt.kit: this request is not one of the kit');
        await questions.add({ request, session, conversation, call, action, task, type, title }, ctx);
        return null;
      },
      answer: async ({ request, conversation, call, action }, ctx) => {
        const known = await questions.get({ request }, ctx);
        if (known === null || known.session !== session || known.conversation !== conversation || known.call !== call || known.action !== action) {
          throw forbidden('locbt.kit: this question is not known for this session, conversation, call and action');
        }
        const owner = await things.owner({}, ctx);
        const outcome = await runtime.value.host.root(async (root) => {
          const held = await root.get(RequestOutcomeOf, { request });
          return until(held.outcome, () => true, root);
        }, ctx);
        return answerOf(outcome, known.type === OwnerApproval.name, owner);
      },
      ended: async ({ request }, ctx) => questions.ended({ request, session }, ctx),
      refusing: (_args, ctx) => questions.refusing({}, ctx),
      waiting: async (_args, ctx) => (await questions.waitingOf({ session }, ctx)).map(({ request, task }) => ({ request, task })),
    };
  }, {
    admit: ({ session }, principal) =>
      constant(principal.kind === 'worker' && principal.session === session ? allow({}) : deny('locbt.kit: only for the session itself')),
  });

  contribute(host, kitPlugin.id('questions-of-removed-sessions'), (own) => {
    const questions = own.get(QuestionStore, {});
    own.contribute(SessionRemoved, async (session, ctx) => void (await questions.forget({ session }, ctx)));
  });

  contribute(host, kitPlugin.id('waiting-command'), (own) => {
    const questions = own.get(QuestionStore, {});
    const things = own.get(Things, {});
    const runtime = own.registry(ServerRuntime);
    own.contribute(ServerCommands, {
      name: WAITING_COMMAND,
      run: (context, args) => waitingCommand({ questions, things, host: () => runtime.value.host }, args, context),
    });
  });
}

type Outcome = { readonly kind: 'open' } | { readonly kind: 'gone' } | RequestOutcome;

/** What a stored outcome means for the call. Only a plain yes, of somebody who may give it, allows. */
export function answerOf(outcome: Outcome, ownerOnly: boolean, owner: PersonId): Answer {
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
      const said = (value: unknown) => typeof value === 'object' && value !== null && 'allow' in value && value.allow === true;
      const allowed = said(outcome.result) && said(answer.answer) && (!ownerOnly || by.owner);
      return { kind: allowed ? 'allowed' : 'refused', by, at: outcome.at };
    }
  }
}

const byOf = (person: PersonId, name: string | undefined, owner: PersonId) =>
  ({ person, ...(name === undefined ? {} : { name }), owner: person === owner });
