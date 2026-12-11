import type { CouncilRecord } from "../../coding-workflow-types.js";
export type WorkflowPolicy = "guarded-coding" | "direct" | "research-iteration" | "custom";
export type WorkflowStatus = "working" | "waiting" | "input_required" | "completed" | "failed" | "cancelled";

export interface WorkflowStepSpec {
  id: string;
  kind: "command" | "agent" | "verify" | "review" | "approval";
  title?: string;
  target?: string;
  command?: string;
  criticTarget?: string;
  governanceTier?: string;
}

export interface WorkflowStepOutcome {
  approval?: { actorSource: "human_console" | "mcp_agent"; decision: "approve" | "reject"; candidateBinding?: string };
  stepId: string;
  kind: string;
  status: string;
  attempts: number;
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
  runId: string;
  workflowId: string;
  workspaceRoot: string;
  workspaceId?: string;
  nodeAlias?: string;
  policy: WorkflowPolicy;
  status: WorkflowStatus;
  currentStepIndex: number;
  steps: WorkflowStepSpec[];
  stepOutcomes: WorkflowStepOutcome[];
  reworkRounds: number;
  budget: { maxReworkRounds: number; maxWallMs: number };
  pendingApproval?: {
    stepId: string;
    reason: string;
    tier: string;
    requestedAt: string;
  };
  summary?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface DeliveryCard {
  runId: string;
  workflowId: string;
  policy: WorkflowPolicy;
  status: WorkflowStatus;
  goal: string;
  summary: string;
  riskLevel: "low" | "medium" | "high";
  diff: {
    changedFiles: string[];
    addedLines: number;
    deletedLines: number;
    outsideAllowlist: string[];
    touchedTests: string[];
    diffPreview?: string;
  };
  verification: {
    goalStatus: string;
    verifiedCriteriaCount: number;
    totalCriteriaCount: number;
    remainingCriteria: string[];
    checksRun: Array<{ stepId: string; command?: string; exitCode?: number; status: string }>;
  };
  critic: {
    status: "passed" | "blocked" | "skipped";
    target?: string;
    blockingCount: number;
    nitCount: number;
    summary?: string;
  };
  reworkRounds: number;
  nextAction: string;
}

export interface WorkflowRunStatusView {
  run: WorkflowRunRecord;
  workflow: { workflowId: string; title: string; goal: string; acceptanceCriteria: string[] };
  deliveryCard: DeliveryCard;
}

export interface WorkflowConfig {
  available: boolean;
  councilAvailable?: boolean;
  nodeAlias: string | null;
  allowedRoots: string[];
  subagentsEnabled: boolean;
  workers: Array<{ id: string; enabled: boolean; available: boolean; model?: string; reason?: string }>;
  nodes: Array<{ id: string; alias?: string; kind: string; health: string; os?: string }>;
}

export type ThreadItem =
  | { kind: "council"; id: string; updatedAt: string; council: CouncilRecord }
  | { kind: "run"; id: string; updatedAt: string; run: WorkflowRunRecord };
