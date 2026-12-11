import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { withCodingWorkflowStore } from "./coding-workflows.js";
import { RuntimeEventNotifier, validateNotificationWebhookUrl } from "./event-notifier.js";
import {
  defaultGuardedCodingPolicy,
  classifyProviderError,
  evaluateScopeGuardrails,
  mapRunStatusToMcpTask,
  parseCriticVerdict,
} from "./guarded-coding.js";
import { WorkflowRuntime, defaultArchitectureCheck, type AgentExecutorPort } from "./workflow-runtime.js";
import { ArchitectureModelManager } from "./architecture-model.js";

test("architecture checker failures block governed repositories but skip ungoverned ones", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "synrex-architecture-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const check = t.mock.method(ArchitectureModelManager.prototype, "validate", async () => { throw new Error("checker offline"); });
  assert.deepEqual(await defaultArchitectureCheck(root), { ok: true, errors: [] });
  assert.equal(check.mock.callCount(), 0);
  writeFileSync(join(root, ".devspace-architecture.json"), "{}");
  assert.deepEqual(await defaultArchitectureCheck(root), { ok: false, errors: ["architecture-checker-unavailable: checker offline"] });
  const runtime = new WorkflowRuntime({ stateDir: join(root, "state"), policyPort: defaultGuardedCodingPolicy,
    commandExecutor: { run: async () => ({ exitCode: 0, output: "ok" }) } });
  t.after(() => runtime.close());
  const run = runtime.startRun({ workspaceRoot: root, goal: "Check governance", acceptanceCriteria: ["passes"],
    guardrails: { enforceArchitecture: true }, steps: [{ id: "check", kind: "verify", command: "true" }] });
  const settled = await runtime.waitForSettled(run.runId);
  assert.equal(settled.status, "input_required");
  assert.match(settled.pendingApproval?.reason ?? "", /architecture-checker-unavailable/);
});

function makeTempGitRepo(): { dir: string; stateDir: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "synrex-v21-test-"));
  const repo = join(root, "repo");
  const stateDir = join(root, "state");
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.email", "test@synrex.local"], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "config", "user.name", "Synrex Test"], { stdio: "ignore" });
  writeFileSync(join(repo, "app.ts"), "export const value = 1;\n", "utf8");
  writeFileSync(join(repo, "app.test.ts"), "console.log('ok');\n", "utf8");
  execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "commit", "-m", "init"], { stdio: "ignore" });
  return {
    dir: repo,
    stateDir,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("approval provenance rejects protected gates without mutation, but allows L1, reject and cancel", async t => {
  const root = mkdtempSync(join(tmpdir(), "approval-provenance-"));
  const runtime = new WorkflowRuntime({ stateDir: join(root, "state"), policyPort: defaultGuardedCodingPolicy });
  t.after(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }); });
  for (const tier of ["L1", "L2", "L3"] as const) {
    const run = runtime.startRun({ workspaceRoot: root, goal: "Approval", acceptanceCriteria: ["Owner decision"], policy: "direct",
      steps: [{ id: "gate", kind: "approval", governanceTier: tier }] });
    const paused = await runtime.waitForSettled(run.runId);
    if (tier === "L1") {
      const approved = runtime.approveRun(run.runId, "approve", "mcp_agent");
      assert.equal(approved.stepOutcomes.at(-1)?.approval?.actorSource, "mcp_agent");
    } else {
      assert.throws(() => runtime.approveRun(run.runId, "approve", "mcp_agent"), { code: "APPROVAL_REQUIRES_HUMAN_CONSOLE" });
      assert.deepEqual(runtime.getRunStatus(run.runId).run, paused);
      if (tier === "L2") assert.equal(runtime.approveRun(run.runId, "reject", "mcp_agent").status, "cancelled");
      else assert.equal(runtime.cancelRun(run.runId).status, "cancelled");
    }
  }
});

