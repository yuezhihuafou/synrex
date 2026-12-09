import { execFileSync } from "node:child_process";
import type { ServerConfig } from "../config.js";
import type { WorkflowRuntime } from "../workflow-runtime.js";
import type { DeliveryContext } from "./worktree-delivery.js";
import { inspectWorktreeLifecycle, listWorktreeLifecycle, hasActiveDurableTaskMarker } from "../workspace-lifecycle.js";
import { verificationFingerprint } from "../coding-workflows.js";
import { createLocalAgentClient } from "../local-agent-client.js";
import { createWorkspaceStoreResult, closeWorkspaceStoreResult } from "../workspace-store.js";
export function workflowDeliveryContext(config: ServerConfig, runtime: WorkflowRuntime, runId: string): DeliveryContext {
    if (!runtime) throw Error("WorkflowRuntime unavailable");
    const { run, continuity } = runtime.getRunStatus(runId);
    const row = listWorktreeLifecycle(config.stateDir).find(r => r.workspaceId === run.workspaceId && r.path === run.workspaceRoot);
    if (!row?.sourceRoot || !config.worktreeRoot) throw Error("Registered isolated workspace required");
    const fingerprint = verificationFingerprint(run.workspaceRoot, ["."]);
    if (!fingerprint) throw Error("Verification fingerprint unavailable");
    return {
      stateDir: config.stateDir, runId, workspaceId: row.workspaceId,
      sourceRoot: row.sourceRoot, worktreeRoot: row.path, managedRoot: config.worktreeRoot,
      allowedRoots: config.allowedRoots, verificationFingerprint: fingerprint,
      targetRef: execFileSync("git", ["-C", row.sourceRoot, "symbolic-ref", "HEAD"], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim(),
      approved: run.status === "completed" && continuity.status === "satisfied" && run.steps.some(step => step.kind === "approval" && step.governanceTier === "L2"
        && run.stepOutcomes.some(out => out.stepId === step.id && out.status === "completed" && out.approval?.actorSource === "human_console" && out.approval.decision === "approve"
          && out.approval.candidateBinding === fingerprint)),
      activityBlockers: async () => {
        const blockers: string[] = [];
        const current = runtime.getRunStatus(runId).run;
        if (!["completed", "failed", "cancelled"].includes(current.status)) blockers.push("Workflow active or unknown");
        const detail = await inspectWorktreeLifecycle(config.stateDir, row.workspaceId);
        if (!detail || detail.leases > 0 || detail.status === "active" || detail.status === "protected") blockers.push("Active lease/workflow or unknown workspace ownership");
        if (!detail || detail.processScan !== "best_effort" || detail.processes.length) blockers.push("Active process or unknown process state");
        if (hasActiveDurableTaskMarker(row.path)) blockers.push("Active durable task");
        try {
          const agents = await createLocalAgentClient(config).list({ workspaceRoot: row.path, workspaceId: row.workspaceId }, { existingOnly: true });
          if (agents.isErr() || agents.value.some(a => !["idle", "stopped", "error"].includes(a.status))) blockers.push("Active agent or unknown agent state");
        } catch { blockers.push("Unknown agent state"); }
        return blockers;
      },
      markCleaned: () => {
        const store = createWorkspaceStoreResult(config.stateDir).unwrap();
        try { store.markSessionPruned(row.workspaceId).unwrap(); }
        finally { closeWorkspaceStoreResult(store).unwrap(); }
      },
      claimCleanup: () => {
        const store = createWorkspaceStoreResult(config.stateDir).unwrap();
        try {
          if (!store.claimStaleForGc(row.workspaceId, row.lastUsedAt).unwrap()) throw Error("Workspace changed before cleanup claim");
        } catch (error) { closeWorkspaceStoreResult(store).unwrap(); throw error; }
        return () => {
          try { store.releaseGcClaim(row.workspaceId).unwrap(); }
          finally { closeWorkspaceStoreResult(store).unwrap(); }
        };
      },
    };
}

