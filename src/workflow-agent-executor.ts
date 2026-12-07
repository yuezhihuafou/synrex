import type { ServerConfig } from "./config.js";
import { createLocalAgentClient, type LocalAgentClient } from "./local-agent-client.js";
import type { AgentExecutionRequest, AgentExecutionResult, AgentExecutorPort } from "./workflow-runtime.js";

/**
 * Subscription-first unified AgentExecutor backed by Synrex's LocalAgentClient
 * (`devspace-agentd`: Codex, Claude Code, Gemini/Antigravity, ACP, Pi, etc.).
 * Tracks liveness via daemon status + event progression + wall budget rather
 * than naive stdout silence.
 */
export class LocalSubagentExecutor implements AgentExecutorPort {
  private readonly client: LocalAgentClient;
  private readonly pollIntervalMs: number;

  constructor(
    config: Pick<ServerConfig, "stateDir" | "configDir">,
    options: { client?: LocalAgentClient; pollIntervalMs?: number } = {},
  ) {
    this.client = options.client ?? createLocalAgentClient(config);
    this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 500);
  }

  async run(request: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const started = await this.client.start({
      target: request.target,
      prompt: request.prompt,
      workspaceRoot: request.workspaceRoot,
      workspaceId: request.workspaceId,
      model: request.model,
      effort: request.effort,
      writeMode: request.writeMode === "read_only" ? "read_only" : "allowed",
    });
    if (started.isErr()) {
      return {
        status: "failed",
        responseText: "",
        error: started.error.message,
      };
    }

    const agentId = started.value.id;
    const scope = { workspaceRoot: request.workspaceRoot, workspaceId: request.workspaceId };
    const deadline = Date.now() + (request.timeoutMs ?? 20 * 60_000);

    while (!request.signal.aborted && Date.now() < deadline) {
      const lookup = await this.client.get(agentId, scope);
      if (lookup.isErr()) {
        return {
          status: "failed",
          agentId,
          responseText: "",
          error: lookup.error.message,
        };
      }
      const record = lookup.value;
      if (record.status === "idle") {
        return {
          status: "completed",
          agentId,
          responseText: record.latestResponse ?? "",
        };
      }
      if (record.status === "error" || record.status === "stopped") {
        return {
          status: "failed",
          agentId,
          responseText: record.latestResponse ?? "",
          error: record.error ?? `Local agent ended with status ${record.status}.`,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(this.pollIntervalMs, Math.max(50, deadline - Date.now()))));
    }

    if (request.signal.aborted) {
      return { status: "failed", agentId, responseText: "", error: "Cancelled by operator." };
    }
    return {
      status: "failed",
      agentId,
      responseText: "",
      error: `Agent ${agentId} (${request.target}) timed out after ${Math.round((request.timeoutMs ?? 20 * 60_000) / 1000)}s.`,
    };
  }
}
