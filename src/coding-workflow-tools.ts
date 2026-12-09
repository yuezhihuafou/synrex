import { execFileSync } from "node:child_process";
import * as z from "zod/v4";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";
import type { WorkspaceRegistry } from "./workspaces.js";
import { withCodingWorkflowStore, type CodingWorkflowCheckpoint, type CodingWorkflow, type WorkflowExecutionEvidence } from "./coding-workflows.js";
import type { DurableTaskManager } from "./durable-tasks.js";
import type { ProcessSessionManager } from "./process-sessions.js";
import type { WorkflowRuntime } from "./workflow-runtime.js";
import type { DesignCouncilRunner } from "./design-council.js";
import { LearningStore } from "./learning-store.js";
import { buildCodingWorkflowHandoff, type WorkflowAgentEvidence } from "./coding-workflow-handoff.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentEvidenceStore } from "./local-agent-evidence.js";
import type { ProjectMemoryPort } from "./project-memory-port.js";
import { DisabledProjectMemoryPort } from "./project-memory-port.js";
import { textBlock } from "./tool-surfaces/shared.js";
import { workspaceIdDescription } from "./tool-surfaces/types.js";
import { workflowHandoffText } from "./workflow-handoff.js";
import { withWorkspaceLifecycleLock } from "./workspace-lifecycle-lock.js";
import { assessGoal, continuityHint } from "./goal-continuity.js";
import { conversationScopeIdFromRequestMeta } from "./request-meta.js";
import { WORKSPACE_APP_URI } from "./tool-surfaces/types.js";
import type { ServerConfig } from "./config.js";
import { workflowConsoleUrl } from "./workflow-console-links.js";
import { dispatchCouncil, freezeCouncilPreset } from "./workflow-dispatch.js";
import { workflowDeliveryContext } from "./delivery/workflow-delivery-context.js";
import { previewDelivery, exportDeliveryPatch } from "./delivery/worktree-delivery.js";
import { resolveWorkflowPreset, composePresetRun } from "./workflow-presets.js";

const workflowId = z.string().regex(/^wf_[a-f0-9]{24}$/);
const shortText = z.string().trim().min(1).max(4000);
const items = z.array(z.string().trim().min(1).max(2000)).max(40);

/** Reconcile only when a user explicitly opens/inspects a workflow, never
 * during ordinary command execution. Historical receipts remain immutable;
 * returned live evidence takes precedence without replaying a command.
 */
export async function liveWorkflowEvidence(input: {
  stateDir: string;
  workflow: CodingWorkflow;
  workspaceRoot: string;
  workspaceId: string;
  durableTasks?: Pick<DurableTaskManager, "get" | "available">;
  processSessions?: Pick<ProcessSessionManager, "status">;
}): Promise<WorkflowExecutionEvidence[]> {
  const records = withCodingWorkflowStore(input.stateDir, store =>
    store.evidence(input.workflow.workflowId, input.workspaceRoot));
  const unresolved = records.filter(e =>
    ["working", "running", "input_required", "unknown"].includes(e.status) &&
    ((e.taskId && input.durableTasks?.available) ||
      (e.sessionId !== undefined && input.processSessions)));
  const latest = unresolved.slice(0, 32);
  if (latest.length === 0) return records;
  const statuses = await Promise.all(latest.map(async evidence => {
    try {
      if (evidence.taskId && input.durableTasks?.available) {
        const view = await input.durableTasks.get(input.workspaceRoot, evidence.taskId,
          { acknowledge: false });
        if (evidence.runId && view.runId !== evidence.runId) throw new Error("Task handle run mismatch");
        const status: WorkflowExecutionEvidence["status"] =
          view.status === "working" ? "running"
            : view.status === "input_required" ? "input_required"
              : view.status === "cancelled" ? "cancelled"
                : view.status === "completed" && view.result?.exitCode === 0 && !view.result?.isError
                  ? "completed" : view.status === "failed" || view.status === "completed"
                    ? "failed" : "unknown";
        return { ...evidence, status, exitCode: view.result?.exitCode ?? undefined };
      }
      if (evidence.sessionId !== undefined && input.processSessions) {
        const view = input.processSessions.status(input.workspaceId, evidence.sessionId);
        if (evidence.runId && view.runId !== evidence.runId) throw new Error("Process session run mismatch");
        return { ...evidence, status: view.running ? "running" as const
          : view.exitCode === 0 ? "completed" as const
            : view.exitCode !== undefined || view.signal ? "failed" as const : "unknown" as const,
          exitCode: view.exitCode };
      }
    } catch { // Missing/expired receipts cannot be promoted to success.
      return { ...evidence, status: "unknown" as const };
    }
    return evidence;
  }));
  const updates = new Map(statuses.map(e => [e.eventId, e]));
  return records.map(e => updates.get(e.eventId) ?? e);
}

