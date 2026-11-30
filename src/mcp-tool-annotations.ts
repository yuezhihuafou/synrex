/**
 * Explicit MCP safety annotations shared by every client profile.
 *
 * MCP clients commonly treat omitted hints as conservative defaults. Keep
 * every known Synrex tool's intent explicit at the final registration boundary
 * so Codex, ChatGPT, Claude, Gemini and future clients see the same semantics.
 */
export type McpToolAnnotations = {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
};

const READ_ONLY_TOOLS = new Set([
  "read",
  "semantic_code",
  "show_changes",
  "workflow_status",
  "task_get",
  "task_wait",
  "process_status",
  "open_workspace",
  "open_host",
]);

const INTERNAL_STATE_WRITE_TOOLS = new Set([
  "workflow_open",
  "workflow_checkpoint",
  "task_update",
  "project",
]);

const DESTRUCTIVE_TOOLS = new Set([
  "apply_patch",
  "semantic_edit",
  "task_cancel",
  "exec_command",
  "write_stdin",
  // The mounted-MCP bridge can invoke arbitrary remote tools. It is not a
  // read-only discovery primitive and must never inherit an optimistic default.
  "mcp_mount",
]);

const OPEN_WORLD_TOOLS = new Set(["exec_command", "write_stdin", "mcp_mount"]);

export function explicitToolAnnotations(
  name: string,
  existing: unknown,
): McpToolAnnotations | undefined {
  const annotations: McpToolAnnotations = existing && typeof existing === "object" && !Array.isArray(existing)
    ? { ...(existing as Record<string, unknown>) }
    : {};

  if (READ_ONLY_TOOLS.has(name)) {
    Object.assign(annotations, {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    return annotations;
  }

  if (INTERNAL_STATE_WRITE_TOOLS.has(name)) {
    Object.assign(annotations, {
      readOnlyHint: false,
      destructiveHint: false,
      openWorldHint: false,
    });
    return annotations;
  }

  if (DESTRUCTIVE_TOOLS.has(name)) {
    Object.assign(annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: OPEN_WORLD_TOOLS.has(name),
    });
    return annotations;
  }

  return Object.keys(annotations).length > 0 ? annotations : undefined;
}
