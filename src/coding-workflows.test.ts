import assert from "node:assert/strict";
import { mkdtemp, rm, stat, mkdir, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CodingWorkflowStore } from "./coding-workflows.js";

test("coding workflow survives store re-open, records evidence and rejects stale writers", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-workflow-"));
  let current: CodingWorkflowStore | undefined;
  t.after(async () => {
    try { current?.close(); }
    finally { await rm(root, { recursive: true, force: true }); }
  });
  const project = join(root, "project");
  const state = join(root, "state");
  await mkdir(project);
  execFileSync("git", ["init", "-q", project], { stdio: "ignore" });
  await writeFile(join(project, "package.json"), "{}\n");
  execFileSync("git", ["-C", project, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", project, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "baseline"], { stdio: "ignore" });
  const first = new CodingWorkflowStore(state);
  current = first;
  const created = first.create(project, {
    title: "Long code change",
    goal: "Implement tested recovery",
    acceptanceCriteria: ["The recovery test passes"],
    constraints: ["Do not modify production"],
    requestKey: "retry-safe-create-1",
  });
  assert.equal(created.revision, 0);
  assert.equal(first.create(project, {
    title: "Long code change", goal: "Implement tested recovery",
    acceptanceCriteria: ["The recovery test passes"],
    constraints: ["Do not modify production"], requestKey: "retry-safe-create-1",
  }).workflowId, created.workflowId);
  assert.throws(() => first.create(project, {
    title: "Different", goal: "Different work",
    acceptanceCriteria: ["The recovery test passes"],
    constraints: ["Do not modify production"], requestKey: "retry-safe-create-1",
  }), /requestKey reused/);
  assert.equal(first.list(project).length, 1);
  const run = first.createRun({ workflowId: created.workflowId, workspaceRoot: project, policy: "direct",
    baselineSha: "a".repeat(40), ignoredSnapshot: "b".repeat(64), steps: [{ id: "work", kind: "command", command: "true" }],
    budget: { maxWallMs: 10000, maxReworkRounds: 1, maxConsecutiveFailures: 2, maxAgentTurns: 2 } });
  first.updateRun(run.runId, { summary: "progress" });
  first.close();
  current = undefined;

  const store = new CodingWorkflowStore(state);
  current = store;
  assert.equal(store.getRunById(run.runId)?.baselineSha, "a".repeat(40));
  assert.equal(store.getRunById(run.runId)?.ignoredSnapshot, "b".repeat(64));
  assert.equal(store.getRequired(created.workflowId, project).goal, "Implement tested recovery");
  assert.throws(() => store.getRequired(created.workflowId, join(root, "other")), /not found/);
  const resumed = store.checkpoint(project, {
    workflowId: created.workflowId,
    expectedRevision: 0,
    status: "blocked",
    checkpoint: {
      summary: "Tests run but build failed",
      phase: "verification",
      completedSteps: ["Updated source"],
      nextSteps: ["Fix build"],
      blockers: ["Typecheck failure"],
      checks: ["pnpm typecheck: exit 2"],
      taskIds: ["task_0123456789abcdef"],
    },
  });
  assert.equal(resumed.revision, 1);
  assert.equal(store.checkpoint(project, {
    workflowId: created.workflowId, expectedRevision: 0,
    status: "blocked", checkpoint: resumed.checkpoint,
  }).revision, 1, "an identical checkpoint replay must not create another event");
  assert.equal(resumed.status, "blocked");
  assert.throws(() => store.checkpoint(project, {
    workflowId: created.workflowId,
    expectedRevision: 0,
    status: "completed",
    checkpoint: resumed.checkpoint,
  }), /revision conflict/);
  assert.equal(store.history(created.workflowId, project).length, 1);
  assert.throws(() => store.checkpoint(project, {
    workflowId: created.workflowId, expectedRevision: 1,
    status: "completed",
    checkpoint: { ...resumed.checkpoint, summary: "Claimed success without evidence", nextSteps: [], blockers: [], taskIds: [], checks: [] },
  }), /without a recorded verification check/);
  assert.equal(store.getRequired(created.workflowId, project).revision, 1, "a rejected completion must leave workflow state untouched");
  assert.throws(() => store.checkpoint(project, {
    workflowId: created.workflowId, expectedRevision: 1, status: "completed",
    checkpoint: { ...resumed.checkpoint, checks: ["pnpm typecheck: exit 0"] },
  }), /pending steps, blockers, or unresolved task IDs/);
  assert.equal(store.getRequired(created.workflowId, project).revision, 1);
  assert.throws(() => store.checkpoint(project, {
    workflowId: created.workflowId, expectedRevision: 1, status: "completed",
    checkpoint: { ...resumed.checkpoint, summary: "Claimed passed", nextSteps: [], blockers: [], taskIds: [] },
  }), /Goal Finish Gate/);
  const verification = store.observe(project, created.workflowId, {
    eventKey: "run:test-001", kind: "verification", status: "completed",
    runId: "run_test001", exitCode: 0,
    command: "pnpm exec tsx --test src/recovery.test.ts", source: "exec_command", verificationScope: [],
  });
  assert.equal(store.observe(project, created.workflowId, {
    eventKey: "run:test-001", kind: "verification", status: "working", runId: "run_test001",
  }).eventId, verification.eventId, "retried observations cannot erase terminal status");
  const done = store.checkpoint(project, {
    workflowId: created.workflowId,
    expectedRevision: 1,
    status: "completed",
    checkpoint: {
      ...resumed.checkpoint, summary: "Verified", nextSteps: [], blockers: [], taskIds: [],
      criterionEvidence: [{ criterion: 0, eventId: verification.eventId }],
    },
  });
  assert.equal(done.revision, 2);
  assert.equal(store.list(project).length, 0);
  assert.equal(store.list(project, { includeCompleted: true }).length, 1);
  assert.deepEqual(store.history(created.workflowId, project).map((entry) => entry.revision), [2, 1]);
  assert.throws(() => store.checkpoint(project, {
    workflowId: created.workflowId,
    expectedRevision: 2,
    status: "active",
    checkpoint: resumed.checkpoint,
  }), /cannot be changed/);
  const permissions = (await stat(join(state, "coding-workflows.sqlite"))).mode & 0o777;
  if (process.platform !== "win32") assert.equal(permissions, 0o600);
});
