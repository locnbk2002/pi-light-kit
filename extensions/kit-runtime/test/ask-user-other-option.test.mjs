// Choice questions always offer a free-text "Other" entry, like Claude Code's AskUserQuestion.
import test from "node:test";
import assert from "node:assert/strict";
import { executeAskUser, ASK_OTHER_OPTION, HERDR_BLOCKED_CHANNEL } from "../index.ts";

function setup({ select, input }) {
  const calls = [];
  const events = [];
  const ui = { select: async (...args) => { calls.push(["select", ...args]); return select(args[1]); } };
  ui.input = async (...args) => { calls.push(["input", ...args]); return input(); };
  const pi = { events: { emit: (channel, data) => events.push({ channel, active: data.active }) } };
  return { calls, events, pi, ctx: { hasUI: true, mode: "tui", ui } };
}

test("Other is appended after the given choices", async () => {
  const { calls, pi, ctx } = setup({ select: () => "a", input: () => "x" });
  const result = await executeAskUser({ question: "Pick", options: ["a", "b"] }, undefined, ctx, pi);
  assert.deepEqual(calls[0][2], ["a", "b", ASK_OTHER_OPTION]);
  assert.equal(result.content[0].text, "a");
  assert.deepEqual(result.details, { kind: "select", choice: "a" });
  assert.equal(calls.length, 1);
});

test("choosing Other opens free-text input and returns the typed answer", async () => {
  const { calls, events, pi, ctx } = setup({ select: () => ASK_OTHER_OPTION, input: () => "something else" });
  const result = await executeAskUser({ question: "Pick", options: ["a"], placeholder: "type here" }, undefined, ctx, pi);
  assert.deepEqual(calls.map(c => c[0]), ["select", "input"]);
  assert.deepEqual(calls[1].slice(1, 3), ["Pick", "type here"]);
  assert.equal(result.content[0].text, "something else");
  assert.deepEqual(result.details, { kind: "other", answer: "something else" });
  assert.deepEqual(events.map(e => [e.channel, e.active]), [[HERDR_BLOCKED_CHANNEL, true], [HERDR_BLOCKED_CHANNEL, false]]);
});

test("cancelling the Other input cancels the question", async () => {
  const { events, pi, ctx } = setup({ select: () => ASK_OTHER_OPTION, input: () => undefined });
  await assert.rejects(executeAskUser({ question: "Pick", options: ["a"] }, undefined, ctx, pi), /cancelled/);
  assert.deepEqual(events.map(e => e.active), [true, false]);
});

test("model-supplied Other entries are not duplicated", async () => {
  const { calls, pi, ctx } = setup({ select: () => "a", input: () => "x" });
  await executeAskUser({ question: "Pick", options: ["a", "Other", ASK_OTHER_OPTION] }, undefined, ctx, pi);
  assert.deepEqual(calls[0][2], ["a", ASK_OTHER_OPTION]);
});

test("only Other given falls back to a plain free-text question", async () => {
  const { calls, pi, ctx } = setup({ select: () => "a", input: () => "typed" });
  const result = await executeAskUser({ question: "Anything?", options: ["other"] }, undefined, ctx, pi);
  assert.deepEqual(calls.map(c => c[0]), ["input"]);
  assert.deepEqual(result.details, { kind: "input", answer: "typed" });
});
