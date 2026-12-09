import { ignoredDigest, integrityGit } from "./workspace-integrity.js";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { promisify } from "node:util";
import { ArchitectureModelManager } from "./architecture-model.js";
import {
  withCodingWorkflowStore,
  verificationFingerprint,
  type CodingWorkflow,
  type CodingWorkflowStore,
  type ResourceLease,
  type WorkflowRunBudget,
  type WorkflowRunGuardrails,
  type WorkflowRunPolicy,
  type WorkflowRunRecord,
  type WorkflowStepOutcome,
  type WorkflowStepSpec,
} from "./coding-workflows.js";
import type { DurableTaskManager } from "./durable-tasks.js";
import { waitForTaskChange } from "./durable-task-wait.js";
import type { ExecutionEventBus } from "./execution-events.js";
import { RuntimeEventNotifier } from "./event-notifier.js";
import { assessGoal, type GoalContinuity } from "./goal-continuity.js";
import { verificationCommand, verificationScope } from "./goal-continuity-runtime.js";
import type { WorkflowPolicyPort, CriticVerdict, DeliveryCard, ScopeGuardEvaluation } from "./workflow-policy-port.js";
import { errorSignature, classifyProviderError, classifyExecutionError, type ExecutionErrorCode } from "./workflow-runtime-utils.js";
import { mapRunStatusToMcpTask } from "./workflow-task-status.js";
import { prepareSandboxedCommand, probeCommandSandbox, SandboxUnavailableError, sandboxCommandLine, type CommandSandboxProfile, type CommandSandboxEvidence } from "./command-sandbox.js";

const execFileAsync = promisify(execFile);

export interface AgentExecutionRequest {
  target: string;
  prompt: string;
  workspaceRoot: string;
  workspaceId?: string;
  model?: string;
  effort?: string;
  writeMode: "workspace_write" | "read_only";
  signal: AbortSignal;
  timeoutMs?: number;
}

export interface AgentExecutionResult {
  errorCode?: ExecutionErrorCode;
  retryable?: boolean;
  provider?: string;
  terminationConfirmed?: boolean;
  status: "completed" | "failed";
  agentId?: string;
  responseText: string;
  error?: string;
}

/**
 * Unified Agent Executor interface: decouples Runtime from specific CLI or API
 * providers so subscription CLIs (Codex/Claude/Gemini/ACP) are preferred by
 * policy while BYO-API executors remain first-class pluggable fallbacks.
 */
export interface AgentExecutorPort {
  run(request: AgentExecutionRequest): Promise<AgentExecutionResult>;
}

export interface CommandExecutionRequest {
  sandboxProfile?: CommandSandboxProfile;
  command: string;
  cwd: string;
  workspaceRoot: string;
  workspaceId: string;
  timeoutMs?: number;
  signal: AbortSignal;
  onTaskStarted?: (taskId: string, runId?: string) => void;
}

export interface CommandExecutionResult {
  sandboxEvidence?: CommandSandboxEvidence;
  exitCode: number | null;
  output: string;
  taskId?: string;
  runId?: string;
  timedOut?: boolean;
}

export interface CommandExecutorPort {
  run(request: CommandExecutionRequest): Promise<CommandExecutionResult>;
}

export interface StartWorkflowRunInput {
  workflowId?: string;
  workspaceRoot: string;
  workspaceId?: string;
  nodeAlias?: string;
  /** Optional workflow creation fields when workflowId is omitted. */
  title?: string;
  goal?: string;
  acceptanceCriteria?: string[];
  constraints?: string[];
  policy?: WorkflowRunPolicy;
  steps: WorkflowStepSpec[];
  budget?: Partial<WorkflowRunBudget>;
  guardrails?: Partial<WorkflowRunGuardrails>;
}

export interface WorkflowRunStatusView {
  run: WorkflowRunRecord;
  workflow: CodingWorkflow;
  continuity: GoalContinuity;
  deliveryCard: DeliveryCard;
  mcpTaskStatus: DeliveryCard["mcpTaskStatus"];
  mcpIsError: boolean;
  activeLeases: ResourceLease[];
}

export interface WorkflowRuntimeOptions {
  policyPort: WorkflowPolicyPort;
  stateDir: string;
  worktreeRoot?: string;
  agentExecutor?: AgentExecutorPort;
  commandExecutor?: CommandExecutorPort;
  durableTasks?: Pick<DurableTaskManager, "available" | "start" | "get" | "cancel">;
  notifier?: RuntimeEventNotifier;
  eventBus?: ExecutionEventBus;
  architectureChecker?: (workspaceRoot: string) => Promise<{ ok: boolean; errors: string[] }>;
  leaseTtlMs?: number;
  resourceRetryMs?: number;
}

const DEFAULT_LEASE_TTL_MS = 10 * 60_000;
const DEFAULT_RESOURCE_RETRY_MS = 3_000;

