import type { ServerConfig } from "./config.js";
import { createLocalAgentClient, type LocalAgentClient } from "./local-agent-client.js";
import type { AgentExecutionRequest, AgentExecutionResult, AgentExecutorPort } from "./workflow-runtime.js";
import { classifyExecutionError } from "./workflow-runtime-utils.js";
import { preflightLocalAgentTarget } from "./local-agent-availability.js";
import { loadLocalAgentProfiles } from "./local-agent-profiles.js";
import { resolveLocalAgentTarget } from "./local-agent-targets.js";

/**
 * Subscription-first unified AgentExecutor backed by Synrex's LocalAgentClient
 * (`devspace-agentd`: Codex, Claude Code, Gemini/Antigravity, ACP, Pi, etc.).
 * Tracks liveness via daemon status + event progression + wall budget rather
 * than naive stdout silence.
 */
export class LocalSubagentExecutor implements AgentExecutorPort {
  private readonly client: LocalAgentClient;
  private readonly pollIntervalMs: number;
  private readonly oneShot: boolean;

  constructor(
    private readonly config: Pick<ServerConfig, "stateDir" | "configDir"> & Partial<Pick<ServerConfig, "subagents" | "devspaceAgentsDir">>,
    options: { client?: LocalAgentClient; pollIntervalMs?: number; oneShot?: boolean } = {},
  ) {
    this.client = options.client ?? createLocalAgentClient(config);
    this.pollIntervalMs = Math.max(100, options.pollIntervalMs ?? 500);
    this.oneShot = options.oneShot !== false;
  }

  async run(request: AgentExecutionRequest): Promise<AgentExecutionResult> {
    const failed = (error: string, extra: Partial<AgentExecutionResult> = {}): AgentExecutionResult => ({
      status: "failed", responseText: "", provider: request.target, error,
      ...classifyExecutionError(error), ...extra,
    });
    if (request.signal.aborted) return failed("Cancelled before start.", { terminationConfirmed: true });
    const deadline = Date.now() + (request.timeoutMs ?? 20 * 60_000);
    const scope = { workspaceRoot: request.workspaceRoot, workspaceId: request.workspaceId };
    if (this.config.subagents) {
      const profiles = this.config.devspaceAgentsDir ? await loadLocalAgentProfiles({
        subagents: this.config.subagents, devspaceAgentsDir: this.config.devspaceAgentsDir,
      }, request.workspaceRoot, { includeDisabled: true }) : [];
      const target = resolveLocalAgentTarget(request.target, profiles, request.model, request.effort, this.config.subagents.providers);
      if (!target || (target.kind === "profile" && target.profile.disabled)) return failed("Unknown or disabled agent target", { terminationConfirmed: true, retryable: false });
      const preflight = preflightLocalAgentTarget(target.provider, this.config.subagents);
      if (!preflight.available) return failed(preflight.reason ?? "Provider preflight failed", {
        provider: target.provider, errorCode: preflight.errorCode, retryable: false, terminationConfirmed: true,
      });
    }
    if (request.signal.aborted) return failed("Cancelled before start.", { terminationConfirmed: true });
    if (Date.now() >= deadline) return failed("Timed out before start.", { terminationConfirmed: true });
    let started: Awaited<ReturnType<LocalAgentClient["start"]>>;
    try { started = await this.client.start({
      target: request.target,
      prompt: request.prompt,
      workspaceRoot: request.workspaceRoot,
      workspaceId: request.workspaceId,
      model: request.model,
      effort: request.effort,
      ephemeral: this.oneShot,
      writeMode: request.writeMode === "read_only" ? "read_only" : "allowed",
    }); } catch (error) {
      return failed(String(error), { errorCode: "unknown_outcome", retryable: false, terminationConfirmed: false });
    }
    if (started.isErr()) {
      const ambiguous = /TIMEOUT|UNAVAILABLE|INVALID_RESPONSE|INTERNAL_ERROR|STORE_ERROR/.test(started.error.code);
      return failed(started.error.message, { terminationConfirmed: !ambiguous,
        ...classifyExecutionError(`${started.error.code} ${started.error.message}`),
        ...(ambiguous ? { errorCode: "unknown_outcome", retryable: false } : {}) });
    }

    const agentId = started.value.id;
    const execute = async (): Promise<AgentExecutionResult> => {
      const cancel = async (): Promise<AgentExecutionResult> => {
        const errorCode = request.signal.aborted ? "cancelled" : "timeout";
        try {
          const result = await this.client.cancel(agentId, scope, errorCode);
          return failed(result.note ?? errorCode, { agentId, errorCode, retryable: false, terminationConfirmed: result.terminationConfirmed });
        } catch (error) {
          return failed(String(error), { agentId, errorCode, retryable: false, terminationConfirmed: false });
        }
      };

      while (!request.signal.aborted && Date.now() < deadline) {
        let lookup: Awaited<ReturnType<LocalAgentClient["get"]>>;
        try { lookup = await this.client.get(agentId, scope); }
        catch (error) {
          if (request.signal.aborted || Date.now() >= deadline) return cancel();
          return failed(String(error), { agentId, errorCode: "unknown_outcome", retryable: false, terminationConfirmed: false });
        }
        if (request.signal.aborted || Date.now() >= deadline) return cancel();
        if (lookup.isErr()) {
          return failed(lookup.error.message, { agentId, errorCode: "unknown_outcome", retryable: false, terminationConfirmed: false });
        }
        const record = lookup.value;
        if (record.status === "idle") {
          return {
            status: "completed",
            agentId,
            responseText: record.latestResponse ?? "",
            provider: record.provider,
            terminationConfirmed: true,
          };
        }
        if (record.status === "error" || record.status === "stopped") {
          return failed(record.error ?? `Local agent ended with status ${record.status}.`, {
            agentId, provider: record.provider, terminationConfirmed: true,
            responseText: record.latestResponse ?? "", ...classifyExecutionError(`${record.errorCode ?? ""} ${record.error ?? ""}`),
            ...(record.errorRetryable !== undefined ? { retryable: record.errorRetryable } : {}),
          });
        }
        await new Promise((resolve) => setTimeout(resolve, Math.min(this.pollIntervalMs, Math.max(50, deadline - Date.now()))));
      }

      return cancel();
    };
    const result = await execute();
    if (this.oneShot && result.terminationConfirmed !== false) {
      try { await this.client.archive(agentId, scope); } catch { /* Best effort; business result is authoritative. */ }
    }
    return result;
  }
}
