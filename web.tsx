// The kit on Pi Roam's page: the card of a question, in the chat and in the Inbox.
import { defineFacet, Translations } from '@earendil-works/pi-roam/v1';
import { LockIcon, requestForm } from '@earendil-works/pi-roam/v1/web';
import { ApprovalForm } from './hosts/roam/approvals/card.tsx';
import { EditorApproval, OwnerApproval } from './hosts/roam/approvals/contract.ts';
import { messages } from './hosts/roam/approvals/messages.ts';

export default defineFacet((_host, self) => {
  requestForm(self, EditorApproval, ApprovalForm, { icon: LockIcon });
  requestForm(self, OwnerApproval, ApprovalForm, { icon: LockIcon });
  self.contribute(Translations, messages.translations);
});