function gitSnapshot(root: string): Pick<CodingWorkflowCheckpoint, "gitHead" | "gitStatus"> {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], {
    encoding: "utf8", timeout: 3000, maxBuffer: 128 * 1024, stdio: ["ignore", "pipe", "ignore"],
  }).trim();
  try {
    const gitHead = git("rev-parse", "--verify", "HEAD");
    const status = git("status", "--porcelain=v1", "--untracked-files=normal");
    return { gitHead, gitStatus: status.slice(0, 12000) };
  } catch {
    // Non-Git workspaces can still use durable coding workflows.
    return {};
  }
}

const openInput = {
  workspaceId: z.string().optional().describe("Required to create; omit when resuming by workflowId."),
  requestKey: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).optional()
    .describe("Idempotency key for workflow creation retries."),
  workflowId: workflowId.optional().describe("Resume an existing workflow."),
  title: shortText.optional().describe("Short title for a new workflow."),
  goal: shortText.optional().describe("Goal for a new workflow."),
  acceptanceCriteria: items.optional().describe("Observable completion criteria."),
  constraints: items.optional().describe("Constraints and non-goals."),
  leaseAction: z.enum(["acquire", "renew", "release"]).optional(),
  leaseId: z.string().regex(/^wl_[a-f0-9]{32}$/).optional(),
};

