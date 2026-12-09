import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ExecutionEventBus, type ExecutionEvent, type ExecutionEventInput } from "./execution-events.js";
import { RuntimeEventNotifier, subscribeNotifierToExecutionEvents } from "./event-notifier.js";
import { WorkflowRuntime } from "./workflow-runtime.js";
import { DesignCouncilRunner } from "./design-council.js";
import { CodingWorkflowStore, withCodingWorkflowStore } from "./coding-workflows.js";
import { defaultGuardedCodingPolicy } from "./guarded-coding.js";

const input: ExecutionEventInput = { type: "workflow.run.status", correlationId: "run", runId: "run", workflowId: "wf", status: "completed" };

test("slow and throwing subscribers are isolated; queues and close are bounded", async () => {
  const bus = new ExecutionEventBus({ capacity: 1 });
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  bus.subscribe(() => slow);
  bus.subscribe(() => { throw new Error("observer failure"); });
  const received: ExecutionEvent[] = [];
  const unsubscribe = bus.subscribe(event => { received.push(event); });
  bus.publish(input);
  await new Promise(resolve => setTimeout(resolve, 0));
  bus.publish(input); // slow observer's single queued slot
  await new Promise(resolve => setTimeout(resolve, 0));
  bus.publish(input); // dropped only for slow observer
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(received.length, 3);
  assert.equal(bus.stats().droppedCount, 1);
  assert.equal(bus.stats().errorCount, 3);
  assert.equal(await bus.flush(10), false);
  unsubscribe();
  assert.equal(await bus.close(10), false);
  assert.equal(bus.stats().subscriberCount, 0);
  assert.equal(bus.stats().droppedCount, 2);
  release();
  bus.publish(input);
  assert.equal(bus.stats().droppedCount, 3);
  assert.throws(() => bus.subscribe(() => {}), /closed/);
});

test("event allowlist strips sensitive fields and notifier bridge filters routine events", async () => {
  const bus = new ExecutionEventBus();
  const events: ExecutionEvent[] = [];
  const bodies: string[] = [];
  bus.subscribe(event => { events.push(event); });
  subscribeNotifierToExecutionEvents(bus, new RuntimeEventNotifier({ enabled: true, webhookUrl: "https://example.invalid/events" }, {
    fetchImpl: (async (_url, init) => { bodies.push(String(init?.body)); return new Response(null, { status: 204 }); }) as typeof fetch,
  }));
  const unsafe = { ...input, prompt: "SECRET", output: "SECRET", credentials: "SECRET", summary: "SECRET", error: "SECRET" };
  bus.publish(unsafe);
  bus.publish({ ...input, status: "working" });
  bus.publish({ type: "council.lifecycle", correlationId: "c", councilId: "c", status: "ready", round: 1 });
  assert.equal(await bus.flush(1000), true);
  assert.equal(bodies.length, 1);
  assert.doesNotMatch(JSON.stringify([events, bodies]), /SECRET|prompt|credentials|output/);
  assert.equal(events[0]?.schemaVersion, 1);
  assert.ok(events[0]?.eventId);
  assert.ok(Number.isFinite(Date.parse(events[0]!.timestamp)));
  assert.equal(new Set(events.map(e => e.eventId)).size, 3);
  assert.ok(Object.isFrozen(events[0]));
  assert.equal(await bus.close(), true);
});

test("workflow and council publish only committed metadata, including followup and dispatch", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "synrex-event-commit-"));
  const stateDir = join(root, "state");
  const bus = new ExecutionEventBus();
  const events: ExecutionEventInput[] = [];
  const publish = bus.publish.bind(bus);
  t.mock.method(bus, "publish", (event: ExecutionEventInput) => {
    // A separate SQLite connection must already see the exact state at publication time.
    withCodingWorkflowStore(stateDir, store => {
      const record = event.type === "workflow.run.status" ? store.getRunById(event.runId) : store.getCouncilById(event.councilId);
      assert.equal(record?.status, event.status);
    });
    events.push(event);
    publish(event);
  });
  bus.subscribe(async () => { throw new Error("notification outage"); });
  const runtime = new WorkflowRuntime({ stateDir, policyPort: defaultGuardedCodingPolicy, eventBus: bus });
  const council = new DesignCouncilRunner({ stateDir, eventBus: bus,
    agentExecutor: { run: async () => ({ status: "completed", responseText: '{"rootCause":"SECRET","minimalPlan":"SECRET","summary":"SECRET"}' }) } });
  t.after(async () => { await council.close(); await runtime.close(); await bus.close(); rmSync(root, { recursive: true, force: true }); });
  const run = runtime.startRun({ workspaceRoot: root, goal: "SECRET", acceptanceCriteria: ["SECRET"], policy: "direct",
    steps: [{ id: "approve", kind: "approval", approvalReason: "SECRET" }] });
  assert.equal((await runtime.waitForSettled(run.runId)).status, "input_required");
  runtime.cancelRun(run.runId, "SECRET");
  const record = council.startCouncil({ workspaceRoot: "", scopeMode: "brainstorm", prompt: "SECRET", participants: ["codex"], mode: "fast" });
  await council.waitForIdle();
  assert.equal(council.getCouncil(record.councilId)?.status, "ready");
  council.followupCouncil(record.councilId, { steeringPrompt: "SECRET", expectedRound: 1 });
  await council.waitForIdle();
  council.markDispatched(record.councilId, run.runId);
  assert.deepEqual(events.filter(e => e.type === "workflow.run.status").map(e => e.status), ["working", "input_required", "cancelled"]);
  assert.deepEqual(events.filter(e => e.type === "council.lifecycle").map(e => e.status), ["running", "ready", "running", "ready", "dispatched"]);
  assert.doesNotMatch(JSON.stringify(events), /SECRET|prompt|summary|output|error/);
  // Failed durable writes must not emit a transition.
  const before = events.length;
  const failure = t.mock.method(CodingWorkflowStore.prototype, "updateCouncil", () => { throw new Error("disk failure"); });
  assert.throws(() => council.cancelCouncil(record.councilId), /disk failure/);
  assert.equal(events.length, before);
  failure.mock.restore();
  const pending = runtime.startRun({ workspaceRoot: root, goal: "test failed write", acceptanceCriteria: ["approval"], policy: "direct",
    steps: [{ id: "approve", kind: "approval" }] });
  await runtime.waitForSettled(pending.runId);
  const beforeRunFailure = events.length;
  const runFailure = t.mock.method(CodingWorkflowStore.prototype, "updateRun", () => { throw new Error("disk failure"); });
  assert.throws(() => runtime.approveRun(pending.runId, "approve", "human_console"), /disk failure/);
  assert.equal(events.length, beforeRunFailure);
  assert.equal(runtime.getRunStatus(pending.runId).run.status, "input_required");
  runFailure.mock.restore();
  assert.equal(await bus.flush(), true);
  assert.ok(bus.stats().errorCount > 0);
});
