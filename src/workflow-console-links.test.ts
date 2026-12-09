import assert from "node:assert/strict";
import test from "node:test";
import { workflowConsoleUrl, parseWorkflowConsoleSelection } from "./workflow-console-links.js";

test("Console links accept only trusted http origins and opaque IDs", () => {
  const id = "wfr_" + "a".repeat(24);
  assert.equal(workflowConsoleUrl("https://owner.test/base?token=secret#fragment", id), "https://owner.test/console?run=" + id);
  assert.equal(workflowConsoleUrl("http://localhost:7676", "cnc_" + "b".repeat(24)), "http://localhost:7676/console?council=cnc_" + "b".repeat(24));
  for (const url of ["javascript:alert(1)", "file:///etc", "https://user:secret@owner.test", "//evil.test"]) assert.throws(() => workflowConsoleUrl(url, id));
  for (const value of ["wfr_bad", id + "&approve=1", "../path", "cnc_" + "A".repeat(24)]) assert.throws(() => workflowConsoleUrl("https://owner.test", value));
});

test("Deep link selection is read-only and validates duplicates and ID types", () => {
  const id = "wfr_" + "a".repeat(24);
  assert.deepEqual(parseWorkflowConsoleSelection("?run=" + id), { id });
  assert.deepEqual(parseWorkflowConsoleSelection("?other=1"), {});
  for (const search of ["?run=no", "?council=" + id, "?run=" + id + "&run=" + id, "?run=" + id + "&council=x"]) assert.ok(parseWorkflowConsoleSelection(search).error);
});
