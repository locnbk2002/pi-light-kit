// A package.json that is not valid JSON, for example during a merge, must not keep the guards from starting: every
// call would be refused, also the ones that repair the file. The guards still judge from the project's folder.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentKitHookBridge } from "../index.ts";

const guard = (id) => ({ id, command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/hooks/${id}`], failureMode: "closed" });
const GROUPS = [{ matcher: ["read", "bash"], handlers: [guard("privacy-block.cjs"), guard("scout-block.cjs")] }];
const CONFLICT = '{\n<<<<<<< HEAD\n  "name": "ours"\n=======\n  "name": "theirs"\n>>>>>>> other\n}\n';

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-broken-package-"));
  const before = { HOME: process.env.HOME, PI_KIT_HOOK_LOG_DIR: process.env.PI_KIT_HOOK_LOG_DIR };
  t.after(() => {
    for (const [name, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  process.env.HOME = path.join(dir, "home");
  process.env.PI_KIT_HOOK_LOG_DIR = path.join(dir, "logs");
  const project = path.join(dir, "project");
  for (const folder of [process.env.HOME, project]) fs.mkdirSync(folder);
  fs.writeFileSync(path.join(project, "package.json"), CONFLICT);
  const handlers = [];
  createAgentKitHookBridge(
    { on: (name, fn) => { if (name === "tool_call") handlers.push(fn); }, sendMessage: () => {} },
    { config: { version: 1, hooks: { PreToolUse: GROUPS } }, rulesDir: path.join(dir, "no-rules") },
  );
  const call = async (toolName, input, cwd = project) => {
    const ctx = { cwd, sessionManager: { getSessionId: () => "broken-package-test" }, isProjectTrusted: () => false };
    let result;
    for (const fn of handlers) result = (await fn({ toolName, toolCallId: "call", input }, ctx)) ?? result;
    return result;
  };
  return { call, project };
}

test("the guards let harmless calls through while package.json is broken", async (t) => {
  const { call } = setup(t);
  assert.equal(await call("read", { path: "package.json" }), undefined);
  assert.equal(await call("bash", { command: "git status" }), undefined);
});

test("the guards still refuse what they refuse otherwise, from the project's folder", async (t) => {
  const { call, project } = setup(t);
  const outcome = await call("read", { path: ".env" });
  assert.equal(outcome?.block, true);
  assert.doesNotMatch(outcome.reason, /failed closed/);
  // The guard names the file in full: that is where it believes it works.
  assert.ok(outcome.reason.includes(path.join(fs.realpathSync(project), ".env")), outcome.reason);
});

test("a folder that is gone still refuses the call", async (t) => {
  const { call, project } = setup(t);
  const outcome = await call("bash", { command: "git status" }, path.join(project, "gone"));
  assert.equal(outcome?.block, true);
  assert.match(outcome.reason, /failed closed/);
});
