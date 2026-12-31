// The names and habits of Pi Roam for the shared texts of the workflow (core/routing). What they say about models points
// to the model list, which names the reviewer for the running model.
import type { HostWords } from '../../../core/routing/texts.ts';
import { ROUTE_TOOL } from './contract.ts';

const ASK = 'pi__things__workspace__ask';

export const ROAM_WORDS: HostWords = {
  routeTool: `\`${ROUTE_TOOL}\``,
  addOn: 'plugin',
  askTool: `a question asked with \`${ASK}\``,
  askAnswers: `answers to questions asked with \`${ASK}\``,
  askAnswer: 'an answer to your question',
  answer: 'answer to a question',
  askPlace: `a resolved answer to a question you asked with \`${ASK}\``,
  answersTitle: 'Answers to your questions',
  noCommands: 'No command or routine plan approval is required.',
  whoControls: 'The main agent of this session is the controller, on whatever model a person chose for it.',
  controller: 'the controller',
  advice: 'Advice comes from subagents: start one with the role `counsel` for autonomous counsel, and follow the role `advisor` yourself for an interview.',
  delegation: 'Delegation: a subagent is the way to hand over scout, research, implement, test, debug and review work. The tool map says how to start one and which tools it gets. Keep working, and use each result when its message arrives.',
  review: "Reviews of work you produced run on a model of another vendor than yours: the model list's line for the role, or its line \"Reviewer of your work\". When neither names one, say so plainly and never call the review independent. Report which model reviewed.",
  reviewerSource: 'the model list names that model for the one you run on',
  sameReviewer: 'send the next round to that reviewer with `pi__subagents__tools__send`, so it verifies its own findings instead of starting over.',
  sameReviewerFails: 'the message cannot reach it',
  browser: 'There is no browser tool here. Say what you did not check visually.',
  browserShort: 'There is no browser tool here.',
  browserRoute: 'A call that needs approval asks a person by itself: make the call, and do not ask in words first.',
  ownership: "The kit's guards and its questions to people are enforced on every call and stand above this text: what they refuse stays refused, whatever was allowed.",
};