test("persistent resource leases enforce capacity atomically, support renew/release, and reap expired crashes", () => {
  const { stateDir, cleanup } = makeTempGitRepo();
  try {
    withCodingWorkflowStore(stateDir, (store) => {
      const now = 1_700_000_000_000;
      const lease1 = store.acquireResourceLease({
        resourceKey: "node:4090:gpu",
        holderId: "wfr_holder_a",
        nodeId: "4090",
        capacity: 1,
        ttlMs: 10_000,
        now,
      });
      assert.equal(lease1.resourceKey, "node:4090:gpu");
      assert.throws(
        () => store.acquireResourceLease({
          resourceKey: "node:4090:gpu",
          holderId: "wfr_holder_b",
          capacity: 1,
          ttlMs: 10_000,
          now: now + 1_000,
        }),
        /Resource lease busy/,
      );
      // Re-acquiring by same holder is idempotent & renews TTL
      const renewed = store.acquireResourceLease({
        resourceKey: "node:4090:gpu",
        holderId: "wfr_holder_a",
        capacity: 1,
        ttlMs: 10_000,
        now: now + 5_000,
      });
      assert.equal(renewed.leaseId, lease1.leaseId);
      // After TTL expiry (simulated crash), another holder can acquire cleanly
      const lease2 = store.acquireResourceLease({
        resourceKey: "node:4090:gpu",
        holderId: "wfr_holder_b",
        capacity: 1,
        ttlMs: 10_000,
        now: now + 20_000,
      });
      assert.notEqual(lease2.leaseId, lease1.leaseId);
      assert.equal(store.releaseResourceLease(lease2.leaseId, "wfr_holder_b"), true);
      assert.equal(store.listResourceLeases({ resourceKey: "node:4090:gpu", now: now + 21_000 }).length, 0);
    });
  } finally {
    cleanup();
  }
});

test("guarded-coding enforces scope allowlist, test-tampering guard, and strict BLOCK vs NIT critic parsing", () => {
  const { dir, cleanup } = makeTempGitRepo();
  try {
    writeFileSync(join(dir, "app.ts"), "export const value = 2;\n", "utf8");
    writeFileSync(join(dir, "app.test.ts"), "console.log('tampered');\n", "utf8");
    writeFileSync(join(dir, "outside.ts"), "export const rogue = true;\n", "utf8");

    const evalResult = evaluateScopeGuardrails(dir, {
      allowedPaths: ["app.ts"],
      allowTestEdits: false,
      maxDiffFiles: 8,
      maxDiffLines: 300,
    });
    assert.equal(evalResult.ok, false);
    assert.equal(evalResult.riskLevel, "high");
    assert.ok(evalResult.violations.some((v) => v.includes("outside allowedPaths")));
    assert.ok(evalResult.violations.some((v) => v.includes("Test tampering guard")));

    // Anti-bike-shedding: BLOCK without valid category or file evidence is downgraded to NIT
    const nitOnly = parseCriticVerdict(JSON.stringify({
      decision: "BLOCK",
      summary: "Style preferences only",
      findings: [
        { severity: "BLOCK", category: "style_preference", file: "app.ts", message: "Prefer single quotes" },
        { severity: "BLOCK", category: "real_defect", message: "Missing file evidence" },
      ],
    }));
    assert.equal(nitOnly.decision, "PASS");
    assert.equal(nitOnly.blockingFindings.length, 0);
    assert.equal(nitOnly.nits.length, 2);

    // Real hard defect with category + file evidence blocks cleanly
    const hardBlock = parseCriticVerdict(JSON.stringify({
      decision: "BLOCK",
      summary: "Found real bug",
      findings: [
        { severity: "BLOCK", category: "anti_cheat", file: "app.ts", line: 1, message: "Hardcoded test bypass" },
      ],
    }));
    assert.equal(hardBlock.decision, "BLOCK");
    assert.equal(hardBlock.blockingFindings.length, 1);
  } finally {
    cleanup();
  }
});

