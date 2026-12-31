// The gate's approvals where the owner switched "Approve automatically" on: what would ask runs at once, and what names a
// file with secrets is refused, as the Pi CLI's rules do. What the gate refuses never comes here.
import type { Context } from '@earendil-works/pi-roam/v1';
import type { Approvals } from './approvals.ts';
import { within } from './deadline.ts';

/** How long that is looked up; less than the gate gives. */
const LOOKUP_MS = 2_000;

export function withAutomaticYes(isOn: (context: Context) => Promise<boolean>, approvals: Approvals): Approvals {
  return {
    ...approvals,
    decide: async (question, api, context) => {
      // A call somebody was asked about waits for that answer.
      if (await approvals.wasAsked(api, context)) return approvals.decide(question, api, context);
      let on = false;
      try {
        on = await within(LOOKUP_MS, context, isOn, 'looking up whether approvals are automatic');
      } catch {
        // Not known: then a person is asked.
        context.abortSignal?.throwIfAborted();
      }
      if (!on) return approvals.decide(question, api, context);
      const { call, reasons, secret } = question;
      if (secret !== true) return { kind: 'run', automatic: true };
      return {
        kind: 'block',
        reason: `${call.name} did not run, because ${reasons.join('; and because ')}. Approvals are automatic here, and files with secrets are left out of that: nobody was asked. `
          + 'Do not try another way. Tell the person if it is needed; they can switch "Approve automatically" off and answer the question.',
      };
    },
  };
}
