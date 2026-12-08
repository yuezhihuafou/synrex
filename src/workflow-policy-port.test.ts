import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WorkflowRuntime } from "./workflow-runtime.js";
import type { WorkflowPolicyPort } from "./workflow-policy-port.js";
import {
  defaultGuardedCodingPolicy,
  errorSignature as legacySignature,
  classifyProviderError as legacyClassifier,
  mapRunStatusToMcpTask as legacyMapping,
} from "./guarded-coding.js";
import { mapRunStatusToMcpTask } from "./workflow-task-status.js";
import { errorSignature, classifyProviderError } from "./workflow-runtime-utils.js";

test("Runtime consumes an independent minimal policy port and preserves approval ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "synrex-policy-port-"));
  const calls: string[] = [];
  const policy: WorkflowPolicyPort = {
    resolvePolicyDefaults(policy) {
      calls.push(policy);
      return {
        budget: { maxWallMs: 123_000, maxReworkRounds: 0, maxConsecutiveFailures: 1, maxAgentTurns: 1 },
        guardrails: { allowTestEdits: true, enforceArchitecture: false, riskAdaptiveReview: false },
      };
    },
    evaluateScopeGuardrails() {
      calls.push("scope");
      return { ok: true, riskLevel: "low", violations: [], warnings: [], diff: {
        changedFiles: [], untrackedFiles: [], addedLines: 0, deletedLines: 0,
        totalLines: 0, touchedTests: [], outsideAllowlist: [], diffPreview: "",
      } };
    },
    shouldRunHeterogeneousCritic() { throw new Error("Unexpected review decision"); },
    buildCriticPrompt() { throw new Error("Unexpected critic prompt"); },
    parseCriticVerdict() { throw new Error("Unexpected critic verdict"); },
    buildDeliveryCard({ run, workflow, scope }) {
      calls.push("card");
      return {
        schemaVersion: 1, runId: run.runId, workflowId: workflow.workflowId,
        policy: run.policy, status: run.status, mcpTaskStatus: "input_required", mcpIsError: false,
        goal: workflow.goal, summary: "custom policy delivery", riskLevel: "low",
        diff: scope!.diff, verification: { goalStatus: "unknown", verifiedCriteriaCount: 0,
          totalCriteriaCount: 1, remainingCriteria: workflow.acceptanceCriteria, checksRun: [] },
        critic: { status: "skipped", blockingCount: 0, nitCount: 0 },
        reworkRounds: 0, nextAction: "Owner approval", generatedAt: run.updatedAt,
      };
    },
  };
  const runtime = new WorkflowRuntime({ stateDir: root, policyPort: policy });
  try {
    const run = runtime.startRun({
      workspaceRoot: root, policy: "custom", goal: "Inspect custom policy",
      acceptanceCriteria: ["Owner approves"],
      steps: [{ id: "approve", kind: "approval", governanceTier: "L2", approvalReason: "Owner approves" }],
    });
    assert.equal(run.budget.maxWallMs, 123_000);
    const settled = await runtime.waitForSettled(run.runId, 5_000);
    assert.equal(settled.status, "input_required");
    assert.equal(settled.pendingApproval?.tier, "L2");
    assert.equal(runtime.getRunStatus(run.runId).deliveryCard.summary, "custom policy delivery");
    assert.ok(calls.includes("custom"));
    assert.ok(calls.includes("scope"));
    assert.ok(calls.includes("card"));
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test("default policy preserves all four budgets and guardrails", () => {
  const expected = {
    direct: [60 * 60_000, 1, 2, 6, true, false, false],
    "guarded-coding": [45 * 60_000, 2, 2, 10, false, true, true],
    "research-iteration": [6 * 60 * 60_000, 6, 3, 24, true, false, false],
    custom: [2 * 60 * 60_000, 3, 3, 12, true, true, true],
  } as const;
  for (const policy of Object.keys(expected) as Array<keyof typeof expected>) {
    const { budget, guardrails } = defaultGuardedCodingPolicy.resolvePolicyDefaults(policy);
    assert.deepEqual([budget.maxWallMs, budget.maxReworkRounds, budget.maxConsecutiveFailures,
      budget.maxAgentTurns, guardrails.allowTestEdits, guardrails.enforceArchitecture,
      guardrails.riskAdaptiveReview], expected[policy]);
    assert.equal(guardrails.maxDiffFiles, policy === "guarded-coding" ? 8 : undefined);
    assert.equal(guardrails.maxDiffLines, policy === "guarded-coding" ? 300 : undefined);
  }
  assert.deepEqual(defaultGuardedCodingPolicy.resolvePolicyDefaults("direct",
    { maxWallMs: 1, maxReworkRounds: -1, maxConsecutiveFailures: 0, maxAgentTurns: 0 },
    { allowTestEdits: false }).budget,
  { maxWallMs: 10_000, maxReworkRounds: 0, maxConsecutiveFailures: 1, maxAgentTurns: 1 });
});

test("MCP mapping preserves business failure and legacy exports", () => {
  assert.equal(legacyMapping, mapRunStatusToMcpTask);
  for (const status of ["working", "waiting", "input_required", "completed", "failed", "cancelled"] as const) {
    assert.deepEqual(mapRunStatusToMcpTask(status), {
      mcpTaskStatus: status === "failed" ? "completed" : status === "waiting" ? "working" : status,
      mcpIsError: status === "failed",
    });
  }
});

test("error signatures and provider classification preserve normalization, precedence and retry bounds", () => {
  assert.equal(legacySignature, errorSignature);
  assert.equal(legacyClassifier, classifyProviderError);
  assert.equal(errorSignature(" ERROR 2026-01-01T01:02:03.123Z DEADBEEF  x "),
    errorSignature("error 2025-02-02T02:03:04Z 0x1234abcd x"));
  assert.match(errorSignature("error"), /^[a-f0-9]{16}$/);
  assert.notEqual(errorSignature("error"), errorSignature("other"));
  assert.equal(errorSignature("x".repeat(512) + "a"), errorSignature("x".repeat(512) + "b"));
  for (const [message, result] of [
    ["429 authentication retry 2 minutes", { kind: "rate_limited", retryAfterMs: 120_000 }],
    ["rate limit wait 1 second", { kind: "rate_limited", retryAfterMs: 5_000 }],
    ["quota exceeded reset 99 minutes", { kind: "rate_limited", retryAfterMs: 1_800_000 }],
    ["too many requests", { kind: "rate_limited", retryAfterMs: 60_000 }],
    ["401 timeout", { kind: "auth_expired" }],
    ["no activity network", { kind: "stalled" }],
    ["ECONNRESET", { kind: "transient", retryAfterMs: 10_000 }],
    ["unrecognized failure", { kind: "fatal" }],
  ] as const) assert.deepEqual(classifyProviderError(message), result);
});
