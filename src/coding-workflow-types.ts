import type { CommandSandboxProfile, CommandSandboxEvidence } from "./command-sandbox.js";
import type { ExecutionErrorCode } from "./workflow-runtime-utils.js";
export type CodingWorkflowStatus = "active" | "blocked" | "completed" | "cancelled";

export type WorkflowRunStatus =
  | "working"
  | "waiting"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export type WorkflowRunPolicy =
  | "direct"
  | "guarded-coding"
  | "research-iteration"
  | "custom";

export type WorkflowStepKind =
  | "command"
  | "agent"
  | "verify"
  | "review"
  | "approval";

export interface WorkflowStepSpec {
  sandboxProfile?: CommandSandboxProfile;
  id: string;
  kind: WorkflowStepKind;
  title?: string;
  /** Command string for `command` or `verify` steps. */
  command?: string;
  workingDirectory?: string;
  /** Agent target/provider (`codex`, `claude`, `gemini`, profile name, or `api:<provider>`). */
  target?: string;
  /** Prompt/instruction for `agent` or `review` steps. */
  prompt?: string;
  model?: string;
  effort?: string;
  writeMode?: "workspace_write" | "read_only";
  /** For `review` steps: explicit critic target; must differ from workerTarget when heterogeneous. */
  criticTarget?: string;
  workerTarget?: string;
  /** For `approval` steps: human-readable authorization question and governance tier. */
  approvalReason?: string;
  governanceTier?: "L0" | "L1" | "L2" | "L3";
  /** Optional resource lease key to hold during this step (e.g. `node:4090:gpu`). */
  resourceKey?: string;
  resourceCapacity?: number;
  /** Optional stage timeout override in milliseconds. */
  timeoutMs?: number;
  /** Optional step-level retry limit for transient failures. */
  maxAttempts?: number;
}

export interface WorkflowRunBudget {
  maxWallMs: number;
  maxReworkRounds: number;
  maxConsecutiveFailures: number;
  maxAgentTurns: number;
}

export interface WorkflowRunGuardrails {
  requireIsolatedWorktree?: boolean;
  sandboxProfile?: CommandSandboxProfile;
  allowedPaths?: string[];
  maxDiffFiles?: number;
  maxDiffLines?: number;
  allowTestEdits?: boolean;
  enforceArchitecture?: boolean;
  riskAdaptiveReview?: boolean;
  criticTarget?: string;
}

