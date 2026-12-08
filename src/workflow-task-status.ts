import type { WorkflowRunRecord } from "./coding-workflow-types.js";
import type { DeliveryCard } from "./workflow-policy-port.js";

/**
 * Protocol status mapping aligned with MCP Tasks (SEP-2663).
 * Business failures map to `completed` + `mcpIsError: true`; `failed` is
 * reserved for runtime/protocol execution failure rather than business checks.
 */
export function mapRunStatusToMcpTask(status: WorkflowRunRecord["status"]): {
  mcpTaskStatus: DeliveryCard["mcpTaskStatus"];
  mcpIsError: boolean;
} {
  switch (status) {
    case "working":
    case "waiting":
      return { mcpTaskStatus: "working", mcpIsError: false };
    case "input_required":
      return { mcpTaskStatus: "input_required", mcpIsError: false };
    case "completed":
      return { mcpTaskStatus: "completed", mcpIsError: false };
    case "failed":
      return { mcpTaskStatus: "completed", mcpIsError: true };
    case "cancelled":
      return { mcpTaskStatus: "cancelled", mcpIsError: false };
  }
}

