// The extension wiring of skill self-improve: a session end records events for
// main and subagent sessions alike, the nudge shows once and only to a user,
// and /self-improve runs the shared commands.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { registerSkillSelfImprove } from "../index.ts";

const require = createRequire(import.meta.url);
const store = require("../self-improve/self-improve-store.cjs");

function fixture(t, extraEnvironment = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "self-improve-reg-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, "repo");
  const skillFile = path.join(project, ".pi", "skills", "demo-skill", "SKILL.md");
  fs.mkdirSync(path.dirname(skillFile), { recursive: true });
  fs.mkdirSync(path.join(project, ".git"));
  fs.writeFileSync(skillFile, "# demo\n");
  const environment = { PI_KIT_HOME: path.join(root, "kit"), PI_CODING_AGENT_DIR: path.join(root, "agent"), ...extraEnvironment };
  const handlers = new Map();
  const commands = new Map();
  const pi = {
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) || []), handler]),
    registerCommand: (name, spec) => commands.set(name, spec),
  };
  registerSkillSelfImprove(pi, { env: environment });
  const notes = [];
  const session = (id, hasUI = true) => {
    const file = path.join(root, `${id}.jsonl`);
    const stamp = new Date().toISOString();
    const entry = (message) => JSON.stringify({ type: "message", id: "e", parentId: null, timestamp: stamp, message });
    fs.writeFileSync(file, [
      JSON.stringify({ type: "session", version: 3, id, timestamp: stamp, cwd: project }),
      entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "r", name: "read", arguments: { path: skillFile } }] }),
      entry({ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c", name: "bash", arguments: { command: "make" } }] }),
      entry({ role: "toolResult", toolCallId: "c", toolName: "bash", isError: true, content: [{ type: "text", text: "exit 2" }] }),
      "",
    ].join("\n"));
    return {
      cwd: project, hasUI,
      ui: { notify: (text, level) => notes.push({ text, level }) },
      sessionManager: { getSessionFile: () => file, getSessionId: () => id },
    };
  };
  const emit = (name, ctx) => { for (const handler of handlers.get(name) || []) handler({}, ctx); };
  const storedKinds = () => store.readEvents(environment).events.map((event) => event.session_kind);
  return { environment, emit, session, notes, commands, storedKinds };
}

test("a session end records nothing until enabled, then records and nudges once", async (t) => {
  const fx = fixture(t);
  fx.emit("session_shutdown", fx.session("a"));
  assert.deepEqual(fx.storedKinds(), []);

  await fx.commands.get("self-improve").handler("enable", fx.session("cmd"));
  assert.match(fx.notes.pop().text, /is now on/);
  fx.emit("session_shutdown", fx.session("a"));
  fx.emit("session_shutdown", fx.session("b"));
  assert.deepEqual(fx.storedKinds(), ["main", "main"]);

  fx.emit("session_start", fx.session("c", false));
  assert.equal(fx.notes.length, 0, "no nudge without a UI");
  fx.emit("session_start", fx.session("c"));
  assert.match(fx.notes[0].text, /^Skill self-improve: demo-skill has recurring trouble/);
  fx.emit("session_start", fx.session("d"));
  assert.equal(fx.notes.length, 1, "shown once");

  await fx.commands.get("self-improve").handler("nonsense", fx.session("cmd"));
  assert.equal(fx.notes.pop().level, "error");
});

test("a subagent session records its own events and is never nudged", (t) => {
  const fx = fixture(t, { PI_SUBAGENT_ID: "child-1" });
  store.writeConsent(true, fx.environment);
  fx.emit("session_shutdown", fx.session("a"));
  fx.emit("session_shutdown", fx.session("b"));
  assert.deepEqual(fx.storedKinds(), ["subagent", "subagent"]);
  fx.emit("session_start", fx.session("c"));
  assert.equal(fx.notes.length, 0);
});

test("a broken session manager never throws out of the handlers", (t) => {
  const fx = fixture(t);
  store.writeConsent(true, fx.environment);
  const broken = {
    cwd: "/", hasUI: true,
    ui: { notify() { throw new Error("no ui"); } },
    sessionManager: { getSessionFile() { throw new Error("gone"); }, getSessionId() { throw new Error("gone"); } },
  };
  assert.doesNotThrow(() => fx.emit("session_shutdown", broken));
  assert.doesNotThrow(() => fx.emit("session_start", broken));
});