export interface WorkflowStepOutcome {
  approval?: {
    actorSource: "human_console" | "mcp_agent";
    decision: "approve" | "reject";
    approvedAt: string;
    gateId: string;
    candidateBinding?: string;
  };
  sandboxEvidence?: CommandSandboxEvidence;
  errorCode?: ExecutionErrorCode;
  retryable?: boolean;
  provider?: string;
  terminationConfirmed?: boolean;
  stepId: string;
  kind: WorkflowStepKind;
  status: "completed" | "failed" | "waiting" | "input_required" | "skipped" | "cancelled";
  attempts: number;
  taskId?: string;
  agentId?: string;
  evidenceEventId?: string;
  exitCode?: number;
  summary?: string;
  error?: string;
  criticDecision?: "PASS" | "BLOCK";
  criticTarget?: string;
  criticBlocks?: number;
  criticNits?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface WorkflowRunRecord {
  /** Frozen at creation; legacy runs without this cannot reset. */
  readonly baselineSha?: string;
  readonly ignoredSnapshot?: string;
  runId: string;
  workflowId: string;
  workspaceRoot: string;
  workspaceId?: string;
  nodeAlias?: string;
  policy: WorkflowRunPolicy;
  status: WorkflowRunStatus;
  currentStepIndex: number;
  steps: WorkflowStepSpec[];
  stepOutcomes: WorkflowStepOutcome[];
  budget: WorkflowRunBudget;
  guardrails: WorkflowRunGuardrails;
  reworkRounds: number;
  consecutiveFailures: number;
  lastErrorSignature?: string;
  activeTaskId?: string;
  activeAgentId?: string;
  pendingApproval?: {
    stepId: string;
    reason: string;
    tier: "L0" | "L1" | "L2" | "L3";
    requestedAt: string;
  };
  resumeAfter?: string;
  summary?: string;
  error?: string;
  deliveryCard?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface ResourceLease {
  leaseId: string;
  resourceKey: string;
  holderId: string;
  nodeId?: string;
  capacity: number;
  expiresAt: string;
  createdAt: string;
}

export type CouncilStatus = "running" | "ready" | "dispatched" | "failed" | "cancelled";
export type CouncilMode = "full" | "fast" | "debate";
export type CouncilScopeMode = "workspace" | "brainstorm";
export type CouncilPhase = "round1" | "critique" | "round2" | "ready" | "dispatched" | "failed" | "cancelled";
export interface CouncilPeerCritique {
  reviewerLabel: string; reviewerTarget: string; targetLabel: string; strongest: string;
  fatalFlaw: string; ranking: string[]; durationMs: number; error?: string;
}
export interface CouncilRoundSnapshot {
  roundNo: number; steeringPrompt?: string; proposals: CouncilProposal[];
  labelMap: Record<string, string>; peerCritiques: CouncilPeerCritique[];
  contract?: ExecutionContract; finishedAt: string;
}

export interface CouncilProposal {
  planSteps?: string[];
  anonLabel?: string;
  target: string;
  status: "completed" | "failed";
  rootCause: string;
  minimalPlan: string;
  allowedPaths: string[];
  risks: string[];
  verifyCommand?: string;
  rawText: string;
  durationMs: number;
  error?: string;
}

export interface ExecutionContract {
  unanimous?: string[];
  title: string;
  goal: string;
  summary: string;
  allowedPaths: string[];
  maxDiffFiles: number;
  maxDiffLines: number;
  verifyCommand?: string;
  acceptanceCriteria: string[];
  disagreements: string[];
  recommendedWorker?: string;
  recommendedCritic?: string;
}

export interface CouncilRecord {
  scopeMode: CouncilScopeMode;
  phase: CouncilPhase;
  currentRound: number;
  locale: "zh" | "en";
  steeringPrompt?: string;
  labelMap: Record<string, string>;
  peerCritiques: CouncilPeerCritique[];
  rounds: CouncilRoundSnapshot[];
  councilId: string;
  workspaceRoot: string;
  nodeAlias?: string;
  prompt: string;
  mode: CouncilMode;
  participants: string[];
  chairTarget?: string;
  status: CouncilStatus;
  proposals: CouncilProposal[];
  contract?: ExecutionContract;
  dispatchedRunId?: string;
  summary?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface CodingWorkflowCheckpoint {
  summary: string;
  phase: string;
  completedSteps: string[];
  nextSteps: string[];
  blockers: string[];
  checks: string[];
  taskIds: string[];
  /** Criterion references to observed verification events, not model-reported checks. */
  criterionEvidence?: Array<{ criterion: number; eventId: string }>;
  /** Explicitly associated Subagent handles; never infer unrelated agents. */
  agentIds?: string[];
  gitHead?: string;
  gitStatus?: string;
}

export interface WorkflowExecutionEvidence {
  eventId: string;
  workflowId: string;
  kind: "command" | "verification" | "edit";
  status: "working" | "running" | "input_required" | "completed" | "failed" | "cancelled" | "unknown";
  runId?: string;
  taskId?: string;
  sessionId?: number;
  exitCode?: number;
  command?: string;
  workingDirectory?: string;
  workspaceId?: string;
  nodeAlias?: string;
  source?: "exec_command" | "task_receipt" | "process_receipt" | "apply_patch" | "semantic_edit";
  verificationScope?: string[];
  fingerprint?: string;
  stale?: boolean;
  observedAt: string;
}

export interface CodingWorkflow {
  workflowId: string;
  workspaceRoot: string;
  /** Stable session identity for cross-conversation recovery; optional for legacy records. */
  workspaceId?: string;
  title: string;
  goal: string;
  acceptanceCriteria: string[];
  constraints: string[];
  status: CodingWorkflowStatus;
  revision: number;
  checkpoint: CodingWorkflowCheckpoint;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowEvent {
  revision: number;
  status: CodingWorkflowStatus;
  checkpoint: CodingWorkflowCheckpoint;
  createdAt: string;
}

