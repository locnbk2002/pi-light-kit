// The shipped hooks.json must pass the bridge's own validation. A handler
// registered there but missing from EVENT_POLICY makes the bridge reject the
// whole config, and the kit then blocks every read, write, edit and bash call.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../index.ts";

const KIT_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOOKS_JSON = path.join(KIT_DIR, "hooks.json");

test("shipped hooks.json passes validation with required security coverage", () => {
  const config = JSON.parse(fs.readFileSync(HOOKS_JSON, "utf8"));
  assert.doesNotThrow(() => validateConfig(config, true));
});

// A repeated handler key in an object literal silently keeps only the last
// entry, so a later edit to one copy could be overridden by the other.
test("EVENT_POLICY lists each handler at most once per event", () => {
  const source = fs.readFileSync(path.join(KIT_DIR, "index.ts"), "utf8");
  const block = /export const EVENT_POLICY = Object\.freeze\(\{([\s\S]*?)\n\}\);/.exec(source);
  assert.ok(block, "EVENT_POLICY block not found");
  for (const [, event, body] of block[1].matchAll(/(\w+): Object\.freeze\(\{([\s\S]*?)\}\),/g)) {
    const ids = [...body.matchAll(/^\s*"([^"]+)":/gm)].map((m) => m[1]);
    assert.ok(ids.length > 0, `${event} has no handlers`);
    assert.deepEqual(ids, [...new Set(ids)], `${event} repeats a handler`);
  }
});
