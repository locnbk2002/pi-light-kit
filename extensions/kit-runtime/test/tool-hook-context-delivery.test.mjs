// Tool-hook context must reach the model on tool results. A steering message
// per call made Pi run one extra model turn for every parallel write.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentKitHookBridge } from "../index.ts";

const NAMING = {
  matcher: ["write"],
  handlers: [{
    id: "descriptive-name.cjs", command: "node",
    args: ["${CLAUDE_PLUGIN_ROOT}/hooks/descriptive-name.cjs"], failureMode: "open",
  }],
};
const RULES = { "ak-engineer-ts.md": "---\npaths:\n  - \"src/**\"\n---\nRULE BODY\n" };

function setup(t, { groups = [NAMING], rules = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kit-context-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rulesDir = path.join(dir, "rules");
  fs.mkdirSync(rulesDir);
  for (const [name, body] of Object.entries(rules)) fs.writeFileSync(path.join(rulesDir, name), body);
  const handlers = new Map();
  const sent = [];
  const pi = {
    on: (name, fn) => handlers.set(name, [...(handlers.get(name) || []), fn]),
    sendMessage: (...args) => sent.push(args),
  };
  createAgentKitHookBridge(pi, { config: { version: 1, hooks: { PreToolUse: groups } }, rulesDir });
  const ctx = { cwd: dir, sessionManager: { getSessionId: () => "context-test" }, isProjectTrusted: () => false };
  const emit = async (name, event = {}) => {
    let result;
    for (const fn of handlers.get(name) || []) result = (await fn(event, ctx)) ?? result;
    return result;
  };
  const call = (id, file, extra = {}) => emit("tool_call", { toolName: "write", toolCallId: id, input: { path: file, content: "x" }, ...extra });
  const finish = (id, toolName = "write", extra = {}) => emit("tool_result", {
    toolName, toolCallId: id, input: {}, content: [{ type: "text", text: "ok" }], details: {}, isError: false, ...extra,
  });
  return { call, finish, emit, sent };
}
const text = (result) => (result?.content || []).map((part) => part.text).join("\n");
const count = (value) => value.split("File naming guidance").length - 1;

test("parallel writes get the guidance once, on a tool result, with no steering message", async (t) => {
  const { call, finish, emit, sent } = setup(t);
  const ids = Array.from({ length: 9 }, (_, i) => `w${i}`);
  for (const id of ids) assert.equal(await call(id, `src/${id}.ts`), undefined);
  const results = await Promise.all(ids.map((id) => finish(id)));
  assert.equal(count(results.map(text).join("\n")), 1);
  assert.deepEqual(sent, []);
  await emit("turn_end");
  await call("next", "src/next.ts");
  assert.equal(count(text(await finish("next"))), 1, "a later turn gets it again");
});

test("Markdown and plain text writes get no naming guidance", async (t) => {
  const { call, finish } = setup(t);
  for (const file of ["plan.md", "NOTES.TXT"]) {
    await call(file, file);
    assert.equal(await finish(file), undefined);
  }
});

test("a nested call leaves its own result alone and reports on the parent call", async (t) => {
  const { call, finish } = setup(t);
  await call("child", "a.ts", { parentToolCallId: "script" });
  assert.equal(await finish("child", "write", { parentToolCallId: "script", structuredContent: { ok: 1 } }), undefined);
  const parent = await finish("script", "codemode", { structuredContent: { value: 2 } });
  assert.equal(count(text(parent)), 1);
  assert.deepEqual(parent.structuredContent, { value: 2 });
});

test("a blocked call carries its hook context in the block reason", async (t) => {
  const { call, sent } = setup(t, { rules: RULES });
  const outcome = await call("b1", "src/a.ts");
  assert.equal(outcome?.block, true);
  assert.equal(count(outcome.reason), 1);
  assert.match(outcome.reason, /RULE BODY/);
  assert.deepEqual(sent, []);
});

test("a scoped rule arrives in the block reason and the retry next turn passes", async (t) => {
  const { call, emit, sent } = setup(t, { groups: [], rules: RULES });
  const first = await call("r1", "src/a.ts");
  assert.equal(first?.block, true);
  assert.match(first.reason, /RULE BODY/);
  const sibling = await call("r2", "src/b.ts");
  assert.equal(sibling.block, true, "the model has not read the rule yet");
  assert.doesNotMatch(sibling.reason, /RULE BODY/);
  await emit("turn_end");
  assert.equal(await call("r3", "src/a.ts"), undefined);
  await emit("session_compact");
  assert.equal((await call("r4", "src/a.ts")).block, true, "compaction removes the rule from context");
  assert.deepEqual(sent, []);
});