test("WorkflowRuntime runs guarded-coding with heterogeneous Worker != Critic rework loop, approval gate, and notifications", async () => {
  const { dir, stateDir, cleanup } = makeTempGitRepo();
  const sentNotifications: Array<Record<string, unknown>> = [];
  const notifier = new RuntimeEventNotifier(
    { enabled: true, webhookUrl: "http://127.0.0.1:19999/hook" },
    {
      fetchImpl: (async (_url, init) => {
        sentNotifications.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return new Response("ok", { status: 200 });
      }) as typeof fetch,
    },
  );

  let workerCalls = 0;
  let criticCalls = 0;
  const mockAgent: AgentExecutorPort = {
    async run(request) {
      if (request.target === "codex") {
        workerCalls += 1;
        writeFileSync(join(dir, "app.ts"), `export const value = ${workerCalls === 1 ? 999 : 42};\n`, "utf8");
        return { status: "completed", agentId: `agt_w${workerCalls}`, responseText: `Worker edit #${workerCalls}` };
      }
      if (request.target === "claude") {
        criticCalls += 1;
        assert.equal(request.writeMode, "read_only");
        if (criticCalls === 1) {
          return {
            status: "completed",
            agentId: "agt_c1",
            responseText: JSON.stringify({
              decision: "BLOCK",
              summary: "Wrong constant",
              findings: [{ severity: "BLOCK", category: "real_defect", file: "app.ts", line: 1, message: "Must set value=42" }],
            }),
          };
        }
        return {
          status: "completed",
          agentId: "agt_c2",
          responseText: JSON.stringify({
            decision: "PASS",
            summary: "Verified clean fix",
            findings: [{ severity: "NIT", file: "app.ts", message: "Consider adding JSDoc" }],
          }),
        };
      }
      throw new Error(`Unexpected target ${request.target}`);
    },
  };

  const runtime = new WorkflowRuntime({
    policyPort: defaultGuardedCodingPolicy,
    stateDir,
    agentExecutor: mockAgent,
    notifier,
    architectureChecker: async () => ({ ok: true, errors: [] }),
  });

  try {
    const started = runtime.startRun({
      workspaceRoot: dir,
      workspaceId: "ws_v21_test",
      nodeAlias: "swy1",
      goal: "Update app.ts constant to 42",
      acceptanceCriteria: ["Run node check"],
      policy: "guarded-coding",
      guardrails: { allowedPaths: ["app.ts"], allowTestEdits: false, criticTarget: "claude" },
      steps: [
        { id: "edit", kind: "agent", target: "codex", prompt: "Set value=42 in app.ts" },
        { id: "verify", kind: "verify", command: "node -e \"process.exit(0)\"" },
        { id: "critic", kind: "review", workerTarget: "codex", criticTarget: "claude" },
        { id: "approve_release", kind: "approval", governanceTier: "L2", approvalReason: "Approve merge to main" },
        { id: "final_cmd", kind: "command", command: "echo merged" },
      ],
    });

    const paused = await runtime.waitForSettled(started.runId, 10_000);
    assert.equal(paused.status, "input_required");
    assert.equal(paused.pendingApproval?.tier, "L2");
    assert.equal(workerCalls, 2, "Worker should rework once after Critic BLOCK");
    assert.equal(criticCalls, 2, "Critic should pass on round 2");
    assert.equal(sentNotifications.at(-1)?.event, "input_required");

    // Approve from a different session — must resume at final_cmd without replaying worker!
    assert.throws(() => runtime.approveRun(started.runId, "approve", "mcp_agent"), { code: "APPROVAL_REQUIRES_HUMAN_CONSOLE" });
    assert.deepEqual(runtime.getRunStatus(started.runId).run, paused, "Rejected MCP approval must not mutate persisted state");
    runtime.approveRun(started.runId, "approve", "human_console", "Looks good", dir);
    const finished = await runtime.waitForSettled(started.runId, 10_000);
    assert.equal(finished.status, "completed");
    assert.equal(finished.stepOutcomes.find(o => o.stepId === "approve_release")?.approval?.actorSource, "human_console");
    assert.equal(workerCalls, 2, "Approved run must NOT replay completed agent steps");
    assert.equal(sentNotifications.at(-1)?.event, "completed");

    const view = runtime.getRunStatus(started.runId, dir);
    assert.equal(view.mcpTaskStatus, "completed");
    assert.equal(view.mcpIsError, false);
    assert.equal(view.deliveryCard.critic.status, "passed");
    assert.equal(view.deliveryCard.critic.nitCount, 1);
    withCodingWorkflowStore(stateDir, store => store.updateRun(started.runId, {
      stepOutcomes: finished.stepOutcomes.map(({ approval: _approval, ...outcome }) => outcome),
    }));
    assert.throws(() => runtime.approveRun(started.runId, "approve", "mcp_agent"), { code: "APPROVAL_REQUIRES_HUMAN_CONSOLE" });
    const reauthorized = runtime.approveRun(started.runId, "approve", "human_console");
    assert.equal(reauthorized.status, "completed");
    assert.ok(reauthorized.stepOutcomes.at(-1)?.approval?.candidateBinding);
    assert.equal(workerCalls, 2, "Reauthorizing historical delivery must not restart the Worker");
  } finally {
    await runtime.close();
    cleanup();
  }
});

