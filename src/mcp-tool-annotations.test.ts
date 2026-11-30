import assert from "node:assert/strict";
import test from "node:test";
import { explicitToolAnnotations } from "./mcp-tool-annotations.js";

test("all client profiles receive explicit read-only and internal-write hints", () => {
  const readOnly = ["read", "semantic_code", "show_changes", "workflow_status", "task_get", "task_wait", "process_status", "open_workspace", "open_host"];
  for (const name of readOnly) {
    assert.deepEqual(explicitToolAnnotations(name, { readOnlyHint: false, destructiveHint: true }), {
      readOnlyHint: true, destructiveHint: false, openWorldHint: false,
    }, name);
  }
  const internal = ["workflow_open", "workflow_checkpoint", "task_update", "project"];
  for (const name of internal) {
    assert.deepEqual(explicitToolAnnotations(name, { readOnlyHint: true }), {
      readOnlyHint: false, destructiveHint: false, openWorldHint: false,
    }, name);
  }
});

test("mutating and external tools keep explicit high-risk annotations", () => {
  for (const name of ["apply_patch", "semantic_edit", "task_cancel"]) {
    assert.deepEqual(explicitToolAnnotations(name, {}), {
      readOnlyHint: false, destructiveHint: true, openWorldHint: false,
    }, name);
  }
  for (const name of ["exec_command", "write_stdin", "mcp_mount"]) {
    assert.deepEqual(explicitToolAnnotations(name, {}), {
      readOnlyHint: false, destructiveHint: true, openWorldHint: true,
    }, name);
  }
});

test("unknown tools retain their existing annotations without inventing policy", () => {
  assert.deepEqual(explicitToolAnnotations("custom_tool", { title: "Custom" }), { title: "Custom" });
  assert.equal(explicitToolAnnotations("custom_tool", undefined), undefined);
});
