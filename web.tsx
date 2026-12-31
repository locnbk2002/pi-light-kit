// The kit on Pi Roam's page: the card of a question, in the chat and in the Inbox, and the list of what is allowed for a
// whole session, among the session's views, and the switch for the tool of the workflow.
import { defineFacet, Translations } from '@earendil-works/pi-roam/v1';
import { CheckRow, LockIcon, requestForm } from '@earendil-works/pi-roam/v1/web';
import { switchesPage } from '@earendil-works/pi-roam/v1/web/harness';
import { SessionParts, sidePart } from '@earendil-works/pi-roam/v1/web/transcript';
import { ApprovalForm } from './hosts/roam/approvals/card.tsx';
import { EditorApproval, OwnerApproval } from './hosts/roam/approvals/contract.ts';
import { AllowancesView, AllowedInSession } from './hosts/roam/approvals/session-list.tsx';
import { messages } from './hosts/roam/approvals/messages.ts';
import { ROUTING_SWITCHES, RoutingToolsKind } from './hosts/roam/routing/contract.ts';

export default defineFacet((_host, self) => {
  requestForm(self, EditorApproval, ApprovalForm, { icon: LockIcon });
  requestForm(self, OwnerApproval, ApprovalForm, { icon: LockIcon });
  self.contribute(SessionParts, [sidePart({ token: AllowancesView, title: messages.message('allowedInSession'), icon: LockIcon, component: AllowedInSession })]);
  switchesPage(self, RoutingToolsKind, {
    makeRow: CheckRow,
    title: messages.message('workflow'),
    icon: LockIcon,
    switches: ROUTING_SWITCHES,
    note: messages.message('workflowNote'),
    hiddenLine: messages.message('workflowHidden'),
    labels: { route: { label: messages.message('workflowRoute') } },
  });
  self.contribute(Translations, messages.translations);
});
