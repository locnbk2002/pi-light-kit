// The kit on Pi Roam's page: the card of a question, in the chat and in the Inbox, and the list of what is allowed for a
// whole session, among the session's views.
import { defineFacet, Translations } from '@earendil-works/pi-roam/v1';
import { LockIcon, requestForm } from '@earendil-works/pi-roam/v1/web';
import { SessionParts, sidePart } from '@earendil-works/pi-roam/v1/web/transcript';
import { ApprovalForm } from './hosts/roam/approvals/card.tsx';
import { EditorApproval, OwnerApproval } from './hosts/roam/approvals/contract.ts';
import { AllowancesView, AllowedInSession } from './hosts/roam/approvals/session-list.tsx';
import { messages } from './hosts/roam/approvals/messages.ts';

export default defineFacet((_host, self) => {
  requestForm(self, EditorApproval, ApprovalForm, { icon: LockIcon });
  requestForm(self, OwnerApproval, ApprovalForm, { icon: LockIcon });
  self.contribute(SessionParts, [sidePart({ token: AllowancesView, title: messages.message('allowedInSession'), icon: LockIcon, component: AllowedInSession })]);
  self.contribute(Translations, messages.translations);
});