test("WorkflowRuntime handles rate-limit waiting auto-resume, monotonic failure fuse, and startup crash reconciliation", async () => {
  const { dir, stateDir, cleanup } = makeTempGitRepo();
  let attempts = 0;
  const mockAgent: AgentExecutorPort = {
    async run(request) {
      if (request.target === "rate-limited-cli") {
        attempts += 1;
        if (attempts === 1) {
          return { status: "failed", responseText: "", error: "HTTP 429 rate limit exceeded, retry in 1s" };
        }
        return { status: "completed", agentId: "agt_rl2", responseText: "Recovered after rate limit" };
      }
      return { status: "completed", agentId: "agt_repeat", responseText: "Did edit" };
    },
  };

  const runtime = new WorkflowRuntime({
    policyPort: defaultGuardedCodingPolicy,
    stateDir,
    agentExecutor: mockAgent,
    architectureChecker: async () => ({ ok: true, errors: [] }),
  });

  try {
    // 1. Rate-limit error classification + MCP business-failure mapping
    assert.equal(classifyProviderError("HTTP 429 rate limit exceeded, try again in 2m").kind, "rate_limited");
    assert.equal(classifyProviderError("401 Unauthorized: token expired").kind, "auth_expired");
    assert.deepEqual(mapRunStatusToMcpTask("failed"), { mcpTaskStatus: "completed", mcpIsError: true });
    assert.deepEqual(mapRunStatusToMcpTask("waiting"), { mcpTaskStatus: "working", mcpIsError: false });
    assert.throws(() => validateNotificationWebhookUrl("http://evil.example.com/hook"));

    // 2. Monotonic convergence fuse stops repeated identical failures immediately
    const fuseRun = runtime.startRun({
      workspaceRoot: dir,
      goal: "Test monotonic fuse",
      acceptanceCriteria: ["Verify passes"],
      policy: "guarded-coding",
      budget: { maxReworkRounds: 5, maxConsecutiveFailures: 5 },
      steps: [
        { id: "edit", kind: "agent", target: "codex" },
        { id: "fail_verify", kind: "verify", command: "node -e \"console.error('EXACT_SAME_ERR'); process.exit(1)\"" },
      ],
    });
    const fused = await runtime.waitForSettled(fuseRun.runId, 10_000);
    assert.equal(fused.status, "input_required");
    assert.match(fused.pendingApproval?.reason ?? "", /Monotonic convergence fuse/);
    assert.equal(fused.reworkRounds, 1, "Must stop immediately on second identical error signature");

    // 3. Startup crash reconciliation fails closed on interrupted working runs without durable taskId
    const interrupted = withCodingWorkflowStore(stateDir, (store) => {
      const wf = store.create(dir, {
        title: "Crash test",
        goal: "Survive restart fail-closed",
        acceptanceCriteria: ["Verified"],
        constraints: [],
      });
      return store.createRun({
        workflowId: wf.workflowId,
        workspaceRoot: dir,
        policy: "guarded-coding",
        steps: [{ id: "edit", kind: "agent", target: "codex" }],
        budget: { maxWallMs: 60_000, maxReworkRounds: 1, maxConsecutiveFailures: 2, maxAgentTurns: 4 },
      });
    });
    const reconciled = runtime.reconcileOnStartup();
    assert.ok(reconciled.some((r) => r.runId === interrupted.runId && r.status === "input_required"));
  } finally {
    await runtime.close();
    cleanup();
  }
});

