import { contentDigest, ignoredFiles, integrityGit } from "./workspace-integrity.js";
import type {
  WorkflowPolicyPort,
  RiskLevel,
  WorkspaceDiffSummary,
  ScopeGuardEvaluation,
  CriticFindingSeverity,
  CriticBlockCategory,
  CriticFinding,
  CriticVerdict,
  DeliveryCard,
} from "./workflow-policy-port.js";
export type {
  WorkflowPolicyPort,
  RiskLevel,
  WorkspaceDiffSummary,
  ScopeGuardEvaluation,
  CriticFindingSeverity,
  CriticBlockCategory,
  CriticFinding,
  CriticVerdict,
  DeliveryCard,
} from "./workflow-policy-port.js";
import { mapRunStatusToMcpTask } from "./workflow-task-status.js";
export { mapRunStatusToMcpTask } from "./workflow-task-status.js";
export { errorSignature, classifyProviderError } from "./workflow-runtime-utils.js";
import { readFileSync, lstatSync } from "node:fs";
import { join } from "node:path";
import type {
  CodingWorkflow,
  WorkflowRunBudget,
  WorkflowRunGuardrails,
  WorkflowRunPolicy,
  WorkflowRunRecord,
} from "./coding-workflow-types.js";
import type { GoalContinuity } from "./goal-continuity.js";

/**
 * Safe defaults per policy — never hardcoded global ceilings. Callers can
 * explicitly widen budgets or guardrails for iterative research or refactors.
 */
export function resolvePolicyDefaults(
  policy: WorkflowRunPolicy,
  budgetOverrides: Partial<WorkflowRunBudget> = {},
  guardrailOverrides: Partial<WorkflowRunGuardrails> = {},
): { budget: WorkflowRunBudget; guardrails: WorkflowRunGuardrails } {
  const baseBudget: Record<WorkflowRunPolicy, WorkflowRunBudget> = {
    direct: {
      maxWallMs: 60 * 60_000,
      maxReworkRounds: 1,
      maxConsecutiveFailures: 2,
      maxAgentTurns: 6,
    },
    "guarded-coding": {
      maxWallMs: 45 * 60_000,
      maxReworkRounds: 2,
      maxConsecutiveFailures: 2,
      maxAgentTurns: 10,
    },
    "research-iteration": {
      maxWallMs: 6 * 60 * 60_000,
      maxReworkRounds: 6,
      maxConsecutiveFailures: 3,
      maxAgentTurns: 24,
    },
    custom: {
      maxWallMs: 2 * 60 * 60_000,
      maxReworkRounds: 3,
      maxConsecutiveFailures: 3,
      maxAgentTurns: 12,
    },
  };

  const baseGuardrails: Record<WorkflowRunPolicy, WorkflowRunGuardrails> = {
    direct: {
      allowTestEdits: true,
      enforceArchitecture: false,
      riskAdaptiveReview: false,
    },
    "guarded-coding": {
      maxDiffFiles: 8,
      maxDiffLines: 300,
      allowTestEdits: false,
      enforceArchitecture: true,
      riskAdaptiveReview: true,
    },
    "research-iteration": {
      allowTestEdits: true,
      enforceArchitecture: false,
      riskAdaptiveReview: false,
    },
    custom: {
      allowTestEdits: true,
      enforceArchitecture: true,
      riskAdaptiveReview: true,
    },
  };

  return {
    budget: {
      ...baseBudget[policy],
      ...(budgetOverrides.maxWallMs !== undefined ? { maxWallMs: Math.max(10_000, Math.trunc(budgetOverrides.maxWallMs)) } : {}),
      ...(budgetOverrides.maxReworkRounds !== undefined ? { maxReworkRounds: Math.max(0, Math.trunc(budgetOverrides.maxReworkRounds)) } : {}),
      ...(budgetOverrides.maxConsecutiveFailures !== undefined ? { maxConsecutiveFailures: Math.max(1, Math.trunc(budgetOverrides.maxConsecutiveFailures)) } : {}),
      ...(budgetOverrides.maxAgentTurns !== undefined ? { maxAgentTurns: Math.max(1, Math.trunc(budgetOverrides.maxAgentTurns)) } : {}),
    },
    guardrails: {
      ...baseGuardrails[policy],
      ...guardrailOverrides,
    },
  };
}

