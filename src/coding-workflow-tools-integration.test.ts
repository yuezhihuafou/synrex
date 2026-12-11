import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { liveWorkflowEvidence, registerCodingWorkflowTools } from "./coding-workflow-tools.js";
import { assessGoal } from "./goal-continuity.js";
import { CodingWorkflowStore } from "./coding-workflows.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentEvidenceStore } from "./local-agent-evidence.js";
import type { ProjectMemoryPort, ProjectMemoryRecall, ProjectMemoryHydration } from "./project-memory-port.js";
import type { McpRegistrationTarget } from "./mcp-modern-server.js";
import type { WorkspaceRegistry } from "./workspaces.js";
import { WorkflowRuntime } from "./workflow-runtime.js";
import { defaultGuardedCodingPolicy } from "./guarded-coding.js";
import type { ServerConfig } from "./config.js";
import { DesignCouncilRunner } from "./design-council.js";
import { createWorkspaceStoreResult, closeWorkspaceStoreResult } from "./workspace-store.js";

test("MCP preset Council dispatch completes through human approval and shared patch export", async t => {
  const dir = mkdtempSync(join(tmpdir(), "wave1-mcp-loop-")), source = join(dir, "source"), managed = join(dir, "trees"), root = join(managed, "worker"), stateDir = join(dir, "state");
  mkdirSync(source); mkdirSync(managed);
  const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q"); git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "fixture");
  let workerCalls = 0, opens = 0;
  const runtime = new WorkflowRuntime({ stateDir, worktreeRoot: managed, policyPort: defaultGuardedCodingPolicy,
    commandExecutor: { run: async request => { assert.equal(request.sandboxProfile, "none"); return { exitCode: 0, output: "verified" }; } },
    agentExecutor: { run: async request => {
      if (request.target === "codex") { workerCalls++; writeFileSync(join(root, "out.txt"), "delivered\n"); return { status: "completed", responseText: "Done" }; }
      return { status: "completed", responseText: '{"decision":"PASS","summary":"Verified","findings":[]}' };
    } } });
  const councilRunner = new DesignCouncilRunner({ stateDir, agentExecutor: { run: async () => ({
    status: "completed", responseText: '{"rootCause":"Missing output","minimalPlan":"Write out.txt","allowedPaths":["out.txt"],"verifyCommand":"echo ok"}',
  }) } });
  t.after(async () => { await councilRunner.close(); await runtime.close(); rmSync(dir, { recursive: true, force: true }); });
  const registry = {
    getWorkspace: async (id: string) => ({ id, root: id === "ws_source" ? source : root, sourceRoot: source }),
    openWorkspace: async () => {
      opens++; git("worktree", "add", "--detach", root, "HEAD");
      const store = createWorkspaceStoreResult(stateDir).unwrap();
      store.createSession({ id: "ws_worker", root, sourceRoot: source, mode: "worktree", managed: true });
      closeWorkspaceStoreResult(store).unwrap();
      return { workspace: { id: "ws_worker", root, sourceRoot: source } };
    },
  } as unknown as WorkspaceRegistry;
  const handlers = new Map<string, Handler>();
  const server = { registerTool: (name: string, _metadata: unknown, handler: Handler) => handlers.set(name, handler) } as unknown as McpRegistrationTarget;
  const config = { stateDir, worktreeRoot: managed, allowedRoots: [source], publicBaseUrl: "https://owner.test", subagents: { enabled: false, instructions: "on-demand", providers: [] } } as unknown as ServerConfig;
  registerCodingWorkflowTools({ server, workspaces: registry, stateDir, config, workflowRuntime: runtime, councilRunner });
  const call = handlers.get("workflow_run")!;
  const created = await call({ workspaceId: "ws_source", action: "start", preset: "vibe-pro", payload: { goal: "Write out.txt", budget: { maxReworkRounds: 4 } } });
  const councilId = created.structuredContent.council.councilId;
  assert.equal(created.structuredContent.consoleUrl, "https://owner.test/console?council=" + councilId);
  await councilRunner.waitForIdle();
  const dispatched = await call({ workspaceId: "ws_source", action: "council_dispatch", payload: { councilId, expectedRound: 1 } });
  const runId = dispatched.structuredContent.runId;
  assert.equal(dispatched.structuredContent.workspaceId, "ws_worker");
  assert.equal(dispatched.structuredContent.run.budget.maxReworkRounds, 4);
  const duplicate = await call({ workspaceId: "ws_source", action: "start", payload: { councilId } });
  assert.equal(duplicate.structuredContent.runId, runId);
  assert.equal(opens, 1);
  assert.equal((await runtime.waitForSettled(runId)).pendingApproval?.tier, "L2");
  const refused = await call({ workspaceId: "ws_worker", action: "approve", runId });
  assert.equal(refused.structuredContent.code, "APPROVAL_REQUIRES_HUMAN_CONSOLE");
  runtime.approveRun(runId, "approve", "human_console");
  assert.equal((await runtime.waitForSettled(runId)).status, "completed");
  const status = await call({ workspaceId: "ws_worker", action: "status", runId });
  assert.equal(status.structuredContent.consoleUrl, "https://owner.test/console?run=" + runId);
  const preview = await call({ workspaceId: "ws_worker", action: "delivery_preview", runId });
  assert.match(preview.structuredContent.targetRef, /^refs\/heads\//);
  const patch = await call({ workspaceId: "ws_worker", action: "delivery_export_patch", runId });
  assert.match(patch.structuredContent.digest, /^[a-f0-9]{64}$/);
  assert.equal(patch.structuredContent.consoleUrl, status.structuredContent.consoleUrl);
  assert.equal(workerCalls, 1);
});

test("MCP fixes approval provenance, returns trusted links, and exposes only preview/export delivery", async t => {
  const root = mkdtempSync(join(tmpdir(), "wave1-mcp-"));
  const runtime = new WorkflowRuntime({ stateDir: join(root, "state"), policyPort: defaultGuardedCodingPolicy });
  t.after(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const handlers = new Map<string, Handler>(), descriptors = new Map<string, any>();
  const server = { registerTool: (name: string, metadata: any, handler: Handler) => { handlers.set(name, handler); descriptors.set(name, metadata); } } as unknown as McpRegistrationTarget;
  registerCodingWorkflowTools({ server, stateDir: join(root, "state"), workflowRuntime: runtime,
    config: { publicBaseUrl: "https://owner.test/base?token=hidden" } as ServerConfig,
    workspaces: { getWorkspace: async () => ({ id: "ws_test", root }) } as unknown as WorkspaceRegistry });
  const actions = descriptors.get("workflow_run").inputSchema.action.options as string[];
  assert.ok(actions.includes("council_dispatch"));
  assert.ok(actions.includes("delivery_preview"));
  assert.ok(actions.includes("delivery_export_patch"));
  assert.ok(!actions.includes("delivery_merge") && !actions.includes("delivery_cleanup"));
  const run = runtime.startRun({ workspaceRoot: root, goal: "Approve", acceptanceCriteria: ["approval"], policy: "direct",
    steps: [{ id: "gate", kind: "approval", governanceTier: "L2" }] });
  const before = await runtime.waitForSettled(run.runId);
  const response = await handlers.get("workflow_run")!({ workspaceId: "ws_test", action: "approve", runId: run.runId, payload: { actorSource: "human_console" } });
  assert.equal(response.structuredContent.code, "APPROVAL_REQUIRES_HUMAN_CONSOLE");
  assert.equal(response.structuredContent.consoleUrl, "https://owner.test/console?run=" + run.runId);
  assert.deepEqual(runtime.getRunStatus(run.runId).run, before);
  const status = await handlers.get("workflow_run")!({ workspaceId: "ws_test", action: "status", runId: run.runId });
  assert.equal(status.structuredContent.consoleUrl, response.structuredContent.consoleUrl);
});

type Handler = (args: Record<string, unknown>, extra?: { _meta?: Record<string, unknown> }) => Promise<{
  structuredContent: Record<string, any>;
}>;

test("real workflow tools compose a scoped handoff, historical agent evidence and optional memory", async () => {
  const root = mkdtempSync(join(tmpdir(), "synrex-handoff-integration-"));
  const project = join(root, "project");
  const stateDir = join(root, "state");
  mkdirSync(project);
  try {
    execFileSync("git", ["init", "-q", project], { stdio: ["ignore", "pipe", "pipe"] });
    writeFileSync(join(project, "main.ts"), "export const value = 1;\n");
    execFileSync("git", ["-C", project, "add", "main.ts"], { stdio: ["ignore", "pipe", "pipe"] });
    execFileSync("git", ["-C", project, "-c", "user.email=test@example.invalid",
      "-c", "user.name=Test", "commit", "-qm", "fixture"], { stdio: ["ignore", "pipe", "pipe"] });
    const head = execFileSync("git", ["-C", project, "rev-parse", "HEAD"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();

    const agentStore = new LocalAgentStore(stateDir);
    const agent = agentStore.create({
      workspaceId: "ws_integration", workspaceRoot: project,
      profileName: "antigravity", provider: "antigravity",
    });
    const evidence = new LocalAgentEvidenceStore(stateDir).save({
      agentId: agent.id, provider: "antigravity", workspaceRoot: project,
      startedAt: "2026-10-24T00:00:00Z", outcome: "completed",
      response: "DONE", items: [{ type: "tool", test: true }],
    });
    agentStore.close();
    const workflows = new CodingWorkflowStore(stateDir);
    const workflow = workflows.create(project, {
      title: "Handoff integration", goal: "Recover an agent task",
      acceptanceCriteria: ["test passes"], constraints: ["do not touch production"],
      workspaceId: "ws_integration",
    });
    const checkpoint = workflows.checkpoint(project, {
      workflowId: workflow.workflowId, expectedRevision: 0, status: "active",
      checkpoint: {
        phase: "debug", summary: "waiting on test", completedSteps: ["read code"],
        nextSteps: ["run test"], blockers: [], checks: ["not yet independently verified"],
        taskIds: ["task_test"], agentIds: [agent.id], gitHead: head, gitStatus: "",
      },
    });
    workflows.close();

    const handlers = new Map<string, Handler>();
    const descriptors = new Map<string, Record<string, any>>();
    const server = {
      registerTool: (name: string, metadata: Record<string, any>, handler: Handler) => {
        handlers.set(name, handler);
        descriptors.set(name, metadata);
      },
    } as unknown as McpRegistrationTarget;
    const workspaces = {
      getWorkspace: async () => ({ root: project }),
    } as unknown as WorkspaceRegistry;
    let recalls = 0;
    const memory: ProjectMemoryPort = {
      async recall(): Promise<ProjectMemoryRecall> {
        recalls++;
        return { status: "ok", project: "Memhub", items: [], bytes: 0 };
      },
      async hydrate(): Promise<ProjectMemoryHydration> {
        return { status: "disabled", reason: "No hydrate in this test" };
      },
    };
    registerCodingWorkflowTools({ server, workspaces, stateDir, memory, uiEnabled: true });
    assert.equal(descriptors.get("workflow_status")?._meta?.ui?.resourceUri, "ui://devspace/workspace-app.html");
    const resumed = await handlers.get("workflow_open")!(
      { workflowId: workflow.workflowId },
      { _meta: { "openai/session": "sample-chat-scope" } },
    );
    assert.equal(resumed.structuredContent.workspaceId, "ws_integration");
    assert.equal(resumed.structuredContent.handoff.checkpointGitMatchesCurrent, true);
    const reopenedStore = new CodingWorkflowStore(stateDir);
    assert.equal(reopenedStore.getById(workflow.workflowId)?.workspaceId, "ws_integration");
    assert.equal(reopenedStore.selected(project, "ws_integration", "sample-chat-scope")?.workflowId, workflow.workflowId);
    assert.equal(reopenedStore.selected(project, "ws_integration", "other-chat"), undefined);
    reopenedStore.close();
    // A new ChatGPT connection can discover the original workspace without
    // opening a second tree or trusting a stale model summary.
    const nextConnection = new Map<string, Handler>();
    registerCodingWorkflowTools({
      server: { registerTool: (name: string, _meta: unknown, handler: Handler) => {
        nextConnection.set(name, handler);
      } } as unknown as McpRegistrationTarget,
      workspaces, stateDir, memory,
    });
    const resumedFromNextChat = await nextConnection.get("workflow_open")!({ workflowId: workflow.workflowId });
    assert.equal(resumedFromNextChat.structuredContent.workspaceId, "ws_integration");
    const status = handlers.get("workflow_status")!;
    const base = await status({ workspaceId: "ws_integration", workflowId: workflow.workflowId });
    const handoff = base.structuredContent.handoff;
    assert.equal(handoff.v, 1);
    assert.equal(handoff.revision, 1);
    assert.equal(handoff.checkpointGitMatchesCurrent, true);
    assert.equal(handoff.checksAreSelfReported, true);
    assert.equal(handoff.agentEvidence[0].evidence.ref, evidence.ref);
    assert.equal(recalls, 0, "optional memory is never called by default");
    const withMemory = await status({
      workspaceId: "ws_integration", workflowId: workflow.workflowId,
      includeMemory: true, memoryProject: "Memhub",
    });
    assert.equal(withMemory.structuredContent.memoryContext.status, "ok");
    assert.equal(recalls, 1);
    const missingProject = await status({
      workspaceId: "ws_integration", workflowId: workflow.workflowId, includeMemory: true,
    });
    assert.equal(missingProject.structuredContent.memoryContext.status, "ambiguous");
    assert.equal(recalls, 1);

    const write = handlers.get("workflow_checkpoint")!;
    const updated = await write({
      workspaceId: "ws_integration", workflowId: workflow.workflowId,
      expectedRevision: checkpoint.revision, status: "active",
      phase: "testing", summary: "Running tests", completedSteps: ["read code"],
      nextSteps: ["run test"], blockers: [], checks: [], taskIds: [],
      // Older clients omit agentIds; the previous explicit association survives.
    });
    assert.deepEqual(updated.structuredContent.checkpoint.agentIds, [agent.id]);
    writeFileSync(join(project, "main.ts"), "export const value = 2;\n");
    const stale = await status({ workspaceId: "ws_integration", workflowId: workflow.workflowId });
    assert.equal(stale.structuredContent.handoff.checkpointGitMatchesCurrent, false);
    assert.equal(stale.structuredContent.handoff.agentEvidence[0].evidence.ref, evidence.ref);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resume reconciles stale task and TTY handles without executing writes or creating a workflow", async () => {
  const root = mkdtempSync(join(tmpdir(), "synrex-recovery-live-"));
  const project = join(root, "project"), stateDir = join(root, "state");
  mkdirSync(project);
  try {
    const store = new CodingWorkflowStore(stateDir);
    const wf = store.create(project, {
      title: "Recover", goal: "Confirm stalled work", constraints: [],
      acceptanceCriteria: ["integration test passes"], workspaceId: "ws_recovery",
    });
    const task = store.observe(project, wf.workflowId, {
      eventKey: "run:run_dead", kind: "command", status: "running",
      runId: "run_dead", taskId: "task_dead",
    });
    store.observe(project, wf.workflowId, {
      eventKey: "run:run_tty", kind: "command", status: "running",
      runId: "run_tty", sessionId: 88,
    });
    store.checkpoint(project, { workflowId: wf.workflowId, expectedRevision: 0, status: "active",
      checkpoint: { phase: "verify", summary: "Old receipts", completedSteps: [],
        nextSteps: [], blockers: [], checks: [], taskIds: ["task_dead"] },
    });
    store.close();
    let liveReads = 0;
    const durableTasks = { available: true, async get(_root: string, id: string,
      options: { acknowledge?: boolean }) {
      assert.equal(id, "task_dead");
      assert.equal(options.acknowledge, false);
      liveReads++;
      return { status: "cancelled", taskId: id, runId: "run_dead" };
    } } as any;
    const processSessions = { status(_workspaceId: string, sessionId: number) {
      assert.equal(_workspaceId, "ws_recovery");
      assert.equal(sessionId, 88);
      return { sessionId, runId: "run_tty", running: false, exitCode: 0 };
    } } as any;
    const before = new CodingWorkflowStore(stateDir);
    const current = before.getRequired(wf.workflowId, project);
    before.close();
    const events = await liveWorkflowEvidence({
      stateDir, workflow: current, workspaceRoot: project, workspaceId: "ws_recovery",
      durableTasks, processSessions,
    });
    assert.equal(events.find(e => e.eventId === task.eventId)?.status, "cancelled");
    assert.equal(events.find(e => e.sessionId === 88)?.status, "completed");
    const goal = assessGoal(current, events);
    assert.deepEqual(goal.pendingTaskIds, []);
    assert.deepEqual(goal.pendingOperations, []);
    assert.equal(goal.status, "unknown", "unfinished acceptance cannot turn into success");
    const handlers = new Map<string, Handler>();
    registerCodingWorkflowTools({
      server: { registerTool: (name: string, _meta: unknown, handler: Handler) =>
        handlers.set(name, handler) } as unknown as McpRegistrationTarget,
      workspaces: { getWorkspace: async () => ({ root: project }) } as unknown as WorkspaceRegistry,
      stateDir, durableTasks, processSessions,
    });
    const resumed = await handlers.get("workflow_open")!({ workflowId: wf.workflowId });
    assert.equal(resumed.structuredContent.revision, 1);
    assert.deepEqual(resumed.structuredContent.continuity.pendingOperations, []);
    const view = await handlers.get("workflow_status")!({ workspaceId: "ws_recovery", workflowId: wf.workflowId });
    assert.deepEqual(view.structuredContent.continuity.pendingTaskIds, []);
    assert.equal(view.structuredContent.workflow.revision, 1, "resume is read-only to task source state");
    assert.ok(liveReads >= 3);
    const fresh = new CodingWorkflowStore(stateDir);
    assert.equal(fresh.getRequired(wf.workflowId, project).revision, 1);
    fresh.close();
    const missing = await liveWorkflowEvidence({
      stateDir, workflow: current, workspaceRoot: project, workspaceId: "ws_recovery",
      durableTasks: { available: true, async get() { throw new Error("task log unavailable"); } } as any,
    });
    assert.equal(missing.find(e => e.eventId === task.eventId)?.status, "unknown");
    assert.ok(assessGoal(current, missing).pendingOperations.length > 0,
      "missing receipts must never become an assumed success");
  } finally { rmSync(root, { recursive: true, force: true }); }
});
