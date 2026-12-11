import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Result } from "better-result";
import { LocalSubagentExecutor } from "./workflow-agent-executor.js";
import { LocalAgentClient } from "./local-agent-client.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { GenericCliAgentDriver } from "./local-agent-cli.js";
import { CodexAppServerRuntime } from "./local-agent-codex.js";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { AgentDaemonInvalidRequestError } from "./local-agent-errors.js";
import { decodeLocalAgentDaemonRequest } from "./local-agent-daemon-protocol.js";
import { preflightLocalAgentTarget } from "./local-agent-availability.js";
import { classifyExecutionError } from "./workflow-runtime-utils.js";
import { WorkflowRuntime } from "./workflow-runtime.js";
import { defaultGuardedCodingPolicy } from "./guarded-coding.js";
import type { AgentExecutionRequest } from "./workflow-runtime.js";
import type { LocalAgentRecord } from "./local-agent-store.js";

const config = { enabled: true, instructions: "on-demand" as const, providers: [{ id: "codex", enabled: true }] };
const request = (signal: AbortSignal): AgentExecutionRequest => ({ target: "codex", prompt: "test", workspaceRoot: "/tmp", workspaceId: "ws", signal, writeMode: "workspace_write", timeoutMs: 50 });
const record = { id: "agt_test", status: "running", provider: "codex" } as LocalAgentRecord;
const executor = (client: object) => new LocalSubagentExecutor({ stateDir: "/tmp/test", configDir: "/tmp/test" }, { client: client as LocalAgentClient, pollIntervalMs: 100 });

test("pre-start cancellation never starts an agent", async () => {
  const controller = new AbortController(); controller.abort();
  const result = await executor({ start: () => { throw Error("must not start"); } }).run(request(controller.signal));
  assert.equal(result.errorCode, "cancelled"); assert.equal(result.terminationConfirmed, true);
});

for (const phase of ["start", "poll", "timeout"] as const) test(`${phase} cancellation invokes scoped cancel`, async () => {
  const controller = new AbortController(); let calls = 0;
  const result = await executor({
    start: async () => { if (phase === "start") controller.abort(); return Result.ok(record); },
    get: async () => { if (phase === "poll") controller.abort(); return Result.ok(record); },
    cancel: async (id: string, scope: object, reason: string) => {
      calls++; assert.equal(id, record.id); assert.deepEqual(scope, { workspaceRoot: "/tmp", workspaceId: "ws" });
      assert.equal(reason, phase === "timeout" ? "timeout" : "cancelled");
      return { record, cancelled: true, terminationConfirmed: true };
    },
  }).run(request(controller.signal));
  assert.equal(calls, 1); assert.equal(result.terminationConfirmed, true);
  assert.equal(result.errorCode, phase === "timeout" ? "timeout" : "cancelled");
});

test("lookup failure reports unknown outcome; unavailable daemon never confirms termination", async () => {
  const result = await executor({ start: async () => Result.ok(record), get: async () => Result.err(new Error("offline")) }).run(request(new AbortController().signal));
  assert.equal(result.errorCode, "unknown_outcome"); assert.equal(result.terminationConfirmed, false);
  const client = new LocalAgentClient({ stateDir: "/tmp/absent-cancel-test", endpoint: "/tmp/absent-cancel-test/socket", spawnDaemon: () => { throw Error("must not spawn"); } });
  assert.equal((await client.cancel("missing", { workspaceRoot: "/tmp" })).terminationConfirmed, false);
});

