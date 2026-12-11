import type {
  CodingWorkflow,
  WorkflowRunBudget,
  WorkflowRunGuardrails,
  WorkflowRunPolicy,
  WorkflowRunRecord,
} from "./coding-workflow-types.js";
import type { GoalContinuity } from "./goal-continuity.js";

export type RiskLevel = "low" | "medium" | "high";

export interface WorkspaceDiffSummary {
  ignoredFiles?: string[];
  ignoredDigest?: string;
  binaryFiles?: string[];
  oversizeFiles?: string[];
  errors?: string[];
  changedFiles: string[];
  untrackedFiles: string[];
  addedLines: number;
  deletedLines: number;
  totalLines: number;
  touchedTests: string[];
  outsideAllowlist: string[];
  diffPreview: string;
}

export interface ScopeGuardEvaluation {
  ok: boolean;
  riskLevel: RiskLevel;
  violations: string[];
  warnings: string[];
  diff: WorkspaceDiffSummary;
}

export type CriticFindingSeverity = "BLOCK" | "NIT";
export type CriticBlockCategory = "scope_violation" | "anti_cheat" | "real_defect";

export interface CriticFinding {
  severity: CriticFindingSeverity;
  category?: CriticBlockCategory;
  file?: string;
  line?: number;
  message: string;
}

export interface CriticVerdict {
  decision: "PASS" | "BLOCK";
  findings: CriticFinding[];
  blockingFindings: CriticFinding[];
  nits: CriticFinding[];
  summary: string;
}

export interface DeliveryCard {
  schemaVersion: 1;
  runId: string;
  workflowId: string;
  policy: WorkflowRunPolicy;
  status: WorkflowRunRecord["status"];
  mcpTaskStatus: "working" | "input_required" | "completed" | "failed" | "cancelled";
  mcpIsError: boolean;
  goal: string;
  summary: string;
  riskLevel: RiskLevel;
  diff: {
    changedFiles: string[];
    addedLines: number;
    deletedLines: number;
    outsideAllowlist: string[];
    touchedTests: string[];
    diffPreview?: string;
  };
  verification: {
    goalStatus: GoalContinuity["status"] | "unknown";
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
  generatedAt: string;
}

/** Policy decisions only; execution, isolation, leases and approvals stay in Runtime. */
export interface WorkflowPolicyPort {
  resolvePolicyDefaults(
    policy: WorkflowRunPolicy,
    budgetOverrides?: Partial<WorkflowRunBudget>,
    guardrailOverrides?: Partial<WorkflowRunGuardrails>,
  ): { budget: WorkflowRunBudget; guardrails: WorkflowRunGuardrails };
  evaluateScopeGuardrails(
    workspaceRoot: string,
    guardrails: WorkflowRunGuardrails,
  ): ScopeGuardEvaluation;
  shouldRunHeterogeneousCritic(input: {
    policy: WorkflowRunPolicy;
    guardrails: WorkflowRunGuardrails;
    riskLevel: RiskLevel;
    changedFilesCount: number;
    explicitReviewStep: boolean;
  }): boolean;
  buildCriticPrompt(input: {
    goal: string;
    constraints: readonly string[];
    acceptanceCriteria: readonly string[];
    verificationSummary: string;
    diff: WorkspaceDiffSummary;
  }): string;
  parseCriticVerdict(rawOutput: string): CriticVerdict;
  buildDeliveryCard(input: {
    run: WorkflowRunRecord;
    workflow: CodingWorkflow;
    goal?: GoalContinuity;
    scope?: ScopeGuardEvaluation;
    criticVerdict?: CriticVerdict;
    criticTarget?: string;
  }): DeliveryCard;
}