export function isManagedIsolatedWorktree(workspaceRoot: string, worktreeRoot?: string): boolean {
  if (!worktreeRoot?.trim()) return false;
  const resolvedWorkspace = resolve(workspaceRoot);
  const resolvedRoot = resolve(worktreeRoot);
  const rel = relative(resolvedRoot, resolvedWorkspace);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  try {
    if (realpathSync(workspaceRoot) !== resolvedWorkspace || realpathSync(worktreeRoot) !== resolvedRoot) return false;
    // A Git worktree ALWAYS has a regular `.git` pointer file, never a `.git` directory.
    if (!lstatSync(join(resolvedWorkspace, ".git")).isFile()) return false;
    const git = (...args: string[]) => execFileSync("git", ["-C", resolvedWorkspace, ...args], { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return git("rev-parse", "--show-toplevel") === resolvedWorkspace
      && git("worktree", "list", "--porcelain").split("\n").includes(`worktree ${resolvedWorkspace}`);
  } catch {
    return false;
  }
}

export class WorkflowRuntime {
  private readonly policyPort: WorkflowPolicyPort;
  private readonly stateDir: string;
  private readonly worktreeRoot?: string;
  private readonly agentExecutor?: AgentExecutorPort;
  private readonly commandExecutor: CommandExecutorPort;
  private readonly eventBus?: ExecutionEventBus;
  private readonly notifier: RuntimeEventNotifier;
  private readonly architectureChecker: (workspaceRoot: string) => Promise<{ ok: boolean; errors: string[] }>;
  private readonly leaseTtlMs: number;
  private readonly resourceRetryMs: number;
  private readonly activeLoops = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private readonly waitTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;

  constructor(options: WorkflowRuntimeOptions) {
    this.eventBus = options.eventBus;
    this.policyPort = options.policyPort;
    this.stateDir = options.stateDir;
    this.worktreeRoot = options.worktreeRoot;
    this.agentExecutor = options.agentExecutor;
    this.commandExecutor = options.commandExecutor ?? createDefaultCommandExecutor(options.durableTasks);
    this.notifier = options.notifier ?? new RuntimeEventNotifier();
    this.architectureChecker = options.architectureChecker ?? defaultArchitectureCheck;
    this.leaseTtlMs = Math.max(5_000, options.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS);
    this.resourceRetryMs = Math.max(200, options.resourceRetryMs ?? DEFAULT_RESOURCE_RETRY_MS);
  }

  /**
   * Reconcile persisted runs on process startup without replaying uncertain
   * non-idempotent writes; re-schedule any `waiting` runs cleanly.
   */
  reconcileOnStartup(): WorkflowRunRecord[] {
    const reconciled = withCodingWorkflowStore(this.stateDir, (store) => store.reconcileInterruptedRuns());
    for (const run of reconciled) this.publishRun(run, "working");
    const waiting = withCodingWorkflowStore(this.stateDir, (store) =>
      store.listRuns({ includeTerminal: false, limit: 100 }).filter((run) => run.status === "waiting"),
    );
    for (const run of waiting) {
      const delayMs = run.resumeAfter ? Math.max(0, Date.parse(run.resumeAfter) - Date.now()) : 0;
      this.scheduleResume(run.runId, delayMs);
    }
    return reconciled;
  }

  startRun(input: StartWorkflowRunInput): WorkflowRunRecord {
    if (this.closed) throw new Error("WorkflowRuntime is closed.");
    if (!input.steps.length) throw new Error("Workflow run requires at least one step.");
    if (input.guardrails?.requireIsolatedWorktree && !isManagedIsolatedWorktree(input.workspaceRoot, this.worktreeRoot)) {
      throw new Error("Verified managed isolated Git worktree required");
    }
    if (input.guardrails?.requireIsolatedWorktree && input.guardrails.sandboxProfile === "bwrap-workspace-write") {
      const probe = probeCommandSandbox("bwrap-workspace-write");
      if (!probe.available) throw new SandboxUnavailableError(probe.reason ?? "Strict sandbox unavailable");
    }
    validateStepSpecs(input.steps);

    const policy: WorkflowRunPolicy = input.policy ?? "guarded-coding";
    const { budget, guardrails } = this.policyPort.resolvePolicyDefaults(policy, input.budget, input.guardrails);

    const isolated = isManagedIsolatedWorktree(input.workspaceRoot, this.worktreeRoot);
    const baselineSha = isolated ? integrityGit(input.workspaceRoot, "rev-parse", "HEAD").trim() : undefined;
    const ignoredSnapshot = isolated ? ignoredDigest(input.workspaceRoot) : undefined;
    const record = withCodingWorkflowStore(this.stateDir, (store) => {
      let workflowId = input.workflowId;
      if (!workflowId) {
        if (!input.goal?.trim() || !input.acceptanceCriteria?.length) {
          throw new Error("Starting a run without workflowId requires goal and acceptanceCriteria.");
        }
        const created = store.create(input.workspaceRoot, {
          title: input.title?.trim() || input.goal.trim().slice(0, 100),
          goal: input.goal.trim(),
          acceptanceCriteria: input.acceptanceCriteria,
          constraints: input.constraints ?? [],
          workspaceId: input.workspaceId,
        });
        workflowId = created.workflowId;
      }
      return store.createRun({
        baselineSha,
        ignoredSnapshot,
        workflowId,
        workspaceRoot: input.workspaceRoot,
        workspaceId: input.workspaceId,
        nodeAlias: input.nodeAlias,
        policy,
        steps: input.steps,
        budget,
        guardrails,
      });
    });

    this.publishRun(record);
    this.launchLoop(record.runId);
    return record;
  }

  getRunStatus(runId: string, workspaceRoot?: string): WorkflowRunStatusView {
    return withCodingWorkflowStore(this.stateDir, (store) => {
      const run = workspaceRoot ? store.getRun(runId, workspaceRoot) : store.getRunById(runId);
      if (!run) throw new Error(`Workflow run ${runId} was not found.`);
      const workflow = store.getRequired(run.workflowId, run.workspaceRoot);
      const continuity = assessGoal(workflow, store.evidence(workflow.workflowId, run.workspaceRoot));
      const scope = this.policyPort.evaluateScopeGuardrails(run.workspaceRoot, run.guardrails);
      const deliveryCard = (run.deliveryCard as DeliveryCard | undefined) ?? this.policyPort.buildDeliveryCard({
        run,
        workflow,
        goal: continuity,
        scope,
      });
      const { mcpTaskStatus, mcpIsError } = mapRunStatusToMcpTask(run.status);
      const activeLeases = store.listResourceLeases().filter((lease) => lease.holderId === run.runId);
      return { run, workflow, continuity, deliveryCard, mcpTaskStatus, mcpIsError, activeLeases };
    });
  }

  listRuns(options: {
    workspaceRoot?: string;
    workflowId?: string;
    includeTerminal?: boolean;
    limit?: number;
  } = {}): WorkflowRunRecord[] {
    return withCodingWorkflowStore(this.stateDir, (store) => store.listRuns(options));
  }

  approveRun(runId: string, decision: "approve" | "reject", actorSource: "human_console" | "mcp_agent", note?: string, workspaceRoot?: string): WorkflowRunRecord {
    const updated = withCodingWorkflowStore(this.stateDir, (store) => {
      const run = workspaceRoot ? store.getRun(runId, workspaceRoot) : store.getRunById(runId);
      if (!run) throw new Error(`Workflow run ${runId} was not found.`);
      const reauthorize = run.status === "completed" && decision === "approve";
      if (run.status !== "input_required" && !reauthorize) {
        throw new Error(`Workflow run ${runId} is ${run.status}, not awaiting input_required.`);
      }
      const now = new Date().toISOString();
      const step = reauthorize ? run.steps.find(s => s.kind === "approval" && s.governanceTier === "L2") : run.steps[run.currentStepIndex];
      if (reauthorize && !step) throw Error("No L2 delivery gate to reauthorize");
      const protectedGate = reauthorize || [run.pendingApproval?.tier, step?.kind === "approval" ? (step.governanceTier ?? "L2") : undefined]
        .some(tier => tier === "L2" || tier === "L3");
      if (decision === "approve" && protectedGate && actorSource !== "human_console") {
        throw Object.assign(new Error("APPROVAL_REQUIRES_HUMAN_CONSOLE: approve this protected gate in Console."), {
          code: "APPROVAL_REQUIRES_HUMAN_CONSOLE",
        });
      }
      const candidateBinding = protectedGate && decision === "approve" ? verificationFingerprint(run.workspaceRoot, ["."]) : undefined;
      if (reauthorize && !candidateBinding) throw Error("Cannot authorize an unverifiable candidate");
      const approval = { actorSource, decision, approvedAt: now, gateId: run.pendingApproval?.stepId ?? step?.id ?? "resume", candidateBinding };
      const outcomes = [...run.stepOutcomes];
      if (decision === "reject") {
        if (step) {
          outcomes.push({
            stepId: step.id,
            kind: step.kind,
            status: "cancelled",
            approval,
            attempts: 1,
            summary: note ? `Rejected by operator: ${note}` : "Rejected by operator.",
            startedAt: run.pendingApproval?.requestedAt ?? now,
            finishedAt: now,
          });
        }
        store.releaseHolderResourceLeases(run.runId);
        return this.updateRun(store, run.runId, {
          status: "cancelled",
          stepOutcomes: outcomes,
          pendingApproval: null,
          summary: note ? `Cancelled by operator: ${note}` : "Cancelled by operator at approval gate.",
          finishedAt: now,
        });
      }

      const advanceIndex = step?.kind === "approval" ? run.currentStepIndex + 1 : run.currentStepIndex;
      if (step) {
        outcomes.push({
          stepId: step.id,
          kind: "approval",
          status: "completed",
          approval,
          attempts: 1,
          summary: note ? `Approved by operator: ${note}` : "Approved by operator.",
          startedAt: run.pendingApproval?.requestedAt ?? now,
          finishedAt: now,
        });
      }
      return this.updateRun(store, run.runId, {
        status: reauthorize ? "completed" : "working",
        currentStepIndex: reauthorize ? run.currentStepIndex : advanceIndex,
        stepOutcomes: outcomes,
        consecutiveFailures: 0,
        lastErrorSignature: null,
        pendingApproval: null,
        resumeAfter: null,
        error: null,
        summary: note ? `Resumed by operator: ${note}` : "Resumed by operator.",
      });
    });

    if (updated.status === "working") {
      this.launchLoop(updated.runId);
    } else if (updated.status === "cancelled") {
      void this.emitNotification(updated, "cancelled");
    }
    return updated;
  }

  cancelRun(runId: string, reason = "Cancelled by operator.", workspaceRoot?: string): WorkflowRunRecord {
    const timer = this.waitTimers.get(runId);
    if (timer) {
      clearTimeout(timer);
      this.waitTimers.delete(runId);
    }
    const active = this.activeLoops.get(runId);
    if (active) active.controller.abort();

    const updated = withCodingWorkflowStore(this.stateDir, (store) => {
      const run = workspaceRoot ? store.getRun(runId, workspaceRoot) : store.getRunById(runId);
      if (!run) throw new Error(`Workflow run ${runId} was not found.`);
      store.releaseHolderResourceLeases(run.runId);
      if (run.status === "completed" || run.status === "cancelled") return run;
      return this.updateRun(store, run.runId, {
        status: "cancelled",
        pendingApproval: null,
        resumeAfter: null,
        activeTaskId: null,
        activeAgentId: null,
        summary: reason,
        finishedAt: new Date().toISOString(),
      });
    });
    void this.emitNotification(updated, "cancelled", reason);
    return updated;
  }

  /** Wait for an active run to finish or pause (primarily for CLI/tests). */
  async waitForSettled(runId: string, timeoutMs = 15_000): Promise<WorkflowRunRecord> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const active = this.activeLoops.get(runId);
      if (active) {
        await Promise.race([
          active.promise,
          new Promise((resolve) => setTimeout(resolve, Math.min(200, Math.max(10, deadline - Date.now())))),
        ]);
      }
      const record = withCodingWorkflowStore(this.stateDir, (store) => store.getRunById(runId));
      if (!record) throw new Error(`Workflow run ${runId} was not found.`);
      if (record.status !== "working" && !this.activeLoops.has(runId)) {
        if (record.status === "waiting" && this.waitTimers.has(runId)) {
          await new Promise((resolve) => setTimeout(resolve, 40));
          continue;
        }
        return record;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const record = withCodingWorkflowStore(this.stateDir, (store) => store.getRunById(runId));
    if (!record) throw new Error(`Workflow run ${runId} was not found.`);
    return record;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const timer of this.waitTimers.values()) clearTimeout(timer);
    this.waitTimers.clear();
    const pending: Promise<void>[] = [];
    for (const { controller, promise } of this.activeLoops.values()) {
      controller.abort();
      pending.push(promise);
    }
    await Promise.allSettled(pending);
    this.activeLoops.clear();
  }

  private scheduleResume(runId: string, delayMs: number): void {
    if (this.closed) return;
    const existing = this.waitTimers.get(runId);
    if (existing) clearTimeout(existing);
    const bounded = Math.max(50, Math.min(30 * 60_000, Math.trunc(delayMs)));
    const timer = setTimeout(() => {
      this.waitTimers.delete(runId);
      if (this.closed) return;
      const run = withCodingWorkflowStore(this.stateDir, (store) => store.getRunById(runId));
      if (!run || run.status !== "waiting") return;
      withCodingWorkflowStore(this.stateDir, (store) =>
        this.updateRun(store, runId, { status: "working", resumeAfter: null }),
      );
      this.launchLoop(runId);
    }, bounded);
    timer.unref?.();
    this.waitTimers.set(runId, timer);
  }

  private launchLoop(runId: string): void {
    if (this.closed || this.activeLoops.has(runId)) return;
    const controller = new AbortController();
    const promise = this.executeLoop(runId, controller.signal)
      .catch((error) => {
        if (controller.signal.aborted) return;
        const current = withCodingWorkflowStore(this.stateDir, store => store.getRunById(runId));
        if (current?.status === "input_required") return;
        const message = error instanceof Error ? error.message : String(error);
        const failed = withCodingWorkflowStore(this.stateDir, (store) => {
          store.releaseHolderResourceLeases(runId);
          return this.updateRun(store, runId, {
            status: "failed",
            ...(current ? { stepOutcomes: [...current.stepOutcomes, {
              stepId: current.steps[current.currentStepIndex]?.id ?? "execution", kind: current.steps[current.currentStepIndex]?.kind ?? "command",
              status: "failed" as const, attempts: 1, error: message, ...classifyExecutionError(message), startedAt: new Date().toISOString(),
            }] } : {}),
            error: message.slice(0, 1_500),
            summary: `Run failed unexpectedly: ${message.slice(0, 400)}`,
            finishedAt: new Date().toISOString(),
          });
        });
        void this.emitNotification(failed, "failed", message);
      })
      .finally(() => {
        this.activeLoops.delete(runId);
      });
    this.activeLoops.set(runId, { controller, promise });
  }

  private async executeLoop(runId: string, signal: AbortSignal): Promise<void> {
    let lastCriticVerdict: CriticVerdict | undefined;
    let lastCriticTarget: string | undefined;
    let reworkFeedback: string | undefined;
    let lastReworkDiffLines: number | undefined;

    while (!signal.aborted && !this.closed) {
      const state = withCodingWorkflowStore(this.stateDir, (store) => {
        const run = store.getRunById(runId);
        if (!run) return undefined;
        const workflow = store.getRequired(run.workflowId, run.workspaceRoot);
        return { run, workflow };
      });
      if (!state) return;
      let { run } = state;
      const { workflow } = state;
      if (run.status !== "working") return;
      if (run.guardrails.requireIsolatedWorktree && !isManagedIsolatedWorktree(run.workspaceRoot, this.worktreeRoot)) {
        const paused = this.pauseForInput(run, workflow, "Managed Git worktree isolation could not be verified.", "L2");
        await this.emitNotification(paused, "input_required", paused.pendingApproval?.reason);
        return;
      }

      // Wall-clock budget check
      const elapsedMs = Date.now() - Date.parse(run.createdAt);
      if (elapsedMs > run.budget.maxWallMs) {
        const stopped = this.pauseForInput(
          run,
          workflow,
          `Wall-clock budget exceeded (${Math.round(elapsedMs / 1000)}s > ${Math.round(run.budget.maxWallMs / 1000)}s).`,
          "L1",
          lastCriticVerdict,
          lastCriticTarget,
        );
        await this.emitNotification(stopped, "input_required", stopped.pendingApproval?.reason);
        return;
      }

      if (run.currentStepIndex >= run.steps.length) {
        // Optional risk-adaptive Critic pass when policy enables it and no explicit review step ran
        const hasReviewOutcome = run.stepOutcomes.some((o) => o.kind === "review" && o.status === "completed");
        const scope = this.policyPort.evaluateScopeGuardrails(run.workspaceRoot, run.guardrails);
        const implicitCritic = !hasReviewOutcome
          && Boolean(run.guardrails.criticTarget)
          && this.policyPort.shouldRunHeterogeneousCritic({
            policy: run.policy,
            guardrails: run.guardrails,
            riskLevel: scope.riskLevel,
            changedFilesCount: scope.diff.changedFiles.length,
            explicitReviewStep: false,
          });

        if (implicitCritic && run.guardrails.criticTarget) {
          const workerTarget = findLastWorkerTarget(run.steps);
          const criticTarget = run.guardrails.criticTarget;
          if (!workerTarget || criticTarget !== workerTarget) {
            const syntheticReview: WorkflowStepSpec = {
              id: `auto_critic_${run.reworkRounds + 1}`,
              kind: "review",
              title: "Risk-adaptive heterogeneous critic review",
              criticTarget,
              workerTarget,
            };
            const reviewResult = await this.runReviewStep(run, workflow, syntheticReview, signal);
            lastCriticVerdict = reviewResult.verdict;
            lastCriticTarget = criticTarget;
            if (reviewResult.verdict.decision === "BLOCK") {
              const handled = this.handleReworkOrEscalate(
                run,
                workflow,
                `Critic (${criticTarget}) blocked delivery: ${reviewResult.verdict.blockingFindings.map((f) => `[${f.category}] ${f.file ?? ""}: ${f.message}`).join("; ")}`,
                lastCriticVerdict,
                lastCriticTarget,
              );
              if (handled.escalated) {
                await this.emitNotification(handled.record, "input_required", handled.record.pendingApproval?.reason);
                return;
              }
              reworkFeedback = handled.feedback;
              continue;
            }
          }
        }

        const finalRecord = this.finalizeCompletedRun(run, workflow, scope, lastCriticVerdict, lastCriticTarget);
        await this.emitNotification(finalRecord, finalRecord.status === "completed" ? "completed" : "input_required");
        return;
      }

      const step = run.steps[run.currentStepIndex]!;
      const stepStartedAt = new Date().toISOString();

      // Acquire optional persistent resource lease (with bounded wait queue if busy)
      let lease: ResourceLease | undefined;
      let leaseRenewTimer: ReturnType<typeof setInterval> | undefined;
      if (step.resourceKey) {
        try {
          lease = withCodingWorkflowStore(this.stateDir, (store) =>
            store.acquireResourceLease({
              resourceKey: step.resourceKey!,
              holderId: run.runId,
              nodeId: run.nodeAlias,
              capacity: step.resourceCapacity ?? 1,
              ttlMs: this.leaseTtlMs,
            }),
          );
          const acquiredLeaseId = lease.leaseId;
          leaseRenewTimer = setInterval(() => {
            try {
              withCodingWorkflowStore(this.stateDir, (store) =>
                store.renewResourceLease(acquiredLeaseId, run.runId, this.leaseTtlMs),
              );
            } catch {
              // Renewal failure will surface at lease check or completion.
            }
          }, Math.max(2_000, Math.floor(this.leaseTtlMs / 2)));
          leaseRenewTimer.unref?.();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/Resource lease busy/i.test(message)) {
            const resumeAt = new Date(Date.now() + this.resourceRetryMs).toISOString();
            withCodingWorkflowStore(this.stateDir, (store) =>
              this.updateRun(store, run.runId, {
                status: "waiting",
                resumeAfter: resumeAt,
                summary: `Waiting for resource lease ${step.resourceKey}: ${message}`,
              }),
            );
            this.scheduleResume(run.runId, this.resourceRetryMs);
            return;
          }
          throw error;
        }
      }

      try {
        if (step.kind === "approval") {
          const paused = this.pauseForInput(
            run,
            workflow,
            step.approvalReason ?? step.title ?? "Explicit operator approval required.",
            step.governanceTier ?? "L2",
            lastCriticVerdict,
            lastCriticTarget,
          );
          await this.emitNotification(paused, "input_required", paused.pendingApproval?.reason);
          return;
        }

        if (step.kind === "command" || step.kind === "verify") {
          const command = step.command?.trim();
          if (!command) throw new Error(`Step ${step.id} (${step.kind}) requires a command.`);
          if (step.kind === "verify" && run.policy === "guarded-coding" && !verificationCommand(command)) {
            // Allow explicit repo scripts and single commands while rejecting
            // unquoted shell chaining or command substitution.
            const unquoted = command.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, "");
            if (/[;&|`\n\r]/.test(unquoted) || /\$\(/.test(unquoted)) {
              throw new Error(`Verification step ${step.id} rejected unsafe shell composition: ${command}`);
            }
          }
          const cmdResult = await this.commandExecutor.run({
            sandboxProfile: step.sandboxProfile ?? run.guardrails.sandboxProfile ?? "none",
            command,
            cwd: step.workingDirectory ? `${run.workspaceRoot}/${step.workingDirectory}` : run.workspaceRoot,
            workspaceRoot: run.workspaceRoot,
            workspaceId: run.workspaceId ?? `ws_${run.workflowId}`,
            timeoutMs: step.timeoutMs,
            signal,
            onTaskStarted: (taskId) => {
              withCodingWorkflowStore(this.stateDir, (store) =>
                this.updateRun(store, run.runId, { activeTaskId: taskId }),
              );
            },
          });
          if (signal.aborted) return;

          const succeeded = cmdResult.exitCode === 0 && !cmdResult.timedOut;
          const observed = withCodingWorkflowStore(this.stateDir, (store) =>
            store.observe(run.workspaceRoot, workflow.workflowId, {
              eventKey: `${run.runId}:${step.id}:${run.reworkRounds}`,
              kind: step.kind === "verify" ? "verification" : "command",
              status: succeeded ? "completed" : "failed",
              taskId: cmdResult.taskId,
              runId: cmdResult.runId,
              exitCode: cmdResult.exitCode ?? undefined,
              command,
              workingDirectory: step.workingDirectory,
              workspaceId: run.workspaceId,
              nodeAlias: run.nodeAlias,
              source: "exec_command",
              verificationScope: step.kind === "verify" ? verificationScope(command, step.workingDirectory) : undefined,
            }),
          );

          // Optional deterministic architecture conformance gate on verify steps
          let archError: string | undefined;
          if (succeeded && step.kind === "verify" && run.guardrails.enforceArchitecture) {
            const arch = await this.architectureChecker(run.workspaceRoot);
            if (!arch.ok && arch.errors.length > 0) {
              archError = `Architecture conformance violation: ${arch.errors.slice(0, 5).join("; ")}`;
            }
          }

          if (succeeded && !archError) {
            const outcome: WorkflowStepOutcome = {
              stepId: step.id,
              kind: step.kind,
              status: "completed",
              attempts: 1,
              taskId: cmdResult.taskId,
              evidenceEventId: observed.eventId,
              sandboxEvidence: cmdResult.sandboxEvidence,
              exitCode: cmdResult.exitCode ?? 0,
              summary: `Command passed (exit 0): ${command.slice(0, 120)}`,
              startedAt: stepStartedAt,
              finishedAt: new Date().toISOString(),
            };
            withCodingWorkflowStore(this.stateDir, (store) =>
              this.updateRun(store, run.runId, {
                currentStepIndex: run.currentStepIndex + 1,
                stepOutcomes: [...run.stepOutcomes, outcome],
                activeTaskId: null,
                consecutiveFailures: 0,
                lastErrorSignature: null,
                summary: outcome.summary,
              }),
            );
            reworkFeedback = undefined;
            continue;
          }

          const failureDetail = archError
            ?? `Step ${step.id} failed (exit=${cmdResult.exitCode ?? "timeout"}): ${cmdResult.output.slice(-800)}`;
          run = withCodingWorkflowStore(this.stateDir, store => this.updateRun(store, run.runId, {
            stepOutcomes: [...run.stepOutcomes, { stepId: step.id, kind: step.kind, status: "failed", attempts: 1,
              sandboxEvidence: cmdResult.sandboxEvidence, error: failureDetail, startedAt: stepStartedAt, finishedAt: new Date().toISOString() }],
          }));
          const handled = this.handleReworkOrEscalate(
            run,
            workflow,
            failureDetail,
            lastCriticVerdict,
            lastCriticTarget,
          );
          if (handled.escalated) {
            await this.emitNotification(handled.record, "input_required", handled.record.pendingApproval?.reason);
            return;
          }
          reworkFeedback = handled.feedback;
          continue;
        }

        if (step.kind === "agent") {
          if (!this.agentExecutor) {
            throw new Error(`No AgentExecutorPort configured to run agent step ${step.id}.`);
          }
          const target = step.target?.trim() || "codex";
          const promptText = [
            step.prompt?.trim() || workflow.goal,
            reworkFeedback ? `\nPrevious verification/review feedback to resolve cleanly:\n${reworkFeedback}` : "",
          ].filter(Boolean).join("\n");

          const agentResult = await this.agentExecutor.run({
            target,
            prompt: promptText,
            workspaceRoot: run.workspaceRoot,
            workspaceId: run.workspaceId,
            model: step.model,
            effort: step.effort,
            writeMode: step.writeMode ?? "workspace_write",
            signal,
            timeoutMs: step.timeoutMs,
          });
          if (agentResult.terminationConfirmed === false) {
            run = withCodingWorkflowStore(this.stateDir, store => this.updateRun(store, run.runId, {
              stepOutcomes: [...run.stepOutcomes, { stepId: step.id, kind: step.kind, status: "input_required", attempts: 1,
                agentId: agentResult.agentId, errorCode: agentResult.errorCode, retryable: agentResult.retryable,
                provider: agentResult.provider, terminationConfirmed: false, error: agentResult.error, startedAt: stepStartedAt }],
            }));
            const reason = `Agent ${agentResult.agentId ?? target} termination unconfirmed (${agentResult.errorCode ?? "unknown_outcome"}); reset-and-retry blocked. ${agentResult.error ?? ""}`;
            const paused = this.pauseForInput(run, workflow, reason, "L2", lastCriticVerdict, lastCriticTarget);
            await this.emitNotification(paused, "input_required", reason);
            return;
          }
          if (signal.aborted) return;

          if (agentResult.status === "failed") {
            run = withCodingWorkflowStore(this.stateDir, store => this.updateRun(store, run.runId, {
              stepOutcomes: [...run.stepOutcomes, { stepId: step.id, kind: step.kind, status: "failed", attempts: 1,
                agentId: agentResult.agentId, errorCode: agentResult.errorCode, retryable: agentResult.retryable,
                provider: agentResult.provider, terminationConfirmed: agentResult.terminationConfirmed, error: agentResult.error, startedAt: stepStartedAt }],
            }));
            const errMsg = agentResult.error || agentResult.responseText || "Agent execution failed.";
            const classified = classifyProviderError(errMsg);
            if (agentResult.retryable !== false && (classified.kind === "rate_limited" || classified.kind === "transient") && classified.retryAfterMs) {
              const resumeAt = new Date(Date.now() + classified.retryAfterMs).toISOString();
              withCodingWorkflowStore(this.stateDir, (store) =>
                this.updateRun(store, run.runId, {
                  status: "waiting",
                  resumeAfter: resumeAt,
                  activeAgentId: null,
                  summary: `Provider ${classified.kind}; waiting until ${resumeAt} before resuming.`,
                  error: errMsg.slice(0, 600),
                }),
              );
              this.scheduleResume(run.runId, classified.retryAfterMs);
              return;
            }
            if (classified.kind === "auth_expired" || agentResult.retryable === false) {
              const paused = this.pauseForInput(
                run,
                workflow,
                `Provider intervention required for ${target} (${agentResult.errorCode ?? classified.kind}): ${errMsg.slice(0, 300)}`,
                "L1",
                lastCriticVerdict,
                lastCriticTarget,
              );
              await this.emitNotification(paused, "input_required", paused.pendingApproval?.reason);
              return;
            }
            const handled = this.handleReworkOrEscalate(
              run,
              workflow,
              `Agent step ${step.id} (${target}) failed: ${errMsg.slice(0, 600)}`,
              lastCriticVerdict,
              lastCriticTarget,
            );
            if (handled.escalated) {
              await this.emitNotification(handled.record, "input_required", handled.record.pendingApproval?.reason);
              return;
            }
            reworkFeedback = handled.feedback;
            continue;
          }

          // Evaluate hard scope & test-tampering guardrails immediately after workspace_write agent step
          const scope = this.policyPort.evaluateScopeGuardrails(run.workspaceRoot, run.guardrails);
          if (step.writeMode !== "read_only" && !scope.ok) {
            const handled = this.handleReworkOrEscalate(
              run,
              workflow,
              `Scope guardrail violation: ${scope.violations.join("; ")}`,
              lastCriticVerdict,
              lastCriticTarget,
              {
                resetReason: "scope_violation",
                currentDiffLines: scope.diff.totalLines,
                previousDiffLines: lastReworkDiffLines,
              },
            );
            lastReworkDiffLines = handled.resetPerformed ? 0 : scope.diff.totalLines;
            if (handled.escalated) {
              await this.emitNotification(handled.record, "input_required", handled.record.pendingApproval?.reason);
              return;
            }
            reworkFeedback = handled.feedback;
            continue;
          }

          const outcome: WorkflowStepOutcome = {
            stepId: step.id,
            kind: "agent",
            status: "completed",
            attempts: 1,
            agentId: agentResult.agentId,
            provider: agentResult.provider,
            terminationConfirmed: agentResult.terminationConfirmed,
            summary: agentResult.responseText.slice(0, 400) || `Agent ${target} completed step ${step.id}.`,
            startedAt: stepStartedAt,
            finishedAt: new Date().toISOString(),
          };
          withCodingWorkflowStore(this.stateDir, (store) =>
            this.updateRun(store, run.runId, {
              currentStepIndex: run.currentStepIndex + 1,
              stepOutcomes: [...run.stepOutcomes, outcome],
              activeAgentId: null,
              consecutiveFailures: 0,
              summary: outcome.summary,
            }),
          );
          reworkFeedback = undefined;
          continue;
        }

        if (step.kind === "review") {
          const scope = this.policyPort.evaluateScopeGuardrails(run.workspaceRoot, run.guardrails);
          const shouldReview = this.policyPort.shouldRunHeterogeneousCritic({
            policy: run.policy,
            guardrails: run.guardrails,
            riskLevel: scope.riskLevel,
            changedFilesCount: scope.diff.changedFiles.length,
            explicitReviewStep: true,
          });
          if (!shouldReview) {
            const skippedOutcome: WorkflowStepOutcome = {
              stepId: step.id,
              kind: "review",
              status: "skipped",
              attempts: 0,
              summary: "Review skipped (low risk / no workspace changes).",
              startedAt: stepStartedAt,
              finishedAt: new Date().toISOString(),
            };
            withCodingWorkflowStore(this.stateDir, (store) =>
              this.updateRun(store, run.runId, {
                currentStepIndex: run.currentStepIndex + 1,
                stepOutcomes: [...run.stepOutcomes, skippedOutcome],
              }),
            );
            continue;
          }

          const reviewResult = await this.runReviewStep(run, workflow, step, signal);
          if (signal.aborted) return;
          lastCriticVerdict = reviewResult.verdict;
          lastCriticTarget = reviewResult.criticTarget;

          if (reviewResult.verdict.decision === "BLOCK") {
            const detail = `Critic (${reviewResult.criticTarget}) blocked: ${reviewResult.verdict.blockingFindings.map((f) => `[${f.category}] ${f.file ?? ""}: ${f.message}`).join("; ")}`;
            const hasScopeOrAntiCheat = reviewResult.verdict.blockingFindings.some(
              (f) => f.category === "scope_violation" || f.category === "anti_cheat",
            );
            const handled = this.handleReworkOrEscalate(
              run,
              workflow,
              detail,
              lastCriticVerdict,
              lastCriticTarget,
              {
                resetReason: hasScopeOrAntiCheat ? "anti_cheat" : undefined,
                currentDiffLines: scope.diff.totalLines,
                previousDiffLines: lastReworkDiffLines,
              },
            );
            lastReworkDiffLines = handled.resetPerformed ? 0 : scope.diff.totalLines;
            if (handled.escalated) {
              await this.emitNotification(handled.record, "input_required", handled.record.pendingApproval?.reason);
              return;
            }
            reworkFeedback = handled.feedback;
            continue;
          }

          const outcome: WorkflowStepOutcome = {
            stepId: step.id,
            kind: "review",
            status: "completed",
            attempts: 1,
            agentId: reviewResult.agentId,
            summary: reviewResult.verdict.summary,
            criticDecision: reviewResult.verdict.decision,
            criticTarget: reviewResult.criticTarget,
            criticBlocks: reviewResult.verdict.blockingFindings.length,
            criticNits: reviewResult.verdict.nits.length,
            startedAt: stepStartedAt,
            finishedAt: new Date().toISOString(),
          };
          withCodingWorkflowStore(this.stateDir, (store) =>
            this.updateRun(store, run.runId, {
              currentStepIndex: run.currentStepIndex + 1,
              stepOutcomes: [...run.stepOutcomes, outcome],
              summary: outcome.summary,
            }),
          );
          reworkFeedback = undefined;
          continue;
        }
      } finally {
        if (leaseRenewTimer) clearInterval(leaseRenewTimer);
        if (lease) {
          try {
            withCodingWorkflowStore(this.stateDir, (store) =>
              store.releaseResourceLease(lease!.leaseId, run.runId),
            );
          } catch {
            // Lease will expire automatically by TTL if store cleanup fails.
          }
        }
      }
    }
  }

  private async runReviewStep(
    run: WorkflowRunRecord,
    workflow: CodingWorkflow,
    step: WorkflowStepSpec,
    signal: AbortSignal,
  ): Promise<{ verdict: CriticVerdict; criticTarget: string; agentId?: string }> {
    if (!this.agentExecutor) {
      throw new Error(`No AgentExecutorPort configured to run review step ${step.id}.`);
    }
    const workerTarget = step.workerTarget ?? findLastWorkerTarget(run.steps);
    const criticTarget = step.criticTarget ?? step.target ?? run.guardrails.criticTarget ?? "claude";
    if (workerTarget && criticTarget === workerTarget) {
      throw new Error(
        `Heterogeneous review violation on step ${step.id}: criticTarget (${criticTarget}) must differ from workerTarget (${workerTarget}).`,
      );
    }
    const scope = this.policyPort.evaluateScopeGuardrails(run.workspaceRoot, run.guardrails);
    const verificationSummary = run.stepOutcomes
      .filter((o) => o.kind === "verify" || o.kind === "command")
      .map((o) => `- ${o.stepId}: status=${o.status} exit=${o.exitCode ?? "n/a"} ${o.summary ?? ""}`)
      .join("\n") || "(no verification commands run yet)";

    const prompt = step.prompt?.trim() || this.policyPort.buildCriticPrompt({
      goal: workflow.goal,
      constraints: workflow.constraints,
      acceptanceCriteria: workflow.acceptanceCriteria,
      verificationSummary,
      diff: scope.diff,
    });

    const result = await this.agentExecutor.run({
      target: criticTarget,
      prompt,
      workspaceRoot: run.workspaceRoot,
      workspaceId: run.workspaceId,
      model: step.model,
      effort: step.effort,
      writeMode: "read_only",
      signal,
      timeoutMs: step.timeoutMs,
    });

    if (result.terminationConfirmed === false) {
      withCodingWorkflowStore(this.stateDir, store => this.updateRun(store, run.runId, {
        stepOutcomes: [...run.stepOutcomes, { stepId: step.id, kind: "review", status: "input_required", attempts: 1,
          agentId: result.agentId, provider: result.provider, errorCode: result.errorCode, retryable: false,
          terminationConfirmed: false, error: result.error, startedAt: new Date().toISOString() }],
      }));
      this.pauseForInput(run, workflow, `Critic termination unconfirmed (${result.errorCode ?? "unknown_outcome"}); reset-and-retry blocked.`, "L2");
      throw new Error("Critic termination unconfirmed; operator intervention required.");
    }

    if (result.status === "failed") {
      throw new Error(`Critic ${criticTarget} failed: ${result.error || result.responseText}`);
    }
    return {
      verdict: this.policyPort.parseCriticVerdict(result.responseText),
      criticTarget,
      agentId: result.agentId,
    };
  }

  private handleReworkOrEscalate(
    run: WorkflowRunRecord,
    workflow: CodingWorkflow,
    failureDetail: string,
    criticVerdict?: CriticVerdict,
    criticTarget?: string,
    antiSpiral?: {
      resetReason?: "scope_violation" | "anti_cheat";
      currentDiffLines?: number;
      previousDiffLines?: number;
    },
  ): { escalated: true; record: WorkflowRunRecord; resetPerformed?: boolean }
    | { escalated: false; feedback: string; resetPerformed?: boolean } {
    const sig = errorSignature(failureDetail);
    const repeatedSameError = run.lastErrorSignature === sig;
    const nextFailures = run.consecutiveFailures + 1;
    const prevAgentIndex = findRewindAgentStepIndex(run.steps, run.currentStepIndex);

    const diffBallooned = antiSpiral?.previousDiffLines !== undefined
      && antiSpiral.previousDiffLines > 0
      && antiSpiral.currentDiffLines !== undefined
      && antiSpiral.currentDiffLines > Math.ceil(antiSpiral.previousDiffLines * 1.3);

    const fuseTripped = repeatedSameError
      || diffBallooned
      || nextFailures >= run.budget.maxConsecutiveFailures
      || run.reworkRounds >= run.budget.maxReworkRounds
      || prevAgentIndex === -1;

    if (fuseTripped) {
      const reason = diffBallooned
        ? `Monotonic diff-growth fuse tripped (diff ballooned from ${antiSpiral?.previousDiffLines} to ${antiSpiral?.currentDiffLines} lines): ${failureDetail.slice(0, 360)}`
        : repeatedSameError
          ? `Monotonic convergence fuse tripped (repeated error signature ${sig}): ${failureDetail.slice(0, 400)}`
          : run.reworkRounds >= run.budget.maxReworkRounds
            ? `Rework budget exhausted (${run.reworkRounds}/${run.budget.maxReworkRounds}): ${failureDetail.slice(0, 400)}`
            : prevAgentIndex === -1
              ? `Step failed with no preceding agent step to rework: ${failureDetail.slice(0, 400)}`
              : `Consecutive failure fuse tripped (${nextFailures}/${run.budget.maxConsecutiveFailures}): ${failureDetail.slice(0, 400)}`;
      const record = this.pauseForInput(run, workflow, reason, "L1", criticVerdict, criticTarget, sig, nextFailures);
      return { escalated: true, record };
    }

    let resetPerformed = false;
    let feedback = failureDetail;
    const extraOutcomes: WorkflowStepOutcome[] = [];

    if (antiSpiral?.resetReason && run.policy === "guarded-coding") {
      if (!isManagedIsolatedWorktree(run.workspaceRoot, this.worktreeRoot)) {
        const reason = `Scope/anti-cheat violation on non-isolated checkout (refusing destructive reset): ${failureDetail.slice(0, 400)}`;
        const record = this.pauseForInput(run, workflow, reason, "L2", criticVerdict, criticTarget, sig, nextFailures);
        return { escalated: true, record };
      }
      try {
        if (!run.baselineSha || !/^[a-f0-9]{40,64}$/.test(run.baselineSha)) throw new Error("Missing frozen baselineSha");
        execFileSync("git", ["-C", run.workspaceRoot, "reset", "--hard", run.baselineSha], {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        execFileSync("git", ["-C", run.workspaceRoot, "clean", "-fd"], {
          encoding: "utf8",
          timeout: 5_000,
          stdio: ["ignore", "pipe", "ignore"],
        });
        if (integrityGit(run.workspaceRoot, "rev-parse", "HEAD").trim() !== run.baselineSha) throw new Error("Reset HEAD differs from frozen baselineSha");
        if (!run.ignoredSnapshot || ignoredDigest(run.workspaceRoot) !== run.ignoredSnapshot) throw new Error("Ignored workspace pollution; retry blocked, manual cleanup required");
        resetPerformed = true;
        const now = new Date().toISOString();
        extraOutcomes.push({
          stepId: `reset_round_${run.reworkRounds + 1}`,
          kind: "command",
          status: "completed",
          attempts: 1,
          summary: `Reset isolated worktree to frozen baselineSha before rework round ${run.reworkRounds + 1} (${antiSpiral.resetReason}).`,
          startedAt: now,
          finishedAt: now,
        });
        feedback = `${failureDetail}\n[Reset-and-Retry] The isolated worktree was reset to frozen baselineSha so you do NOT patch on top of a broken/oversized diff. Produce a clean, minimal change strictly within allowedPaths and diff limits.`;
      } catch (resetErr) {
        const msg = resetErr instanceof Error ? resetErr.message : String(resetErr);
        const record = this.pauseForInput(run, workflow, `RESET_FAILURE: Isolated worktree reset failed: ${msg}`, "L2", criticVerdict, criticTarget, sig, nextFailures);
        return { escalated: true, record };
      }
    }

    withCodingWorkflowStore(this.stateDir, (store) =>
      this.updateRun(store, run.runId, {
        currentStepIndex: prevAgentIndex,
        ...(extraOutcomes.length > 0 ? { stepOutcomes: [...run.stepOutcomes, ...extraOutcomes] } : {}),
        reworkRounds: run.reworkRounds + 1,
        consecutiveFailures: nextFailures,
        lastErrorSignature: sig,
        activeTaskId: null,
        activeAgentId: null,
        error: failureDetail.slice(0, 1_000),
        summary: `Reworking from step ${run.steps[prevAgentIndex]!.id} (round ${run.reworkRounds + 1}/${run.budget.maxReworkRounds}${resetPerformed ? ", clean reset" : ""}).`,
      }),
    );
    return { escalated: false, feedback, resetPerformed };
  }

  private pauseForInput(
    run: WorkflowRunRecord,
    workflow: CodingWorkflow,
    reason: string,
    tier: "L0" | "L1" | "L2" | "L3",
    criticVerdict?: CriticVerdict,
    criticTarget?: string,
    errSig?: string,
    consecutiveFailures?: number,
  ): WorkflowRunRecord {
    const step = run.steps[run.currentStepIndex];
    const now = new Date().toISOString();
    return withCodingWorkflowStore(this.stateDir, (store) => {
      store.releaseHolderResourceLeases(run.runId);
      const continuity = assessGoal(workflow, store.evidence(workflow.workflowId, run.workspaceRoot));
      const scope = this.policyPort.evaluateScopeGuardrails(run.workspaceRoot, run.guardrails);
      const draft: WorkflowRunRecord = {
        ...run,
        status: "input_required",
        pendingApproval: {
          stepId: step?.id ?? `step_${run.currentStepIndex}`,
          reason: reason.slice(0, 600),
          tier,
          requestedAt: now,
        },
        error: reason.slice(0, 1_000),
        summary: reason.slice(0, 400),
      };
      const deliveryCard = this.policyPort.buildDeliveryCard({
        run: draft,
        workflow,
        goal: continuity,
        scope,
        criticVerdict,
        criticTarget,
      });
      return this.updateRun(store, run.runId, {
        status: "input_required",
        activeTaskId: null,
        activeAgentId: null,
        consecutiveFailures: consecutiveFailures ?? run.consecutiveFailures,
        ...(errSig ? { lastErrorSignature: errSig } : {}),
        pendingApproval: draft.pendingApproval,
        error: draft.error,
        summary: draft.summary,
        deliveryCard: deliveryCard as unknown as Record<string, unknown>,
      });
    });
  }

  private finalizeCompletedRun(
    run: WorkflowRunRecord,
    workflow: CodingWorkflow,
    scope: ScopeGuardEvaluation,
    criticVerdict?: CriticVerdict,
    criticTarget?: string,
  ): WorkflowRunRecord {
    const now = new Date().toISOString();
    return withCodingWorkflowStore(this.stateDir, (store) => {
      store.releaseHolderResourceLeases(run.runId);
      const continuity = assessGoal(workflow, store.evidence(workflow.workflowId, run.workspaceRoot));
      const summary = `Completed ${run.steps.length} step(s) under policy ${run.policy}.`;
      const completedDraft: WorkflowRunRecord = {
        ...run,
        status: "completed",
        summary,
        finishedAt: now,
      };
      const deliveryCard = this.policyPort.buildDeliveryCard({
        run: completedDraft,
        workflow,
        goal: continuity,
        scope,
        criticVerdict,
        criticTarget,
      });
      return this.updateRun(store, run.runId, {
        status: "completed",
        activeTaskId: null,
        activeAgentId: null,
        pendingApproval: null,
        resumeAfter: null,
        error: null,
        summary,
        deliveryCard: deliveryCard as unknown as Record<string, unknown>,
        finishedAt: now,
      });
    });
  }

  private updateRun(store: CodingWorkflowStore, runId: string, patch: Parameters<CodingWorkflowStore["updateRun"]>[1]): WorkflowRunRecord {
    const previous = patch.status ? store.getRunById(runId)?.status : undefined;
    const run = store.updateRun(runId, patch);
    // updateRun's SQLite statement has committed; no enclosing store transaction.
    if (patch.status && previous !== run.status) this.publishRun(run, previous);
    return run;
  }

  private publishRun(run: WorkflowRunRecord, previousStatus?: WorkflowRunRecord["status"]): void {
    this.eventBus?.publish({
      type: "workflow.run.status", correlationId: run.runId, node: run.nodeAlias,
      runId: run.runId, workflowId: run.workflowId, workspaceId: run.workspaceId,
      status: run.status, previousStatus,
    });
  }

  private async emitNotification(
    run: WorkflowRunRecord,
    event: "completed" | "input_required" | "failed" | "cancelled",
    reason?: string,
  ): Promise<void> {
    if (!this.notifier.active) return;
    try {
      const workflow = withCodingWorkflowStore(this.stateDir, (store) => store.getById(run.workflowId));
      await this.notifier.notify({
        event,
        runId: run.runId,
        workflowId: run.workflowId,
        workspaceId: run.workspaceId,
        node: run.nodeAlias,
        title: workflow?.title ?? run.workflowId,
        summary: run.summary ?? `Workflow run ${run.runId} entered ${event}.`,
        policy: run.policy,
        reason,
        timestamp: new Date().toISOString(),
      });
    } catch {
      // Notifications are strictly best-effort and never alter authoritative run state.
    }
  }
}

function validateStepSpecs(steps: readonly WorkflowStepSpec[]): void {
  const seen = new Set<string>();
  for (const step of steps) {
    if (!step.id || !/^[a-zA-Z0-9._:-]{1,64}$/.test(step.id)) {
      throw new Error(`Invalid workflow step id: ${step.id}`);
    }
    if (seen.has(step.id)) {
      throw new Error(`Duplicate workflow step id: ${step.id}`);
    }
    seen.add(step.id);
  }
}

function findLastWorkerTarget(steps: readonly WorkflowStepSpec[]): string | undefined {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (step.kind === "agent" && step.writeMode !== "read_only") {
      return step.target ?? "codex";
    }
  }
  return undefined;
}

function findRewindAgentStepIndex(steps: readonly WorkflowStepSpec[], currentIndex: number): number {
  const start = Math.min(currentIndex, steps.length - 1);
  for (let i = start; i >= 0; i -= 1) {
    if (steps[i]!.kind === "agent" && steps[i]!.writeMode !== "read_only") return i;
  }
  return -1;
}

export function createDefaultCommandExecutor(
  durableTasks?: Pick<DurableTaskManager, "available" | "start" | "get" | "cancel">,
): CommandExecutorPort {
  return {
    async run(request: CommandExecutionRequest): Promise<CommandExecutionResult> {
      const plan = prepareSandboxedCommand({ command: "/bin/sh", args: [request.sandboxProfile && request.sandboxProfile !== "none" ? "-c" : "-lc", request.command],
        workspaceRoot: request.workspaceRoot, cwd: request.cwd, profile: request.sandboxProfile });
      const execute = async (): Promise<CommandExecutionResult> => {
      if (durableTasks?.available) {
        const snapshot = await durableTasks.start({
          workspaceId: request.workspaceId,
          workspaceRoot: request.workspaceRoot,
          cwd: request.cwd,
          command: plan.sandboxed ? sandboxCommandLine(plan) : request.command,
        }, 1_000);
        if (snapshot.taskId) {
          request.onTaskStarted?.(snapshot.taskId, snapshot.runId);
          const deadline = Date.now() + (request.timeoutMs ?? 30 * 60_000);
          let sinceRevision: string | undefined;
          while (!request.signal.aborted && Date.now() < deadline) {
            const { view } = await waitForTaskChange(
              () => durableTasks.get(request.workspaceRoot, snapshot.taskId!, { acknowledge: false }),
              sinceRevision,
              {
                waitMs: Math.min(5_000, Math.max(200, deadline - Date.now())),
                signal: request.signal,
              },
            );
            sinceRevision = view.revision;
            if (view.status === "completed" || view.status === "failed" || view.status === "cancelled") {
              return {
                exitCode: view.result?.exitCode ?? (view.status === "completed" ? 0 : 1),
                output: view.error?.message ?? view.statusMessage ?? snapshot.output ?? "",
                taskId: snapshot.taskId,
                runId: view.runId,
              };
            }
          }
          if (request.signal.aborted) {
            await durableTasks.cancel(request.workspaceRoot, snapshot.taskId).catch(() => {});
            return { exitCode: null, output: "Cancelled.", taskId: snapshot.taskId, runId: snapshot.runId };
          }
          await durableTasks.cancel(request.workspaceRoot, snapshot.taskId).catch(() => {});
          return { exitCode: null, output: "Command timed out.", taskId: snapshot.taskId, runId: snapshot.runId, timedOut: true };
        }
        return {
          exitCode: snapshot.exitCode ?? 0,
          output: snapshot.output,
          runId: snapshot.runId,
        };
      }

      try {
        const { stdout, stderr } = await execFileAsync(plan.command, plan.args, {
          env: plan.env,
          cwd: request.cwd,
          timeout: request.timeoutMs ?? 5 * 60_000,
          maxBuffer: 4 * 1024 * 1024,
          signal: request.signal,
        });
        return { exitCode: 0, output: `${stdout}${stderr}` };
      } catch (error) {
        const err = error as { code?: number | string; stdout?: string; stderr?: string; killed?: boolean; message?: string };
        return {
          exitCode: typeof err.code === "number" ? err.code : 1,
          output: `${err.stdout ?? ""}${err.stderr ?? ""}` || err.message || "Command failed.",
          timedOut: Boolean(err.killed),
        };
      }
      };
      try { return { ...await execute(), sandboxEvidence: plan.evidence }; }
      finally { plan.cleanup(); }
    },
  };
}

export async function defaultArchitectureCheck(workspaceRoot: string): Promise<{ ok: boolean; errors: string[] }> {
  if (!existsSync(join(workspaceRoot, ".devspace-architecture.json"))) return { ok: true, errors: [] };
  try {
    const manager = new ArchitectureModelManager();
    const issues = await manager.validate(workspaceRoot);
    const errors = (issues ?? [])
      .filter((item) => item.severity === "error")
      .map((item) => `${item.code}: ${item.message}`);
    return { ok: errors.length === 0, errors };
  } catch (error) {
    return { ok: false, errors: [`architecture-checker-unavailable: ${error instanceof Error ? error.message : String(error)}`] };
  }
}