test("scoped cancellation kills only A's CLI process; B completes on shared runtime", async t => {
  const root = mkdtempSync(join(tmpdir(), "agent-cancel-"));
  const script = join(root, "cli.cjs");
  writeFileSync(script, String.raw`const fs=require('fs'); const p=process.argv.at(-1); fs.writeFileSync(p+'.started','yes'); process.on('SIGTERM',()=>{}); setTimeout(()=>{ fs.writeFileSync(p+'.done','yes'); fs.writeSync(1,JSON.stringify({response:'done'})+'\n'); }, p.endsWith('A') ? 15000 : 2000);`);
  const driver = new GenericCliAgentDriver("codex", { command: process.execPath, args: [script] });
  const manager = new LocalAgentManager({ store: new LocalAgentStore(join(root, "state")), pool: new LocalAgentRuntimePool(), drivers: [driver], loadProfiles: async () => [], allowedRoots: [root], subagents: config });
  t.after(async () => { await manager.close(); rmSync(root, { recursive: true, force: true }); });
  const scope = { workspaceRoot: root, workspaceId: "ws" };
  const a = (await manager.start({ ...scope, target: "codex", prompt: join(root, "A") })).unwrap();
  const b = (await manager.start({ ...scope, target: "codex", prompt: join(root, "B") })).unwrap();
  for (let n = 0; n < 100 && !existsSync(join(root, "B.started")); n++) await new Promise(r => setTimeout(r, 20));
  assert.ok(existsSync(join(root, "A.started"))); assert.ok(existsSync(join(root, "B.started")));
  assert.ok((await manager.cancel(a.id, { ...scope, workspaceId: "wrong" })).isErr());
  const cancelled = (await manager.cancel(a.id, scope)).unwrap();
  assert.equal(cancelled.terminationConfirmed, true); assert.equal(cancelled.record?.status, "stopped");
  assert.equal((await manager.cancel(a.id, scope)).unwrap().terminationConfirmed, true);
  for (let n = 0; n < 100 && manager.get(b.id, scope).unwrap().status === "running"; n++) await new Promise(r => setTimeout(r, 30));
  const finalB = manager.get(b.id, scope).unwrap();
  assert.equal(finalB.status, "idle", finalB.error); assert.ok(existsSync(join(root, "B.done"))); assert.ok(!existsSync(join(root, "A.done")));
});

test("Codex interrupt cancels A's turn without closing shared runtime or B (injected RPC streams)", async t => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, killed: false });
  let seq = 0; let started = 0; const interrupts: string[] = [];
  const output = (value: unknown) => child.stdout.write(JSON.stringify(value) + "\n");
  child.stdin.on("data", chunk => {
    const m = JSON.parse(chunk.toString()); const p = m.params;
    if (m.method === "initialize") output({ id: m.id, result: {} });
    if (m.method === "thread/start") output({ id: m.id, result: { thread: { id: `thread_${++seq}` } } });
    if (m.method === "turn/start") {
      started++;
      output({ id: m.id, result: { turn: { id: p.threadId + "_turn" } } });
      if (p.input[0].text === "B") setTimeout(() => output({ method: "turn/completed", params: { threadId: p.threadId, turn: { id: p.threadId + "_turn", status: "completed", items: [{ type: "agentMessage", text: "B done" }] } } }), 50);
    }
    if (m.method === "turn/interrupt") {
      interrupts.push(p.threadId);
      output({ id: m.id, result: {} });
      output({ method: "turn/completed", params: { threadId: p.threadId, turn: { id: p.turnId, status: "interrupted", items: [] } } });
    }
  });
  const runtime = new CodexAppServerRuntime({ command: "unused", env: {}, createProcess: () => child as unknown as ChildProcessWithoutNullStreams });
  t.after(async () => { child.exitCode = 0; await runtime.close(); });
  await runtime.initialize();
  const controller = new AbortController();
  const a = runtime.run({ prompt: "A", workspaceRoot: "/tmp", signal: controller.signal });
  const b = runtime.run({ prompt: "B", workspaceRoot: "/tmp" });
  while (started < 2) await new Promise(r => setImmediate(r));
  controller.abort();
  assert.ok((await a).isErr()); assert.equal((await b).unwrap().finalResponse, "B done"); assert.equal(runtime.isAlive(), true);
  assert.deepEqual(interrupts, ["thread_1"]);
});

