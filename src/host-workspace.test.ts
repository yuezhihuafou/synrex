import assert from "node:assert/strict";
import { test } from "node:test";
import { hostWorkspaceResult, selectAdvertisedHostRoot } from "./host-workspace.js";

test("host workspace chooses existing owner grants only", () => {
  const roots = ["/approved/work", "/approved/apps"];
  assert.equal(selectAdvertisedHostRoot(roots), roots[0]);
  assert.equal(selectAdvertisedHostRoot(roots, roots[1]), roots[1]);
  assert.throws(() => selectAdvertisedHostRoot(roots, "/unapproved"), /not an owner-authorized/);
  assert.throws(() => selectAdvertisedHostRoot(roots, "/approved/work/../private"), /not an owner-authorized/);
  assert.throws(() => selectAdvertisedHostRoot([]), /No owner-authorized/);
});

test("host response returns selection scope, not privileges or project context", () => {
  const result = hostWorkspaceResult("ws_test", "/approved/apps", ["/approved/work", "/approved/apps"]);
  assert.equal(result.structuredContent.scope, "host");
  assert.equal(result.structuredContent.shellSandboxed, false);
  assert.deepEqual(result.structuredContent.allowedRoots, ["/approved/work", "/approved/apps"]);
  assert.ok(!("agentsFiles" in result.structuredContent));
  assert.ok(!("resumableWorkflows" in result.structuredContent));
});