export function registerCodingWorkflowTools(input: {
  config?: ServerConfig;
  server: McpRegistrationTarget;
  workspaces: WorkspaceRegistry;
  stateDir: string;
  durableTasks?: Pick<DurableTaskManager, "get" | "available">;
  processSessions?: Pick<ProcessSessionManager, "status">;
  workflowRuntime?: WorkflowRuntime;
  councilRunner?: DesignCouncilRunner;
  nodeAlias?: string;
  memory?: ProjectMemoryPort;
  uiEnabled?: boolean;
}): void {
  const { server, workspaces, stateDir } = input;
  const consoleUrl = (id: string) => input.config ? workflowConsoleUrl(input.config.publicBaseUrl, id) : undefined;
  const memory = input.memory ?? new DisabledProjectMemoryPort();
  const uiMeta = input.uiEnabled ? { _meta: {
    ui: { resourceUri: WORKSPACE_APP_URI, visibility: ["model"] },
  } } : {};

  server.registerTool("workflow_open", {
    title: "Open coding workflow",
    description: "Create or resume a workflow. Resume by workflowId alone across chats; optional leaseAction protects active worktrees.",
    inputSchema: openInput,
    ...uiMeta,
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, async ({ workspaceId, workflowId: requestedId, requestKey, title, goal, acceptanceCriteria, constraints, leaseAction, leaseId }, extra) => {
    if (leaseAction) {
      if (!workspaceId || requestedId || goal || title || acceptanceCriteria || constraints || requestKey) {
        throw new Error("Lease operation requires workspaceId and leaseAction only (plus leaseId for renew/release)");
      }
      const result = await withWorkspaceLifecycleLock(stateDir, async () => {
        await workspaces.getWorkspace(workspaceId);
        return withCodingWorkflowStore(stateDir, store => {
          if (leaseAction === "acquire") {
            if (leaseId) throw new Error("Omit leaseId when acquiring");
            return { action: leaseAction, ...store.lease(workspaceId) };
          }
          if (!leaseId) throw new Error("Renew/release requires leaseId");
          if (leaseAction === "renew") return { action: leaseAction, ...store.lease(workspaceId, leaseId) };
          return { action: leaseAction, released: store.releaseLease(workspaceId, leaseId) };
        });
      });
      return { content: [textBlock(JSON.stringify(result))], structuredContent: result };
    }
    const result = await withWorkspaceLifecycleLock(stateDir, async () => {
      let id = workspaceId;
      if (requestedId) {
        const existing = withCodingWorkflowStore(stateDir, store => store.getById(requestedId));
        if (!existing) throw new Error("Unknown workflow ID");
        if (existing.workspaceId) {
          if (id && id !== existing.workspaceId) {
            const requested = await workspaces.getWorkspace(id);
            const owner = await workspaces.getWorkspace(existing.workspaceId);
            if ((requested.sourceRoot ?? requested.root) !== (owner.sourceRoot ?? owner.root)) {
              throw new Error("Workflow belongs to a different project");
            }
          }
          id = existing.workspaceId;
        } else if (!id) {
          throw new Error("Legacy workflow has no workspace session. Reopen its original workspace.");
        }
      }
      if (!id) throw new Error("Creating a workflow requires workspaceId");
      const workspace = await workspaces.getWorkspace(id);
      const record = withCodingWorkflowStore(stateDir, store => {
        if (requestedId) {
          if (goal || title || acceptanceCriteria || constraints || requestKey) throw new Error("Resume with workflowId only");
          return store.getRequired(requestedId, workspace.root);
        }
        if (!goal || !acceptanceCriteria?.length) throw new Error("New workflow requires goal and acceptanceCriteria");
        return store.create(workspace.root, {
          title: title ?? goal.slice(0, 100), goal, acceptanceCriteria, constraints: constraints ?? [],
          requestKey, workspaceId: id,
        });
      });
      if (record.workspaceId && record.workspaceId !== id) throw new Error("Workflow workspace session mismatch");
      return { record, id, root: workspace.root };
    });
    const continuity = assessGoal(result.record, await liveWorkflowEvidence({
      stateDir, workflow: result.record, workspaceRoot: result.root, workspaceId: result.id,
      durableTasks: input.durableTasks, processSessions: input.processSessions,
    }));
    const handoff = requestedId ? buildCodingWorkflowHandoff({
      workflow: result.record, workspaceId: result.id, workspaceRoot: result.root,
      liveGit: gitSnapshot(result.root), agentEvidence: [], continuity,
    }) : undefined;
    const scope = conversationScopeIdFromRequestMeta(extra?._meta);
    if (scope && result.record.status !== "completed" && result.record.status !== "cancelled") {
      withCodingWorkflowStore(stateDir, store => store.bind(result.record.workflowId, result.root, result.id, scope));
    }
    return {
      content: [textBlock(workflowHandoffText(result.record, handoff?.checkpointGitMatchesCurrent ?? null, continuity)
        + "\n" + continuityHint(result.record, continuity))],
      structuredContent: {
        ...result.record, workspaceId: result.id, continuity,
        ...(handoff ? { handoff } : {}),
      },
    };
  });

  server.registerTool("workflow_status", {
    title: "Inspect coding workflows",
    description: "Inspect workflows and checkpoints. Verify Git and task receipts after reconnect.",
    inputSchema: {
      workspaceId: z.string().describe(workspaceIdDescription),
      workflowId: workflowId.optional(),
      includeCompleted: z.boolean().optional().describe("Include completed history; default false."),
      includeMemory: z.boolean().optional().describe("Optional bounded read-only MemHub recall."),
      memoryProject: z.string().trim().min(1).max(128).optional().describe("Explicit MemHub project slug."),
    },
    ...uiMeta,
    annotations: { readOnlyHint: true },
  }, async ({ workspaceId, workflowId: requestedId, includeCompleted, includeMemory, memoryProject }) => {
    const workspace = await workspaces.getWorkspace(workspaceId);
    const result = withCodingWorkflowStore(stateDir, (store) => requestedId
      ? { workflow: store.getRequired(requestedId, workspace.root), history: store.history(requestedId, workspace.root) }
      : { workflows: store.list(workspace.root, { includeCompleted, limit: 15 }) });
    // A checkpoint is historical, potentially self-reported context. Make
    // takeover show a separate, fresh read of the actual local Git state so a
    // new conversation cannot mistake a stale summary for current checkout.
    const workflow = "workflow" in result ? result.workflow : undefined;
    const goal = workflow ? assessGoal(workflow, await liveWorkflowEvidence({
      stateDir, workflow, workspaceRoot: workspace.root, workspaceId,
      durableTasks: input.durableTasks, processSessions: input.processSessions,
    })) : undefined;
    const handoff = workflow ? (() => {
      const liveGit = gitSnapshot(workspace.root);
      const checkpoint = workflow.checkpoint;
      const agentEvidence: WorkflowAgentEvidence[] = [];
      if (checkpoint.agentIds?.length) {
        const agentStore = new LocalAgentStore(stateDir);
        const artifacts = new LocalAgentEvidenceStore(stateDir);
        try {
          for (const agentId of checkpoint.agentIds.slice(0, 20)) {
            const agent = agentStore.getById(agentId);
            if (!agent) { agentEvidence.push({ agentId, status: "not_found" }); continue; }
            if (agent.workspaceRoot !== workspace.root ||
                (agent.workspaceId && agent.workspaceId !== workspaceId)) {
              agentEvidence.push({ agentId, status: "wrong_workspace" });
              continue;
            }
            try {
              const evidence = artifacts.latest(agentId);
              agentEvidence.push(evidence
                ? { agentId, status: "available", evidence }
                : { agentId, status: "no_evidence" });
            } catch { agentEvidence.push({ agentId, status: "no_evidence" }); }
          }
        } finally { agentStore.close(); }
      }
      return buildCodingWorkflowHandoff({
        workflow, workspaceId, workspaceRoot: workspace.root, liveGit, agentEvidence, continuity: goal,
      });
    })() : undefined;
    const memoryContext = requestedId && includeMemory
      ? memoryProject
        ? await memory.recall({
          project: memoryProject,
          query: workflow ? `${workflow.goal}\n${workflow.checkpoint.nextSteps.join("; ")}` : "",
          maxBytes: 8_000,
        }).catch(() => ({
          status: "unavailable" as const,
          reason: "Optional memory adapter failed; workflow state is still valid.",
        }))
        : { status: "ambiguous" as const, reason: "Explicit memoryProject required." }
      : undefined;
    return {
      content: [textBlock(handoff && workflow
        ? workflowHandoffText(workflow, handoff.checkpointGitMatchesCurrent, goal)
          + (goal ? "\n" + continuityHint(workflow, goal) : "")
        : ("workflows" in result ? result.workflows?.map(w=>`${w.workflowId} ${w.status} rev=${w.revision}: ${w.goal.slice(0, 100)}; next=${(w.checkpoint.nextSteps[0]??"inspect original goal").slice(0, 100)}; tasks=${w.checkpoint.taskIds.slice(0,3).join(",")}`).join("\n") || "No unfinished workflows." : JSON.stringify(result)))],
      structuredContent: {
        ...result,
        ...(handoff ? { handoff } : {}),
        ...(memoryContext ? { memoryContext } : {}),
        ...(goal ? { continuity: goal } : {}),
      },
    };
  });

  server.registerTool("workflow_checkpoint", {
    title: "Save coding workflow checkpoint",
    description: "Save workflow progress and checks. Complete only after acceptance passes with no pending work. Checks are self-reported; expectedRevision guards stale writes.",
    inputSchema: {
      workspaceId: z.string().describe(workspaceIdDescription),
      workflowId,
      expectedRevision: z.number().int().nonnegative(),
      status: z.enum(["active", "blocked", "completed", "cancelled"]),
      phase: shortText,
      summary: shortText,
      completedSteps: items.describe("Cumulative completed work."),
      nextSteps: items.describe("Remaining actions; empty only when finished."),
      blockers: items.describe("Specific errors or missing prerequisites."),
      checks: items.describe("Observed checks; never claim unrun tests passed."),
      taskIds: z.array(z.string().regex(/^task_[a-zA-Z0-9-]+$/)).max(40)
        .describe("Durable task IDs requiring follow-up."),
      agentIds: z.array(z.string().regex(/^agt_[a-f0-9]{8}$/)).max(20).optional()
        .describe("Referenced Subagent evidence IDs."),
      criterionEvidence: z.array(z.object({
        criterion: z.number().int().nonnegative(),
        eventId: z.string().regex(/^we_[a-f0-9]{24}$/),
      })).max(40).optional().describe("Map acceptance criterion indexes to observed verification event IDs."),
    },
    ...uiMeta,
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, async ({ workspaceId, workflowId: id, expectedRevision, status, phase, summary, completedSteps, nextSteps, blockers, checks, taskIds, agentIds, criterionEvidence }) => {
    const workspace = await workspaces.getWorkspace(workspaceId);
    if (status === "completed" && (nextSteps.length || blockers.length || taskIds.length)) {
      throw new Error("Cannot mark completed while next steps, blockers, or unverified running task IDs remain.");
    }
    const previousAgentIds = agentIds === undefined
      ? withCodingWorkflowStore(stateDir, (store) =>
        store.getRequired(id, workspace.root).checkpoint.agentIds)
      : undefined;
    const previousCriterionEvidence = criterionEvidence === undefined
      ? withCodingWorkflowStore(stateDir, store =>
        store.getRequired(id, workspace.root).checkpoint.criterionEvidence)
      : undefined;
    const checkpoint: CodingWorkflowCheckpoint = {
      phase, summary, completedSteps, nextSteps, blockers, checks, taskIds,
      ...((agentIds ?? previousAgentIds) ? { agentIds: agentIds ?? previousAgentIds } : {}),
      ...((criterionEvidence ?? previousCriterionEvidence)
        ? { criterionEvidence: criterionEvidence ?? previousCriterionEvidence } : {}),
      ...gitSnapshot(workspace.root),
    };
    const result = await withWorkspaceLifecycleLock(stateDir, async () =>
      withCodingWorkflowStore(stateDir, (store) => store.checkpoint(workspace.root, {
        workflowId: id, expectedRevision, status, checkpoint,
      })));
    // Learning is best-effort and observational. A checkpoint is self-reported
    // context, not an independent test receipt or a verified Skill.
    try {
      new LearningStore(stateDir).recordNote({
        workspaceRoot: workspace.root,
        taskKey: `workflow:${result.workflowId}`,
        source: "workflow",
        title: result.title,
        outcome: result.status,
        summary: result.checkpoint.summary,
        resolution: result.checkpoint.completedSteps,
        checks: result.checkpoint.checks,
        nextSteps: [...result.checkpoint.nextSteps, ...result.checkpoint.blockers],
      });
    } catch {
      // Never fail an already-persisted workflow checkpoint because an
      // optional retrospective index could not be updated.
    }
    const goal = withCodingWorkflowStore(stateDir, store =>
      assessGoal(result, store.evidence(result.workflowId, workspace.root)));
    return {
      content: [textBlock(`Saved ${result.workflowId} revision ${result.revision}, status ${result.status}. Next: ${result.checkpoint.nextSteps.join("; ") || "none"}.`
        + "\n" + continuityHint(result, goal))],
      structuredContent: { ...result, continuity: goal },
    };
  });

  const runIdSchema = z.string().regex(/^wfr_[a-f0-9]{24}$/);
  const stepSpecSchema = z.object({
    sandboxProfile: z.enum(["none", "bwrap-readonly", "bwrap-workspace-write"]).optional(),
    id: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/),
    kind: z.enum(["command", "agent", "verify", "review", "approval"]),
    title: z.string().trim().min(1).max(300).optional(),
    command: z.string().trim().min(1).max(4000).optional(),
    workingDirectory: z.string().trim().min(1).max(512).optional(),
    target: z.string().trim().min(1).max(128).optional(),
    prompt: z.string().trim().min(1).max(16_000).optional(),
    model: z.string().trim().min(1).max(128).optional(),
    effort: z.string().trim().min(1).max(64).optional(),
    writeMode: z.enum(["workspace_write", "read_only"]).optional(),
    criticTarget: z.string().trim().min(1).max(128).optional(),
    workerTarget: z.string().trim().min(1).max(128).optional(),
    approvalReason: z.string().trim().min(1).max(600).optional(),
    governanceTier: z.enum(["L0", "L1", "L2", "L3"]).optional(),
    resourceKey: z.string().regex(/^[a-zA-Z0-9._:/-]{1,160}$/).optional(),
    resourceCapacity: z.number().int().min(1).max(64).optional(),
    timeoutMs: z.number().int().min(1_000).max(24 * 60 * 60_000).optional(),
  });
  const startSpecSchema = z.object({
    councilId: z.string().regex(/^cnc_[a-f0-9]{24}$/).optional(),
    expectedRound: z.number().int().positive().optional(),
    contractDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    preset: z.enum(["vibe-fast", "vibe-pro", "vibe-strict"]).optional(),
    presetOverrides: z.object({
      criticTarget: z.string().min(1).optional(),
      sandboxProfile: z.enum(["none", "bwrap-workspace-write"]).optional(),
      maxAutoRework: z.number().int().min(0).max(20).optional(),
      requireApproval: z.literal(true).optional(),
      isolatedWorktree: z.literal(true).optional(),
    }).strict().optional(),
    workflowId: workflowId.optional(),
    title: shortText.optional(),
    goal: shortText.optional(),
    acceptanceCriteria: items.optional(),
    constraints: items.optional(),
    policy: z.enum(["direct", "guarded-coding", "research-iteration", "custom"]).optional(),
    steps: z.array(stepSpecSchema).min(1).max(32).optional(),
    budget: z.object({
      maxWallMs: z.number().int().min(10_000).max(48 * 60 * 60_000).optional(),
      maxReworkRounds: z.number().int().min(0).max(20).optional(),
      maxConsecutiveFailures: z.number().int().min(1).max(20).optional(),
      maxAgentTurns: z.number().int().min(1).max(100).optional(),
    }).optional(),
    guardrails: z.object({
      sandboxProfile: z.enum(["none", "bwrap-readonly", "bwrap-workspace-write"]).optional(),
      allowedPaths: z.array(z.string().trim().min(1).max(512)).max(64).optional(),
      maxDiffFiles: z.number().int().min(1).max(500).optional(),
      maxDiffLines: z.number().int().min(1).max(50_000).optional(),
      allowTestEdits: z.boolean().optional(),
      enforceArchitecture: z.boolean().optional(),
      riskAdaptiveReview: z.boolean().optional(),
      criticTarget: z.string().trim().min(1).max(128).optional(),
    }).optional(),
  });
  const leaseSpecSchema = z.object({
    op: z.enum(["list", "acquire", "renew", "release"]).default("list"),
    resourceKey: z.string().regex(/^[a-zA-Z0-9._:/-]{1,160}$/).optional(),
    holderId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/).optional(),
    leaseId: z.string().regex(/^rl_[a-f0-9]{24}$/).optional(),
    capacity: z.number().int().min(1).max(64).optional(),
    ttlMs: z.number().int().min(5_000).max(4 * 60 * 60_000).optional(),
  });
  const councilIdSchema = z.string().regex(/^cnc_[a-f0-9]{24}$/);
  const councilSpecSchema = z.object({
    op: z.enum(["start", "status", "list", "cancel", "followup"]).default("start"),
    steeringPrompt: z.string().trim().min(1).max(8000).optional(),
    expectedRound: z.number().int().positive().optional(),
    scopeMode: z.enum(["workspace", "brainstorm"]).optional(),
    locale: z.enum(["zh", "en"]).optional(),
    councilId: councilIdSchema.optional(),
    prompt: z.string().trim().min(1).max(8000).optional(),
    title: z.string().trim().min(1).max(120).optional(),
    participants: z.array(z.string().trim().min(1).max(64)).min(1).max(4).optional(),
    mode: z.enum(["full", "fast", "debate"]).optional(),
    chairTarget: z.string().trim().min(1).max(64).optional(),
    reason: z.string().trim().min(1).max(500).optional(),
  });

  // Compact schema keeps model context budget small while validating full
  // start/lease/council payloads strictly inside the handler.
  server.registerTool("workflow_run", {
    title: "Async workflow runtime",
    description: "Manage detached workflow runs, read-only multi-CLI design councils, and resource leases.",
    inputSchema: {
      workspaceId: z.string(),
      action: z.enum(["start", "status", "approve", "cancel", "list", "lease", "council", "council_dispatch", "delivery_preview", "delivery_export_patch"]),
      preset: z.enum(["vibe-fast", "vibe-pro", "vibe-strict"]).optional(),
      runId: runIdSchema.optional(),
      decision: z.enum(["approve", "reject"]).optional(),
      note: z.string().trim().max(1000).optional(),
      payload: z.record(z.string(), z.unknown()).optional()
        .describe("Options for start/list/lease/council."),
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
  }, async (args) => {
    const workspace = await workspaces.getWorkspace(args.workspaceId);
    const payload = args.payload ?? {};
    if (args.action === "council_dispatch") {
      if (!input.config || !input.councilRunner || !input.workflowRuntime) throw Error("Dispatch dependencies unavailable");
      const parsed = z.object({
        preset: z.enum(["vibe-fast", "vibe-pro", "vibe-strict"]).optional(),
        presetOverrides: startSpecSchema.shape.presetOverrides,
        councilId: councilIdSchema,
        workspaceRoot: z.string().optional(),
        expectedRound: z.number().int().positive().optional(),
        contractDigest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
        requireApproval: z.literal(true).optional(),
        isolatedWorktree: z.literal(true).optional(),
      }).strict().parse(payload);
      const result = await dispatchCouncil({ config: input.config, councilRunner: input.councilRunner,
        runtime: input.workflowRuntime, councilId: parsed.councilId, options: { ...parsed, preset: args.preset ?? parsed.preset },
        openWorkspace: async options => { const { workspace: opened } = await workspaces.openWorkspace(options); return { id: opened.id, root: opened.root }; } });
      return { content: [textBlock(JSON.stringify(result))], structuredContent: result };
    }
    if (args.action === "council") {
      const councilRunner = input.councilRunner;
      if (!councilRunner) {
        throw new Error("DesignCouncilRunner is unavailable on this Synrex server instance.");
      }
      const parsed = councilSpecSchema.parse(payload);
      if (parsed.op === "list") {
        const councils = councilRunner.listCouncils(20);
        const text = councils.length
          ? councils.map((c) => `${c.councilId} [${c.status}] mode=${c.mode} participants=${c.participants.join(",")}: ${c.contract?.title ?? c.prompt.slice(0, 80)}`).join("\n")
          : "No design councils recorded.";
        return { content: [textBlock(text)], structuredContent: { action: "council", op: "list", councils: councils.map(c => ({ ...c, consoleUrl: consoleUrl(c.councilId) })) } };
      }
      if (parsed.op === "status") {
        if (!parsed.councilId) throw new Error("council op=status requires councilId.");
        const council = councilRunner.getCouncil(parsed.councilId);
        if (!council) throw new Error(`Unknown design council: ${parsed.councilId}`);
        const lines = [
          `Council ${council.councilId} | status=${council.status} | mode=${council.mode} | participants=${council.participants.join(", ")}`,
          `Proposals: ${council.proposals.length}/${council.participants.length}`,
          ...(council.contract ? [
            `Contract: ${council.contract.title}`,
            `Allowed paths: ${council.contract.allowedPaths.join(", ") || "(unrestricted)"} | maxDiff=${council.contract.maxDiffFiles}f/${council.contract.maxDiffLines}L`,
            ...(council.contract.disagreements.length ? [`Disagreements: ${council.contract.disagreements.join(" | ")}`] : []),
          ] : []),
          ...(council.error ? [`Error: ${council.error}`] : []),
        ];
        return { content: [textBlock(lines.join("\n"))], structuredContent: { action: "council", op: "status", council, consoleUrl: consoleUrl(council.councilId) } };
      }
      if (parsed.op === "cancel") {
        if (!parsed.councilId) throw new Error("council op=cancel requires councilId.");
        const council = councilRunner.cancelCouncil(parsed.councilId);
        return {
          content: [textBlock(`Cancelled design council ${council.councilId} (status=${council.status}).`)],
          structuredContent: { action: "council", op: "cancel", council, consoleUrl: consoleUrl(council.councilId) },
        };
      }
      if (parsed.op === "followup") {
        if (!parsed.councilId || !parsed.steeringPrompt) throw new Error("council op=followup requires councilId and steeringPrompt.");
        const council = councilRunner.followupCouncil(parsed.councilId, { steeringPrompt: parsed.steeringPrompt, expectedRound: parsed.expectedRound, mode: parsed.mode, chairTarget: parsed.chairTarget });
        return { content: [textBlock(`Started council round ${council.currentRound}.`)], structuredContent: { action: "council", op: "followup", council, consoleUrl: consoleUrl(council.councilId) } };
      }
      if (!parsed.prompt) throw new Error("council op=start requires prompt.");
      const preset = resolveWorkflowPreset(args.preset, input.config?.workflows);
      const council = councilRunner.startCouncil({
        workspaceRoot: parsed.scopeMode === "brainstorm" ? "" : workspace.root,
        scopeMode: parsed.scopeMode,
        locale: parsed.locale,
        nodeAlias: input.nodeAlias,
        prompt: parsed.prompt,
        participants: parsed.participants ?? preset?.participants ?? ["codex", "antigravity"],
        mode: parsed.mode ?? (preset?.councilMode === "fast" ? "fast" : "full"),
        chairTarget: parsed.chairTarget,
      });
      if (preset) freezeCouncilPreset(stateDir, council.councilId, preset);
      return {
        content: [textBlock(`Started read-only Design Council ${council.councilId} (mode=${council.mode}, participants=${council.participants.join(", ")}). Inspect with workflow_run(action="council", payload={op:"status", councilId:"${council.councilId}"}).`)],
        structuredContent: { action: "council", op: "start", council, consoleUrl: consoleUrl(council.councilId) },
      };
    }
    if (args.action === "lease") {
      const parsed = leaseSpecSchema.parse(payload);
      const op = parsed.op;
      const result = withCodingWorkflowStore(stateDir, (store) => {
        if (op === "list") {
          return { action: "lease", leaseOp: op, leases: store.listResourceLeases({ resourceKey: parsed.resourceKey }) };
        }
        if (op === "acquire") {
          if (!parsed.resourceKey || !parsed.holderId) throw new Error("lease acquire requires resourceKey and holderId.");
          return {
            action: "lease",
            leaseOp: op,
            lease: store.acquireResourceLease({
              resourceKey: parsed.resourceKey,
              holderId: parsed.holderId,
              nodeId: input.nodeAlias,
              capacity: parsed.capacity,
              ttlMs: parsed.ttlMs,
            }),
          };
        }
        if (op === "renew") {
          if (!parsed.leaseId || !parsed.holderId) throw new Error("lease renew requires leaseId and holderId.");
          return {
            action: "lease",
            leaseOp: op,
            lease: store.renewResourceLease(parsed.leaseId, parsed.holderId, parsed.ttlMs),
          };
        }
        if (!parsed.leaseId) throw new Error("lease release requires leaseId.");
        return {
          action: "lease",
          leaseOp: op,
          released: store.releaseResourceLease(parsed.leaseId, parsed.holderId),
        };
      });
      return { content: [textBlock(JSON.stringify(result))], structuredContent: result };
    }

    const runtime = input.workflowRuntime;
    if (!runtime) {
      throw new Error("Persistent WorkflowRuntime is unavailable on this Synrex server instance.");
    }

    if (args.action === "start") {
      const parsed = startSpecSchema.parse(payload);
      if (parsed.councilId) {
        if (!input.config || !input.councilRunner) throw Error("Frozen Council dispatch dependencies unavailable");
        const result = await dispatchCouncil({ config: input.config, councilRunner: input.councilRunner, runtime,
          councilId: parsed.councilId, options: { workspaceRoot: workspace.sourceRoot ?? workspace.root,
            expectedRound: parsed.expectedRound, contractDigest: parsed.contractDigest,
            preset: args.preset ?? parsed.preset, presetOverrides: parsed.presetOverrides },
          openWorkspace: async options => (await workspaces.openWorkspace(options)).workspace });
        return { content: [textBlock(JSON.stringify(result))], structuredContent: result };
      }
      const preset = resolveWorkflowPreset(args.preset ?? parsed.preset, input.config?.workflows, {
        ...parsed.presetOverrides, ...(parsed.policy ? { policy: parsed.policy } : {}),
      });
      if (preset && preset.councilMode !== "skip") {
        if (!input.councilRunner || !parsed.goal) throw Error("Preset Council requires a goal and CouncilRunner");
        const council = input.councilRunner.startCouncil({
          workspaceRoot: workspace.sourceRoot ?? workspace.root, prompt: parsed.goal, participants: preset.participants,
          mode: preset.councilMode, nodeAlias: input.nodeAlias,
        });
        freezeCouncilPreset(stateDir, council.councilId, preset, { steps: parsed.steps, budget: parsed.budget, guardrails: parsed.guardrails });
        return { content: [textBlock("Started read-only Council; dispatch the frozen contract when ready.")],
          structuredContent: { council, consoleUrl: consoleUrl(council.councilId) } };
      }
      const composed = preset ? composePresetRun(preset, parsed) : undefined;
      const targetWorkspace = preset ? (await workspaces.openWorkspace({ path: workspace.sourceRoot ?? workspace.root, mode: "worktree" })).workspace : workspace;
      if (!composed && !parsed.steps) throw Error("Legacy start requires steps");
      const run = runtime.startRun({
        workflowId: parsed.workflowId,
        workspaceRoot: targetWorkspace.root,
        workspaceId: preset ? targetWorkspace.id : args.workspaceId,
        nodeAlias: input.nodeAlias,
        title: parsed.title,
        goal: parsed.goal,
        acceptanceCriteria: parsed.acceptanceCriteria ?? (preset && parsed.goal ? [parsed.goal] : undefined),
        constraints: parsed.constraints,
        policy: parsed.policy,
        steps: parsed.steps ?? [],
        budget: parsed.budget,
        guardrails: parsed.guardrails,
        ...composed,
      });
      const text = `Started persistent workflow run ${run.runId} (workflow=${run.workflowId}, policy=${run.policy}, status=${run.status}, steps=${run.steps.length}). You may disconnect; inspect anytime via workflow_run(action="status", runId="${run.runId}").`;
      return {
        content: [textBlock(text)],
        structuredContent: { run, workspaceId: run.workspaceId, consoleUrl: consoleUrl(run.runId), mcpTaskStatus: "working" },
      };
    }

    if (args.action === "status") {
      if (!args.runId) throw new Error("workflow_run action=status requires runId.");
      const view = runtime.getRunStatus(args.runId, workspace.root);
      const card = view.deliveryCard;
      const summaryText = [
        `Run ${view.run.runId} | status=${view.run.status} (mcp=${view.mcpTaskStatus}${view.mcpIsError ? ", isError=true" : ""}) | policy=${view.run.policy}`,
        `Step ${Math.min(view.run.currentStepIndex + 1, view.run.steps.length)}/${view.run.steps.length} | rework=${view.run.reworkRounds}/${view.run.budget.maxReworkRounds} | risk=${card.riskLevel}`,
        `Goal (${card.verification.goalStatus}): ${card.goal.slice(0, 160)}`,
        `Diff: ${card.diff.changedFiles.length} file(s), +${card.diff.addedLines}/-${card.diff.deletedLines}`,
        `Critic: ${card.critic.status}${card.critic.target ? ` (${card.critic.target})` : ""} | blocks=${card.critic.blockingCount} nits=${card.critic.nitCount}`,
        `Next: ${card.nextAction}`,
      ].join("\n");
      return {
        content: [textBlock(summaryText)],
        structuredContent: { ...view, consoleUrl: consoleUrl(view.run.runId) } as unknown as Record<string, unknown>,
      };
    }

    if (args.action === "approve") {
      if (!args.runId) throw new Error("workflow_run action=approve requires runId.");
      try {
        const run = runtime.approveRun(args.runId, args.decision ?? "approve", "mcp_agent", args.note, workspace.root);
        return {
          content: [textBlock(`Run ${run.runId} updated to status=${run.status}: ${run.summary ?? ""}`)],
          structuredContent: { run },
        };
      } catch (error) {
        if ((error as { code?: string }).code !== "APPROVAL_REQUIRES_HUMAN_CONSOLE") throw error;
        return { isError: true, content: [textBlock(String(error))],
          structuredContent: { code: "APPROVAL_REQUIRES_HUMAN_CONSOLE", consoleUrl: consoleUrl(args.runId) } };
      }
    }

    if (args.action === "delivery_preview" || args.action === "delivery_export_patch") {
      if (!args.runId || !input.config) throw Error("Delivery requires runId and server configuration");
      runtime.getRunStatus(args.runId, workspace.root);
      const context = workflowDeliveryContext(input.config, runtime, args.runId);
      const result = args.action === "delivery_preview" ? await previewDelivery(context) : await exportDeliveryPatch(context);
      return { content: [textBlock(JSON.stringify(result))], structuredContent: { ...result, consoleUrl: consoleUrl(args.runId) } };
    }

    if (args.action === "cancel") {
      if (!args.runId) throw new Error("workflow_run action=cancel requires runId.");
      const run = runtime.cancelRun(args.runId, args.note ?? "Cancelled via MCP.", workspace.root);
      return {
        content: [textBlock(`Cancelled run ${run.runId} (status=${run.status}).`)],
        structuredContent: { run },
      };
    }

    const listWfId = typeof payload.workflowId === "string" ? workflowId.parse(payload.workflowId) : undefined;
    const includeTerminal = payload.includeTerminal === true;
    const runs = runtime.listRuns({
      workspaceRoot: workspace.root,
      workflowId: listWfId,
      includeTerminal,
      limit: 25,
    });
    const text = runs.length
      ? runs.map((r) => `${r.runId} [${r.status}] policy=${r.policy} step=${r.currentStepIndex}/${r.steps.length} wf=${r.workflowId}: ${(r.summary ?? "").slice(0, 100)}`).join("\n")
      : "No matching workflow runs.";
    return {
      content: [textBlock(text)],
      structuredContent: { runs },
    };
  });
}