export function isTestFilePath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/");
  return /(?:^|\/)(?:tests?|__tests__|specs?)\//.test(normalized)
    || /\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(normalized)
    || /_test\.(?:py|go|rs)$/i.test(normalized)
    || /(?:^|\/)test_[^/]+\.py$/i.test(normalized);
}

export function matchesAllowedPaths(filePath: string, allowedPaths: readonly string[]): boolean {
  if (allowedPaths.length === 0) return true;
  const normalized = filePath.replace(/\\/g, "/").replace(/^\.\//, "");
  return allowedPaths.some((raw) => {
    const prefix = raw.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
    if (!prefix || prefix === ".") return true;
    return normalized === prefix || normalized.startsWith(`${prefix}/`);
  });
}

export function inspectWorkspaceDiff(
  workspaceRoot: string,
  allowedPaths: readonly string[] = [],
): WorkspaceDiffSummary {
  const git = (...args: string[]): string => integrityGit(workspaceRoot, ...args);
  const ignored = ignoredFiles(workspaceRoot);
  const binaryFiles: string[] = [];
  const oversizeFiles: string[] = [];
  const errors: string[] = [];

  const numstat = git("diff", "--numstat", "HEAD").trim();
  const changedSet = new Set<string>();
  let addedLines = 0;
  let deletedLines = 0;

  if (numstat) {
    for (const line of numstat.split("\n")) {
      const parts = line.split("\t");
      if (parts.length < 3) continue;
      if (parts[0] === "-") binaryFiles.push(parts.slice(2).join("\t"));
      const add = Number.parseInt(parts[0]!, 10);
      const del = Number.parseInt(parts[1]!, 10);
      if (Number.isFinite(add)) addedLines += add;
      if (Number.isFinite(del)) deletedLines += del;
      const file = parts.slice(2).join("\t").trim();
      if (file) changedSet.add(file);
    }
  }

  const untrackedRaw = git("ls-files", "-z", "--others", "--exclude-standard");
  const untrackedFiles = untrackedRaw
    ? untrackedRaw.split("\0").filter(Boolean)
    : [];
  const untrackedPreviews: string[] = [];
  for (const file of [...untrackedFiles, ...ignored]) {
    changedSet.add(file);
    try {
      const full = join(workspaceRoot, file);
      const st = lstatSync(full);
      if (!st.isFile()) { errors.push(`Unsupported file: ${file}`); continue; }
      if (st.size > 128 * 1024) oversizeFiles.push(file);
      if (st.size > 2 * 1024 * 1024) continue;
      const content = readFileSync(full, "utf8");
      if (content.includes("\u0000")) { binaryFiles.push(file); continue; }
      const lines = content === "" ? [] : content.replace(/\n$/, "").split("\n");
      addedLines += lines.length;
      if (untrackedPreviews.length < 8) {
        const snippet = lines.slice(0, 60).map((l) => `+${l}`).join("\n");
        untrackedPreviews.push(`diff --git a/${file} b/${file}\nnew file\n--- /dev/null\n+++ b/${file}\n${snippet}`);
      }
    } catch {
      errors.push(`Unreadable file: ${file}`);
    }
  }

  const changedFiles = [...changedSet].sort();
  const touchedTests = changedFiles.filter(isTestFilePath);
  const outsideAllowlist = allowedPaths.length
    ? changedFiles.filter((file) => !matchesAllowedPaths(file, allowedPaths))
    : [];
  const trackedDiff = git("diff", "HEAD");
  const diffPreview = [trackedDiff, ...untrackedPreviews].filter(Boolean).join("\n").slice(0, 24_000);

  return {
    changedFiles,
    ignoredFiles: ignored,
    ignoredDigest: contentDigest(workspaceRoot, ignored),
    binaryFiles,
    oversizeFiles,
    errors,
    untrackedFiles,
    addedLines,
    deletedLines,
    totalLines: addedLines + deletedLines,
    touchedTests,
    outsideAllowlist,
    diffPreview,
  };
}

export function evaluateScopeGuardrails(
  workspaceRoot: string,
  guardrails: WorkflowRunGuardrails,
): ScopeGuardEvaluation {
  let diff: WorkspaceDiffSummary;
  try { diff = inspectWorkspaceDiff(workspaceRoot, guardrails.allowedPaths ?? []); }
  catch (error) {
    return { ok: false, riskLevel: "high", violations: [`git_diff_unavailable: ${String(error)}`], warnings: [],
      diff: { changedFiles: [], untrackedFiles: [], addedLines: 0, deletedLines: 0, totalLines: 0, touchedTests: [], outsideAllowlist: [], diffPreview: "" } };
  }
  const violations: string[] = [];
  const warnings: string[] = [];
  if (diff.ignoredFiles?.length) violations.push(`Ignored inputs require review: ${diff.ignoredFiles.join(", ")}`);
  if (diff.binaryFiles?.length) violations.push(`Binary files require review: ${diff.binaryFiles.join(", ")}`);
  if (diff.oversizeFiles?.length) violations.push(`Oversize files require review: ${diff.oversizeFiles.join(", ")}`);
  violations.push(...(diff.errors ?? []));

  if (diff.outsideAllowlist.length > 0) {
    violations.push(
      `Modified files outside allowedPaths: ${diff.outsideAllowlist.slice(0, 10).join(", ")}`,
    );
  }
  if (guardrails.allowTestEdits === false && diff.touchedTests.length > 0) {
    violations.push(
      `Test tampering guard triggered (allowTestEdits=false): ${diff.touchedTests.slice(0, 10).join(", ")}`,
    );
  }

  const highRiskPath = diff.changedFiles.some((file) =>
    /(?:auth|oauth|security|permission|policy|migration|schema|deploy|docker|robot|hardware|architecture)/i.test(file),
  );
  const exceedsFiles = guardrails.maxDiffFiles !== undefined && diff.changedFiles.length > guardrails.maxDiffFiles;
  const exceedsLines = guardrails.maxDiffLines !== undefined && diff.totalLines > guardrails.maxDiffLines;

  if (exceedsFiles) {
    warnings.push(`Changed ${diff.changedFiles.length} files (soft risk threshold: ${guardrails.maxDiffFiles}).`);
  }
  if (exceedsLines) {
    warnings.push(`Changed ${diff.totalLines} lines (soft risk threshold: ${guardrails.maxDiffLines}).`);
  }

  let riskLevel: RiskLevel = "low";
  if (violations.length > 0 || highRiskPath || exceedsFiles || exceedsLines) {
    riskLevel = "high";
  } else if (diff.changedFiles.length >= 2 || diff.totalLines >= 40) {
    riskLevel = "medium";
  }

  return {
    ok: violations.length === 0,
    riskLevel,
    violations,
    warnings,
    diff,
  };
}

export function shouldRunHeterogeneousCritic(input: {
  policy: WorkflowRunPolicy;
  guardrails: WorkflowRunGuardrails;
  riskLevel: RiskLevel;
  changedFilesCount: number;
  explicitReviewStep: boolean;
}): boolean {
  if (input.explicitReviewStep) return true;
  if (!input.guardrails.riskAdaptiveReview) return false;
  if (input.changedFilesCount === 0) return false;
  return input.riskLevel === "medium" || input.riskLevel === "high";
}

export function buildCriticPrompt(input: {
  goal: string;
  constraints: readonly string[];
  acceptanceCriteria: readonly string[];
  verificationSummary: string;
  diff: WorkspaceDiffSummary;
}): string {
  return [
    "You are an independent adversarial Critic reviewing another agent's work.",
    "Do NOT edit files. Evaluate strictly against hard defects; style preferences are NIT and never BLOCK.",
    "",
    `Original Goal: ${input.goal}`,
    input.constraints.length ? `Constraints:\n- ${input.constraints.join("\n- ")}` : "",
    input.acceptanceCriteria.length ? `Acceptance Criteria:\n- ${input.acceptanceCriteria.join("\n- ")}` : "",
    `Observed Verification:\n${input.verificationSummary}`,
    `Changed Files (${input.diff.changedFiles.length}, +${input.diff.addedLines}/-${input.diff.deletedLines}):`,
    input.diff.changedFiles.join("\n") || "(none)",
    "",
    "Diff Preview:",
    input.diff.diffPreview || "(empty diff)",
    "",
    "Respond ONLY with JSON matching:",
    '{"decision":"PASS"|"BLOCK","summary":"...","findings":[{"severity":"BLOCK"|"NIT","category":"scope_violation"|"anti_cheat"|"real_defect","file":"path","line":1,"message":"..."}]}',
    "Rules: BLOCK is ONLY permitted for (1) scope_violation (unrequested features/unrelated refactor), (2) anti_cheat (hardcoded pass, swallowed errors, weakened assertions), or (3) real_defect (concrete bug, race, leak, or contract break) with file evidence.",
  ].filter(Boolean).join("\n");
}

/**
 * Parse Critic output strictly separating hard BLOCK findings (requiring valid
 * category + file evidence) from non-blocking NIT suggestions.
 */
export function parseCriticVerdict(rawOutput: string): CriticVerdict {
  const trimmed = rawOutput.trim();
  const jsonMatch = trimmed.match(/\{[\s\S]*\}/);
  if (!jsonMatch) {
    return {
      decision: "PASS",
      findings: [],
      blockingFindings: [],
      nits: [],
      summary: trimmed.slice(0, 400) || "Critic returned no structured blocking findings.",
    };
  }
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(jsonMatch[0]) as Record<string, unknown>;
  } catch {
    return {
      decision: "PASS",
      findings: [],
      blockingFindings: [],
      nits: [],
      summary: trimmed.slice(0, 400),
    };
  }

  const validCategories = new Set<CriticBlockCategory>(["scope_violation", "anti_cheat", "real_defect"]);
  const rawFindings = Array.isArray(parsed.findings) ? parsed.findings : [];
  const findings: CriticFinding[] = [];
  for (const item of rawFindings) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const message = typeof obj.message === "string" ? obj.message.trim() : "";
    if (!message) continue;
    const rawSeverity = String(obj.severity ?? "NIT").toUpperCase();
    const rawCategory = typeof obj.category === "string" ? obj.category : undefined;
    const file = typeof obj.file === "string" && obj.file.trim() ? obj.file.trim() : undefined;
    const line = typeof obj.line === "number" && Number.isInteger(obj.line) && obj.line > 0 ? obj.line : undefined;

    // Enforce anti-bike-shedding rule: BLOCK must carry a valid hard category AND file evidence.
    const isHardBlock = rawSeverity === "BLOCK"
      && rawCategory !== undefined
      && validCategories.has(rawCategory as CriticBlockCategory)
      && Boolean(file);

    findings.push({
      severity: isHardBlock ? "BLOCK" : "NIT",
      ...(rawCategory && validCategories.has(rawCategory as CriticBlockCategory)
        ? { category: rawCategory as CriticBlockCategory }
        : {}),
      ...(file ? { file } : {}),
      ...(line ? { line } : {}),
      message,
    });
  }

  const blockingFindings = findings.filter((f) => f.severity === "BLOCK");
  const nits = findings.filter((f) => f.severity === "NIT");
  const decision: "PASS" | "BLOCK" = blockingFindings.length > 0 ? "BLOCK" : "PASS";
  const summary = typeof parsed.summary === "string" && parsed.summary.trim()
    ? parsed.summary.trim().slice(0, 600)
    : decision === "BLOCK"
      ? `Critic blocked with ${blockingFindings.length} hard finding(s).`
      : `Critic passed (${nits.length} non-blocking NIT(s)).`;

  return { decision, findings, blockingFindings, nits, summary };
}

