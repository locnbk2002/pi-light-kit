// The extension wiring of skill self-improve: a session end hands recording to
// a separate process for main and subagent sessions alike, the nudge shows
// once and only to a user, and /self-improve runs the shared commands.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";
import { registerSkillSelfImprove } from "../index.ts";

const require = createRequire(import.meta.url);
const store = require("../self-improve/self-improve-store.cjs");

async function until(condition, label) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (condition()) return;
    await sleep(25);
  }
  assert.fail(`timed out waiting for ${label}`);
}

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
  const appended = [];
  const pi = {
    on: (name, handler) => handlers.set(name, [...(handlers.get(name) || []), handler]),
    registerCommand: (name, spec) => commands.set(name, spec),
    appendEntry: (customType, data) => appended.push({ customType, data }),
  };
  registerSkillSelfImprove(pi, { env: environment });
  const notes = [];
  const session = (id, hasUI = true) => {
    const file = path.join(root, `${id}.jsonl`);
    // The session happens after the skill file was written.
    const stamp = new Date(Date.now() + 60_000).toISOString();
    let previous = null;
    const entry = (message) => {
      const line = JSON.stringify({ type: "message", id: `${id}-${previous}`, parentId: previous, timestamp: stamp, message });
      previous = `${id}-${previous}`;
      return line;
    };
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
  const emit = (name, ctx, event = {}) => {
    const started = Date.now();
    for (const handler of handlers.get(name) || []) handler(event, ctx);
    return Date.now() - started;
  };
  const storedKinds = () => store.readEvents(environment).events.map((event) => event.session_kind);
  return { environment, emit, session, notes, commands, storedKinds, appended, skillFile, project, stateDir: store.statePaths(environment).dir };
}

test("a session end records nothing until enabled, then records and nudges once", async (t) => {
  const fx = fixture(t);
  fx.emit("session_shutdown", fx.session("a"));
  fx.emit("session_start", fx.session("a"));
  await sleep(300);
  assert.equal(fs.existsSync(fx.stateDir), false, "no process and no state while off");

  await fx.commands.get("self-improve").handler("enable", fx.session("cmd"));
  assert.match(fx.notes.pop().text, /is now on/);
  fx.emit("session_shutdown", fx.session("a"));
  fx.emit("session_shutdown", fx.session("b"));
  await until(() => fx.storedKinds().length === 2, "both sessions recorded");
  assert.deepEqual(fx.storedKinds(), ["main", "main"]);

  fx.emit("session_start", fx.session("c", false));
  await sleep(300);
  assert.equal(fx.notes.length, 0, "no nudge without a UI");
  fx.emit("session_start", fx.session("c"));
  fx.emit("session_start", fx.session("d"));
  await until(() => fx.notes.length >= 1, "the nudge");
  await sleep(500);
  assert.equal(fx.notes.length, 1, "two sessions starting together show one nudge");
  assert.match(fx.notes[0].text, /^Skill self-improve: demo-skill has recurring trouble/);

  await fx.commands.get("self-improve").handler("nonsense", fx.session("cmd"));
  assert.equal(fx.notes.pop().level, "error");
});

test("a subagent session records its own events and is never nudged", async (t) => {
  const fx = fixture(t, { PI_SUBAGENT_ID: "child-1" });
  store.writeConsent(true, fx.environment);
  fx.emit("session_shutdown", fx.session("a"));
  fx.emit("session_shutdown", fx.session("b"));
  await until(() => fx.storedKinds().length === 2, "both child sessions recorded");
  assert.deepEqual(fx.storedKinds(), ["subagent", "subagent"]);
  fx.emit("session_start", fx.session("c"));
  await sleep(500);
  assert.equal(fx.notes.length, 0);
});

test("the handlers return at once, even for a large session and a held store lock", async (t) => {
  const fx = fixture(t);
  store.writeConsent(true, fx.environment);
  const ctx = fx.session("big");
  fs.appendFileSync(ctx.sessionManager.getSessionFile(), `${JSON.stringify({ type: "custom", id: "pad", parentId: null, data: "x".repeat(1024 * 1024) })}\n`.repeat(24));
  fs.mkdirSync(fx.stateDir, { recursive: true });
  fs.writeFileSync(path.join(fx.stateDir, ".lock"), "");
  assert.ok(fx.emit("session_shutdown", ctx) < 250, "shutdown does not read the transcript or wait for the lock");
  assert.ok(fx.emit("session_start", ctx) < 250, "start does not screen or wait for the lock");
  fs.rmSync(path.join(fx.stateDir, ".lock"));
});

test("an invoked skill's version is noted in the session once, only while enabled", (t) => {
  const fx = fixture(t);
  const ctx = fx.session("s");
  const read = (file, extra = {}) => fx.emit("tool_result", ctx, { toolName: "read", input: { path: file }, isError: false, ...extra });
  read(fx.skillFile);
  assert.deepEqual(fx.appended, [], "nothing while off");

  store.writeConsent(true, fx.environment);
  read(fx.skillFile);
  read(fx.skillFile);
  read(path.join(fx.project, "README.md"));
  read(path.join(fx.project, "skills", "absent", "SKILL.md"));
  read(fx.skillFile, { isError: true });
  fx.emit("tool_result", ctx, { toolName: "bash", input: { command: `cat ${fx.skillFile}` }, isError: false });
  fx.emit("before_agent_start", ctx, { messageType: "user", prompt: `<skill name="demo" location="${fx.skillFile}">\nbody` });
  fx.emit("before_agent_start", ctx, { messageType: "user", prompt: "hello" });
  fx.emit("before_agent_start", ctx, {});
  assert.equal(fx.appended.length, 1);
  const [{ customType, data }] = fx.appended;
  assert.equal(customType, "pi-kit-skill-digest");
  assert.deepEqual(Object.keys(data), ["path_ref", "digest"]);
  assert.match(data.path_ref, /^skp_[0-9a-f]{16}$/);
  assert.match(data.digest, /^sha256:[0-9a-f]{64}$/);

  fs.writeFileSync(fx.skillFile, "# demo, edited\n");
  read(fx.skillFile);
  assert.equal(fx.appended.length, 2, "a new version is noted again");
  fx.emit("session_start", fx.session("next", false));
  fx.emit("before_agent_start", ctx, { prompt: `<skill name="demo" location="${fx.skillFile}">` });
  assert.equal(fx.appended.length, 3, "a new session notes it afresh");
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
  assert.doesNotThrow(() => fx.emit("tool_result", broken, { toolName: "read", input: null }));
  assert.doesNotThrow(() => fx.emit("tool_result", broken, null));
  assert.doesNotThrow(() => fx.emit("before_agent_start", broken, null));
});
