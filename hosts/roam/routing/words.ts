// The names and habits of Pi Roam for the shared texts of the workflow (core/routing). What they say about models points
// to the model list, which names the reviewer for the running model.
import type { HostWords } from '../../../core/routing/texts.ts';
import { ROUTE_TOOL } from './contract.ts';

/** The plugin's tool, and Pi Roam's own where that plugin is off. */
const ASK = '`locbt__ask_user__ask` or `pi__things__workspace__ask`';

export const ROAM_WORDS: HostWords = {
  routeTool: `\`${ROUTE_TOOL}\``,
  addOn: 'plugin',
  askTool: `a question asked with ${ASK}`,
  askAnswers: `answers to questions asked with ${ASK}`,
  askAnswer: 'an answer to your question',
  answer: 'answer to a question',
  askPlace: `a resolved answer to a question you asked with ${ASK}`,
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
  browserRoute: 'When the user asked for what a call does, make it and do not ask in words first: one that needs approval asks a person by itself. When they did not, ask first: where approvals are automatic nobody sees the call.',
  highRiskHere: ' Here such a call asks the owner by itself, whatever was allowed before, unless approvals are automatic: then only you hold it back.',
  answerHighRisk: 'but the call of a high-risk action still asks the owner by itself',
  compaction: "Compaction does not end it: Pi's own compaction summary of this session carries it forward when it keeps the user's words, the action, its target and any conditions.",
  standingHighRisk: 'It covers no high-risk action here: the call of each one asks the owner, also when their words named it.',
  ownership: `## In Pi Roam

Route with \`return await tools.${ROUTE_TOOL}({ intent, requestId, requestQuote, scope })\` in a \`codemode\` script. \`requestId\` stands in the section \`<locbt-request>\`, and \`requestQuote\` is the person's whole message, character by character, without the \`<sender>\` line before it.

One call goes without the owner's approval: the one that the owner's message names, when the message is nothing but that action with its target ("push feat/login to origin", "squash and merge PR 12", or the exact command). It has to be the message that started this run, with nothing after it. Route it as implement, then run the plain command yourself in the session's folder, without \`cd\`, \`&&\` or options the message does not name: \`git push origin feat/login\`, \`gh pr merge 12 --squash\`. A subagent's call, a second one and one in a later run ask. So may this one; then wait for the answer.

The kit's guards and its questions to people are enforced on every call and stand above this text: what they refuse stays refused, whatever was allowed.`,
};
