// ask_user marks the herdr pane blocked while its dialog waits, and always clears it.
import test from "node:test";
import assert from "node:assert/strict";
import { executeAskUser, HERDR_BLOCKED_CHANNEL } from "../index.ts";

function fixture(ui) {
  const events = [];
  const pi = { events: { emit: (channel, data) => events.push({ channel, data, at: ui.calls.length }) } };
  const ctx = { hasUI: true, mode: "tui", ui };
  return { events, pi, ctx };
}

function fakeUi({ select, input }) {
  const ui = { calls: [] };
  ui.select = async (...args) => { ui.calls.push(["select", ...args]); return select(); };
  ui.input = async (...args) => { ui.calls.push(["input", ...args]); return input(); };
  return ui;
}

test("select dialog is wrapped by one blocked/unblocked pair", async () => {
  const ui = fakeUi({ select: () => "yes", input: () => "x" });
  const { events, pi, ctx } = fixture(ui);
  const result = await executeAskUser({ question: "Deploy now?", options: ["yes", "no"] }, undefined, ctx, pi);
  assert.equal(result.content[0].text, "yes");
  assert.deepEqual(events.map(e => [e.channel, e.data.active, e.at]), [
    [HERDR_BLOCKED_CHANNEL, true, 0],
    [HERDR_BLOCKED_CHANNEL, false, 1],
  ]);
  assert.equal(events[0].data.label, "Question: Deploy now?");
});

test("input dialog clears blocked state even when the user cancels", async () => {
  const ui = fakeUi({ select: () => "x", input: () => undefined });
  const { events, pi, ctx } = fixture(ui);
  await assert.rejects(executeAskUser({ question: "Name?" }, undefined, ctx, pi), /cancelled/);
  assert.deepEqual(events.map(e => e.data.active), [true, false]);
});

test("dialog errors still clear blocked state", async () => {
  const ui = fakeUi({ select: () => { throw new Error("aborted"); }, input: () => "x" });
  const { events, pi, ctx } = fixture(ui);
  await assert.rejects(executeAskUser({ question: "Pick", options: ["a"] }, undefined, ctx, pi), /aborted/);
  assert.deepEqual(events.map(e => e.data.active), [true, false]);
});

test("long labels are truncated and a missing event bus is tolerated", async () => {
  const ui = fakeUi({ select: () => "a", input: () => "x" });
  const { events, pi, ctx } = fixture(ui);
  await executeAskUser({ question: "q".repeat(500), options: ["a"] }, undefined, ctx, pi);
  assert.ok(events[0].data.label.length <= 120);
  await executeAskUser({ question: "ok?", options: ["a"] }, undefined, ctx, undefined);
});