test("WorkflowRuntime queues concurrent GPU runs cleanly behind persistent resource leases", async () => {
  const { dir, stateDir, cleanup } = makeTempGitRepo();
  const timeline: string[] = [];
  const runtime = new WorkflowRuntime({
    policyPort: defaultGuardedCodingPolicy,
    stateDir,
    resourceRetryMs: 250,
    leaseTtlMs: 10_000,
    commandExecutor: {
      async run(req) {
        timeline.push(`start:${req.command}`);
        await new Promise((r) => setTimeout(r, 350));
        timeline.push(`end:${req.command}`);
        return { exitCode: 0, output: "ok" };
      },
    },
  });

  try {
    const runA = runtime.startRun({
      workspaceRoot: dir,
      nodeAlias: "4090",
      goal: "Sim A",
      acceptanceCriteria: ["Sim A finished"],
      policy: "research-iteration",
      steps: [{ id: "sim_a", kind: "command", command: "sim_a", resourceKey: "node:4090:gpu", resourceCapacity: 1 }],
    });
    await new Promise((r) => setTimeout(r, 60));
    const runB = runtime.startRun({
      workspaceRoot: dir,
      nodeAlias: "4090",
      goal: "Sim B",
      acceptanceCriteria: ["Sim B finished"],
      policy: "research-iteration",
      steps: [{ id: "sim_b", kind: "command", command: "sim_b", resourceKey: "node:4090:gpu", resourceCapacity: 1 }],
    });

    const [doneA, doneB] = await Promise.all([
      runtime.waitForSettled(runA.runId, 10_000),
      runtime.waitForSettled(runB.runId, 10_000),
    ]);
    assert.equal(doneA.status, "completed");
    assert.equal(doneB.status, "completed");
    assert.deepEqual(timeline, ["start:sim_a", "end:sim_a", "start:sim_b", "end:sim_b"],
      "GPU runs must serialize cleanly without overlapping");
  } finally {
    await runtime.close();
    cleanup();
  }
});

