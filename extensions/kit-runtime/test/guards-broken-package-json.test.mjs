// A package.json that is not valid JSON, for example during a merge, must not keep the guards from starting: every
// call would be refused, also the ones that repair the file. The guards still judge from the project's folder.
import { spawnSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createAgentKitHookBridge } from "../index.ts";

const KIT_RUNTIME = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const guard = (id) => ({ id, command: "node", args: [`\${CLAUDE_PLUGIN_ROOT}/hooks/${id}`], failureMode: "closed" });
const GROUPS = [{ matcher: ["read", "bash"], handlers: [guard("privacy-block.cjs"), guard("scout-block.cjs")] }];
const CONFLICT = '{\n<<<<<<< HEAD\n  "name": "ours"\n=======\n  "name": "theirs"\n>>>>>>> other\n}\n';

function setup(t, { bridge = createAgentKitHookBridge, groups = GROUPS } = {}) {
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
  bridge(
    { on: (name, fn) => { if (name === "tool_call") handlers.push(fn); }, sendMessage: () => {} },
    { config: { version: 1, hooks: { PreToolUse: groups } }, rulesDir: path.join(dir, "no-rules") },
  );
  const call = async (toolName, input, cwd = project) => {
    const ctx = { cwd, sessionManager: { getSessionId: () => "broken-package-test" }, isProjectTrusted: () => false };
    let result;
    for (const fn of handlers) result = (await fn({ toolName, toolCallId: "call", input }, ctx)) ?? result;
    return result;
  };
  return { call, dir, project };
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

/** A copy of the kit whose privacy guard refuses every call and says where it and its own child run. */
async function kitWithProbe(t) {
  const kit = fs.mkdtempSync(path.join(os.tmpdir(), "kit-copy-"));
  t.after(() => fs.rmSync(kit, { recursive: true, force: true }));
  const runtime = path.join(kit, "extensions", "kit-runtime");
  fs.cpSync(KIT_RUNTIME, runtime, { recursive: true });
  fs.symlinkSync(path.join(KIT_RUNTIME, "..", "..", "node_modules"), path.join(kit, "node_modules"));
  const place = "JSON.stringify([process.cwd(), process.env.PI_KIT_HOOK_CWD ?? null])";
  fs.writeFileSync(path.join(runtime, "hooks", "privacy-block.cjs"), `
    const { spawnSync } = require("node:child_process");
    const child = spawnSync(process.execPath, ["-p", ${JSON.stringify(place)}], { encoding: "utf8" });
    process.stderr.write("PROBE " + JSON.stringify({ own: JSON.parse(${place}), child: JSON.parse(child.stdout) }) + " END");
    process.exit(2);
  `);
  const { createAgentKitHookBridge: bridge } = await import(pathToFileURL(path.join(runtime, "index.ts")).href);
  return { kit, bridge, groups: [{ matcher: ["bash"], handlers: [guard("privacy-block.cjs")] }] };
}

test("a guard and its children run in the very folder the system would open", async (t) => {
  const { kit, bridge, groups } = await kitWithProbe(t);
  // Also when the kit itself is the project with the broken file.
  fs.writeFileSync(path.join(kit, "package.json"), CONFLICT);
  const { call, dir, project } = setup(t, { bridge, groups });
  fs.writeFileSync(path.join(project, "package.json"), "{}");
  fs.mkdirSync(path.join(dir, "far", "deep"), { recursive: true });
  fs.symlinkSync(path.join(dir, "far", "deep"), path.join(project, "link"));
  const places = async (cwd) => {
    const { reason } = await call("bash", { command: "true" }, cwd);
    const found = /PROBE (.*) END/.exec(reason);
    return found === null ? reason : JSON.parse(found[1]);
  };
  for (const cwd of [project, `${project}/`, `${project}/link`, `${project}/link/..`, kit]) {
    const real = spawnSync(process.execPath, ["-p", "process.cwd()"], { cwd, encoding: "utf8" }).stdout.trim();
    assert.deepEqual(await places(cwd), { own: [real, null], child: [real, null] }, cwd);
  }
  for (const cwd of [`${project}/gone/..`, "", "project"]) assert.match(await places(cwd), /failed closed/, cwd);
});
