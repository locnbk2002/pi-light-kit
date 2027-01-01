// The kit on Pi Roam's page: the card of a question, in the chat and in the Inbox, and the list of what is allowed for a
// whole session, among the session's views, the questions of subagents beside the main conversation, and the switch for
// the tool of the workflow.
import { defineFacet, Translations } from '@earendil-works/pi-roam/v1';
import { CheckRow, LockIcon, requestForm } from '@earendil-works/pi-roam/v1/web';
import { switchesPage } from '@earendil-works/pi-roam/v1/web/harness';
import { composerPart, SessionParts, sidePart } from '@earendil-works/pi-roam/v1/web/transcript';
import { ApprovalForm } from './hosts/roam/approvals/card.tsx';
import { EditorApproval, OwnerApproval } from './hosts/roam/approvals/contract.ts';
import { AllowancesView, ApprovalsOfSession } from './hosts/roam/approvals/session-list.tsx';
import { WaitingSubagents } from './hosts/roam/approvals/waiting-subagents.tsx';
import { messages } from './hosts/roam/approvals/messages.ts';
import { kitPlugin } from './plugin.ts';
import { ROUTING_SWITCHES, RoutingToolsKind } from './hosts/roam/routing/contract.ts';

export default defineFacet((_host, self) => {
  requestForm(self, EditorApproval, ApprovalForm, { icon: LockIcon });
  requestForm(self, OwnerApproval, ApprovalForm, { icon: LockIcon });
  composerPart(self, { slot: 'below', part: kitPlugin.id('waiting-subagents'), component: WaitingSubagents });
  self.contribute(SessionParts, [sidePart({ token: AllowancesView, title: messages.message('approvals'), icon: LockIcon, component: ApprovalsOfSession })]);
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