test("protocol requires scope and legacy UNKNOWN_METHOD never confirms cancellation (injected transport)", async t => {
  const envelope = { requestId: "req", protocolVersion: 1, authToken: "token", method: "agent.cancel" };
  assert.throws(() => decodeLocalAgentDaemonRequest({ ...envelope, params: { id: "a" } }), /scope/);
  assert.equal(decodeLocalAgentDaemonRequest({ ...envelope, params: { id: "a", scope: { workspaceRoot: "/tmp" } } }).method, "agent.cancel");
  const client = new LocalAgentClient({ stateDir: "/tmp/cancel-mock", spawnDaemon: () => { throw Error("must not spawn"); } });
  // Socket creation is forbidden in some CI sandboxes; exercise the client boundary directly.
  const transport = client as unknown as { requestExisting: (...args: unknown[]) => Promise<unknown> };
  t.mock.method(transport, "requestExisting", async (...args: unknown[]) => {
    assert.equal(args[0], "agent.cancel");
    return Result.err(new AgentDaemonInvalidRequestError({ code: "DAEMON_INVALID_REQUEST", operation: "agent.cancel", retryable: false, message: "UNKNOWN_METHOD: agent.cancel" }));
  });
  const legacy = await client.cancel("missing", { workspaceRoot: "/tmp" });
  assert.equal(legacy.terminationConfirmed, false); assert.equal(legacy.cancelled, false);
  assert.match(legacy.note ?? "", /UNKNOWN_METHOD/);
});

test("unconfirmed termination blocks retry and reset even for completed result", async t => {
  const root = mkdtempSync(join(tmpdir(), "workflow-cancel-")); const workspace = join(root, "worktrees", "one");
  mkdirSync(workspace, { recursive: true }); writeFileSync(join(workspace, ".git"), "gitdir: /unused");
  let calls = 0;
  const runtime = new WorkflowRuntime({ stateDir: join(root, "state"), worktreeRoot: join(root, "worktrees"), policyPort: defaultGuardedCodingPolicy,
    agentExecutor: { run: async () => { calls++; writeFileSync(join(workspace, "keep"), "unfinished"); return { status: "completed", responseText: "", errorCode: "unknown_outcome", terminationConfirmed: false }; } } });
  t.after(async () => { await runtime.close(); rmSync(root, { recursive: true, force: true }); });
  const run = runtime.startRun({ workspaceRoot: workspace, goal: "safe cancellation", acceptanceCriteria: ["safe"], policy: "guarded-coding", steps: [{ id: "agent", kind: "agent", target: "codex" }] });
  const done = await runtime.waitForSettled(run.runId);
  assert.equal(done.status, "input_required"); assert.match(done.pendingApproval?.reason ?? "", /termination unconfirmed.*reset-and-retry blocked/);
  assert.equal(calls, 1); assert.equal(done.reworkRounds, 0); assert.ok(existsSync(join(workspace, "keep")));
  assert.equal(done.stepOutcomes.at(-1)?.terminationConfirmed, false);
});

test("offline preflight and structured attribution", t => {
  const root = mkdtempSync(join(tmpdir(), "preflight-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { PATH: "", CODEX_COMMAND: "/missing-cli", CODEX_HOME: root };
  assert.equal(preflightLocalAgentTarget("codex", config, env).errorCode, "missing_cli");
  assert.equal(preflightLocalAgentTarget("codex", config, env).authState, "missing");
  writeFileSync(join(root, "auth.json"), "{}");
  assert.equal(preflightLocalAgentTarget("codex", config, env).authState, "present");
  assert.equal(preflightLocalAgentTarget("custom", config, env).authState, "unknown");
  assert.equal(preflightLocalAgentTarget("codex", { ...config, enabled: false }, env).available, false);
  for (const [message, code] of [["executable not found", "missing_cli"], ["protocol mismatch", "protocol_incompatible"], ["token expired", "auth_expired"], ["rate limit", "rate_limited"], ["network", "network"], ["bwrap unavailable", "sandbox_unavailable"], ["timed out", "timeout"], ["cancelled", "cancelled"], ["unknown outcome", "unknown_outcome"], ["oops", "fatal"]]) assert.equal(classifyExecutionError(message!).errorCode, code);
});