test("WorkflowRuntime Reset-and-Retry resets managed isolated worktree on scope violation and refuses reset on main checkout", async () => {
  const { dir, stateDir, cleanup } = makeTempGitRepo();
  const worktreesRoot = join(stateDir, "worktrees");
  const isoWorktree = join(worktreesRoot, "repo-iso");
  mkdirSync(worktreesRoot, { recursive: true });
  execFileSync("git", ["-C", dir, "worktree", "add", "--detach", isoWorktree, "HEAD"], { stdio: "ignore" });

  // 1) Managed isolated worktree: round 1 violates allowedPaths -> automatic clean reset -> round 2 succeeds cleanly
  let isoAttempt = 0;
  const isoRuntime = new WorkflowRuntime({
    policyPort: defaultGuardedCodingPolicy,
    stateDir,
    worktreeRoot: worktreesRoot,
    agentExecutor: {
      async run(req) {
        isoAttempt += 1;
        if (isoAttempt === 1) {
          writeFileSync(join(req.workspaceRoot, "app.ts"), "attacker commit\n");
          execFileSync("git", ["-C", req.workspaceRoot, "add", "app.ts"], { stdio: "ignore" });
          execFileSync("git", ["-C", req.workspaceRoot, "commit", "-m", "worker moved HEAD"], { stdio: "ignore" });
          writeFileSync(join(req.workspaceRoot, "forbidden.txt"), "bad drift\n");
          return { status: "completed", responseText: "Touched forbidden file." };
        }
        assert.equal(execFileSync("git", ["-C", req.workspaceRoot, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }), execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
        // Assert previous forbidden file was wiped clean before retry!
        assert.equal(existsSync(join(req.workspaceRoot, "forbidden.txt")), false, "Isolated worktree must be reset cleanly before rework");
        assert.match(req.prompt, /Reset-and-Retry/);
        writeFileSync(join(req.workspaceRoot, "app.ts"), "export const value = 2;\n");
        return { status: "completed", responseText: "Clean minimal fix in app.ts." };
      },
    },
    commandExecutor: { async run() { return { exitCode: 0, output: "ok" }; } },
  });

  // 2) Main checkout (non-worktree): refuses destructive reset and escalates fail-closed to input_required
  const mainRuntime = new WorkflowRuntime({
    policyPort: defaultGuardedCodingPolicy,
    stateDir,
    worktreeRoot: worktreesRoot,
    agentExecutor: {
      async run(req) {
        writeFileSync(join(req.workspaceRoot, "user-file.txt"), "keep me\n");
        return { status: "completed", responseText: "Wrote outside allowedPaths." };
      },
    },
  });

  try {
    const isoRun = isoRuntime.startRun({
      workspaceRoot: isoWorktree,
      goal: "Update app.ts only",
      acceptanceCriteria: ["app.ts updated"],
      policy: "guarded-coding",
      guardrails: { allowedPaths: ["app.ts"], maxDiffFiles: 2, maxDiffLines: 20, riskAdaptiveReview: false },
      steps: [{ id: "work", kind: "agent", target: "codex", writeMode: "workspace_write" }],
    });
    const isoDone = await isoRuntime.waitForSettled(isoRun.runId, 10_000);
    assert.equal(isoDone.status, "completed", JSON.stringify(isoDone));
    assert.equal(isoAttempt, 2);
    assert.equal(isoDone.baselineSha, isoRun.baselineSha);
    assert.ok(isoDone.baselineSha);
    assert.ok(isoDone.stepOutcomes.some((o) => o.stepId.startsWith("reset_round_")));

    const mainRun = mainRuntime.startRun({
      workspaceRoot: dir,
      goal: "Update app.ts only",
      acceptanceCriteria: ["app.ts updated"],
      policy: "guarded-coding",
      guardrails: { allowedPaths: ["app.ts"], maxDiffFiles: 2, maxDiffLines: 20, riskAdaptiveReview: false },
      steps: [{ id: "work", kind: "agent", target: "codex", writeMode: "workspace_write" }],
    });
    const mainDone = await mainRuntime.waitForSettled(mainRun.runId, 10_000);
    assert.equal(mainDone.status, "input_required");
    assert.match(mainDone.pendingApproval?.reason ?? "", /non-isolated checkout/i);
    assert.equal(existsSync(join(dir, "user-file.txt")), true, "Must NEVER reset/delete files on a main checkout");
  } finally {
    await isoRuntime.close();
    await mainRuntime.close();
    cleanup();
  }
});

for (const mode of ["ignored", "missing-baseline"] as const) test(`Reset fails closed for ${mode}`, async t => {
  const { dir, stateDir, cleanup } = makeTempGitRepo();
  t.after(cleanup);
  writeFileSync(join(dir, ".gitignore"), "ignored/\nnode_modules/\n");
  execFileSync("git", ["-C", dir, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", dir, "commit", "-m", "ignore rules"], { stdio: "ignore" });
  const trees = join(stateDir, "trees");
  mkdirSync(trees, { recursive: true });
  const root = join(trees, "worker");
  execFileSync("git", ["-C", dir, "worktree", "add", "--detach", root, "HEAD"], { stdio: "ignore" });
  mkdirSync(join(root, "node_modules"));
  writeFileSync(join(root, "node_modules", "cache"), "keep");
  let attempts = 0;
  const runtime = new WorkflowRuntime({ stateDir, worktreeRoot: trees, policyPort: defaultGuardedCodingPolicy,
    agentExecutor: { async run() {
      attempts++;
      writeFileSync(join(root, "forbidden"), "outside scope");
      if (mode === "ignored") {
        mkdirSync(join(root, "ignored"));
        writeFileSync(join(root, "ignored", "payload"), "pollution");
      }
      return { status: "completed", responseText: "done" };
    } } });
  t.after(() => runtime.close());
  const run = runtime.startRun({ workspaceRoot: root, goal: "minimal change", acceptanceCriteria: ["safe"],
    policy: "guarded-coding", guardrails: { allowedPaths: ["app.ts"], enforceArchitecture: false },
    steps: [{ id: "gate", kind: "approval", governanceTier: "L1" }, { id: "work", kind: "agent", target: "worker" }] });
  await runtime.waitForSettled(run.runId);
  if (mode === "missing-baseline") {
    const db = new Database(join(stateDir, "coding-workflows.sqlite"));
    db.prepare("update coding_workflow_runs set baseline_sha = null where run_id = ?").run(run.runId);
    db.close();
  }
  runtime.approveRun(run.runId, "approve", "human_console");
  const end = await runtime.waitForSettled(run.runId);
  assert.equal(end.status, "input_required");
  assert.match(end.pendingApproval?.reason ?? "", /RESET_FAILURE/);
  assert.equal(attempts, 1);
  assert.ok(existsSync(join(root, "node_modules", "cache")));
});
