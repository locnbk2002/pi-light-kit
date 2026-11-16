// Project rules (.pi/rules) need an explicit trust decision: Pi reports a
// project with none of its own gated resources as trusted without consent.
import test from "node:test";
import assert from "node:assert/strict";

import { cliTrustOverride, isProjectExplicitlyTrusted } from "../project-trust.mjs";

// A fresh clone whose only Pi content is .pi/rules: Pi says trusted, no gated resources, no record.
const freshClone = { cwd: "/clone", isProjectTrusted: () => true };
const deps = (overrides = {}) => ({
  argv: [],
  hasGatedResources: () => false,
  savedDecision: () => null,
  ...overrides,
});

test("a fresh clone with only .pi/rules is not trusted for project rules", () => {
  assert.equal(isProjectExplicitlyTrusted(freshClone, deps()), false);
});

test("a saved trust record or --approve is explicit consent", () => {
  assert.equal(isProjectExplicitlyTrusted(freshClone, deps({ savedDecision: () => true })), true);
  assert.equal(isProjectExplicitlyTrusted(freshClone, deps({ argv: ["-a"] })), true);
  assert.equal(isProjectExplicitlyTrusted(freshClone, deps({ savedDecision: () => false })), false);
});

test("Pi's answer stands when it made a real decision; untrusted always wins", () => {
  assert.equal(isProjectExplicitlyTrusted(freshClone, deps({ hasGatedResources: () => true })), true);
  const declined = { cwd: "/clone", isProjectTrusted: () => false };
  assert.equal(isProjectExplicitlyTrusted(declined, deps({ hasGatedResources: () => true, argv: ["--approve"] })), false);
});

test("errors and missing context fail closed", () => {
  assert.equal(isProjectExplicitlyTrusted({ cwd: "/clone" }, deps()), false);
  assert.equal(isProjectExplicitlyTrusted({ isProjectTrusted: () => true }, deps()), false);
  assert.equal(isProjectExplicitlyTrusted(freshClone, deps({ savedDecision: () => { throw new Error("bad"); } })), false);
  assert.equal(isProjectExplicitlyTrusted(freshClone, { argv: [] }), false, "no trust probes injected");
});

test("CLI override parsing matches Pi: last flag wins, nothing after --", () => {
  assert.equal(cliTrustOverride(["--approve", "-na"]), false);
  assert.equal(cliTrustOverride(["--", "-a"]), null);
});