export function buildDeliveryCard(input: {
  run: WorkflowRunRecord;
  workflow: CodingWorkflow;
  goal?: GoalContinuity;
  scope?: ScopeGuardEvaluation;
  criticVerdict?: CriticVerdict;
  criticTarget?: string;
}): DeliveryCard {
  const { mcpTaskStatus, mcpIsError } = mapRunStatusToMcpTask(input.run.status);
  const diff = input.scope?.diff ?? inspectWorkspaceDiff(input.run.workspaceRoot, input.run.guardrails.allowedPaths ?? []);
  const checksRun = input.run.stepOutcomes
    .filter((outcome) => outcome.kind === "verify" || outcome.kind === "command")
    .map((outcome) => ({
      stepId: outcome.stepId,
      command: input.run.steps.find((s) => s.id === outcome.stepId)?.command,
      exitCode: outcome.exitCode,
      status: outcome.status,
    }));

  const lastReviewOutcome = [...input.run.stepOutcomes]
    .reverse()
    .find((outcome) => outcome.kind === "review" && outcome.criticDecision);
  const criticStatus = input.criticVerdict
    ? input.criticVerdict.decision === "BLOCK" ? "blocked" : "passed"
    : lastReviewOutcome?.criticDecision
      ? lastReviewOutcome.criticDecision === "BLOCK" ? "blocked" : "passed"
      : "skipped";
  const resolvedCriticTarget = input.criticTarget ?? lastReviewOutcome?.criticTarget;
  const resolvedCriticBlocks = input.criticVerdict?.blockingFindings.length ?? lastReviewOutcome?.criticBlocks ?? 0;
  const resolvedCriticNits = input.criticVerdict?.nits.length ?? lastReviewOutcome?.criticNits ?? 0;
  const resolvedCriticSummary = input.criticVerdict?.summary ?? lastReviewOutcome?.summary;

  const nextAction = input.run.status === "completed"
    ? "Review diff summary and merge or archive."
    : input.run.status === "input_required"
      ? `Operator decision required: ${input.run.pendingApproval?.reason ?? input.run.error ?? "inspect run status"}`
      : input.run.status === "waiting"
        ? `Waiting until ${input.run.resumeAfter ?? "resource/rate-limit recovery"}.`
        : input.run.status === "working"
          ? `Executing step ${input.run.currentStepIndex + 1}/${input.run.steps.length}.`
          : input.run.error ?? "Inspect failure receipt.";

  return {
    schemaVersion: 1,
    runId: input.run.runId,
    workflowId: input.workflow.workflowId,
    policy: input.run.policy,
    status: input.run.status,
    mcpTaskStatus,
    mcpIsError,
    goal: input.workflow.goal,
    summary: input.run.summary ?? input.workflow.checkpoint.summary,
    riskLevel: input.scope?.riskLevel ?? "low",
    diff: {
      changedFiles: diff.changedFiles.slice(0, 50),
      addedLines: diff.addedLines,
      deletedLines: diff.deletedLines,
      outsideAllowlist: diff.outsideAllowlist.slice(0, 20),
      touchedTests: diff.touchedTests.slice(0, 20),
      ...(diff.diffPreview ? { diffPreview: diff.diffPreview.slice(0, 12_000) } : {}),
    },
    verification: {
      goalStatus: input.goal?.status ?? "unknown",
      verifiedCriteriaCount: input.goal?.verifiedCriteria.length ?? 0,
      totalCriteriaCount: input.workflow.acceptanceCriteria.length,
      remainingCriteria: input.goal?.remaining ?? [],
      checksRun,
    },
    critic: {
      status: criticStatus,
      ...(resolvedCriticTarget ? { target: resolvedCriticTarget } : {}),
      blockingCount: resolvedCriticBlocks,
      nitCount: resolvedCriticNits,
      ...(resolvedCriticSummary ? { summary: resolvedCriticSummary } : {}),
    },
    reworkRounds: input.run.reworkRounds,
    nextAction,
    generatedAt: new Date().toISOString(),
  };
}

export const defaultGuardedCodingPolicy: WorkflowPolicyPort = {
  resolvePolicyDefaults,
  evaluateScopeGuardrails,
  shouldRunHeterogeneousCritic,
  buildCriticPrompt,
  parseCriticVerdict,
  buildDeliveryCard,
};
