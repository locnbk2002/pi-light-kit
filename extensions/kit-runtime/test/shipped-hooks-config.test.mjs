// The shipped hooks.json must pass the bridge's own validation. A handler
// registered there but missing from EVENT_POLICY makes the bridge reject the
// whole config, and the kit then blocks every read, write, edit and bash call.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { validateConfig } from "../index.ts";

const HOOKS_JSON = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks.json");

test("shipped hooks.json passes validation with required security coverage", () => {
  const config = JSON.parse(fs.readFileSync(HOOKS_JSON, "utf8"));
  assert.doesNotThrow(() => validateConfig(config, true));
});
