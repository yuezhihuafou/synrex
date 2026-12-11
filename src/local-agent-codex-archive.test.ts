import assert from "node:assert/strict";
import { test } from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { Result } from "better-result";
import { CodexAppServerRuntime } from "./local-agent-codex.js";
import { LocalSubagentExecutor } from "./workflow-agent-executor.js";
import type { LocalAgentClient } from "./local-agent-client.js";
import { decodeLocalAgentDaemonRequest } from "./local-agent-daemon-protocol.js";
import { LocalAgentManager } from "./local-agent-manager.js";
import { LocalAgentStore } from "./local-agent-store.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("manager archive enforces scope, forwards ephemeral, and refuses running turns", async t => {
  const root = mkdtempSync(join(tmpdir(), "archive-manager-"));
  let release!: () => void, archives = 0;
  const done = new Promise<void>(resolve => { release = resolve; });
  const manager = new LocalAgentManager({ store: new LocalAgentStore(join(root, "state")),
    pool: new LocalAgentRuntimePool(), allowedRoots: [root], loadProfiles: async () => [],
    subagents: { enabled: true, instructions: "on-demand", providers: [{ id: "codex", enabled: true }] },
    drivers: [{ provider: "codex", runtimeKey: () => "shared", createRuntime: async () => Result.ok({
      provider: "codex", isAlive: () => true, close: async () => {}, releaseSession: async () => {},
      archiveSession: async () => { archives++; return { archived: true, supported: true }; },
      run: async (input, callbacks) => {
        assert.equal(input.ephemeral, true); await callbacks?.onSessionId?.("thread"); await done;
        return Result.ok({ provider: "codex", providerSessionId: "thread", finalResponse: "done", items: [] });
      },
    }) }],
  });
  t.after(async () => { release(); await manager.close(); rmSync(root, { recursive: true, force: true }); });
  const scope = { workspaceRoot: root, workspaceId: "ws" };
  const record = (await manager.start({ ...scope, target: "codex", prompt: "task", ephemeral: true })).unwrap();
  assert.equal((await manager.archive(record.id, scope)).unwrap().archived, false);
  assert.ok((await manager.archive(record.id, { ...scope, workspaceId: "other" })).isErr());
  release();
  for (let n = 0; n < 100 && manager.activeTurnCount; n++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal((await manager.archive(record.id, scope)).unwrap().archived, true);
  assert.equal((await manager.archive(record.id, scope)).unwrap().archived, true);
  assert.equal(archives, 2);
});

test("one-shot behavior can be disabled", async () => {
  const client = { start: async (input: { ephemeral?: boolean }) => { assert.equal(input.ephemeral, false); return Result.ok({ id: "agent" }); },
    get: async () => Result.ok({ status: "idle" }), archive: async () => { assert.fail("must not archive"); },
  } as unknown as LocalAgentClient;
  const result = await new LocalSubagentExecutor({ stateDir: "/tmp", configDir: "/tmp" }, { client, oneShot: false }).run({ target: "codex", prompt: "task", workspaceRoot: "/tmp", signal: new AbortController().signal, writeMode: "read_only" });
  assert.equal(result.status, "completed");
});

for (const legacy of [false, true]) test(`ephemeral RPC start and auto-archive through executor (legacy=${legacy})`, async t => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, killed: false });
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const emit = (value: unknown) => child.stdout.write(JSON.stringify(value) + "\n");
  child.stdin.on("data", chunk => {
    const m = JSON.parse(chunk.toString()); calls.push(m);
    if (m.method === "initialized") return;
    if (m.method === "thread/start") {
      if (legacy && m.params.ephemeral !== undefined) emit({ id: m.id, error: { code: -32602, message: "unknown field ephemeral" } });
      else emit({ id: m.id, result: { thread: { id: "thread" } } });
    } else if (m.method === "turn/start") {
      emit({ id: m.id, result: { turn: { id: "turn" } } });
      emit({ method: "turn/completed", params: { threadId: "thread", turn: { id: "turn", status: "completed", items: [{ type: "agentMessage", text: "done" }] } } });
    } else if (m.method === "thread/archive" && legacy) emit({ id: m.id, error: { code: -32601, message: "UNKNOWN_METHOD" } });
    else emit({ id: m.id, result: {} });
  });
  const runtime = new CodexAppServerRuntime({ command: "unused", env: {}, createProcess: () => child as unknown as ChildProcessWithoutNullStreams });
  t.after(async () => { child.exitCode = 0; await runtime.close(); });
  await runtime.initialize();
  const client = {
    start: async (input: { ephemeral?: boolean }) => {
      assert.equal(input.ephemeral, true);
      assert.ok((await runtime.run({ prompt: "task", workspaceRoot: "/tmp", ephemeral: input.ephemeral })).isOk());
      return Result.ok({ id: "agent" });
    },
    get: async () => Result.ok({ status: "idle", latestResponse: "done", provider: "codex" }),
    archive: async (id: string, scope: { workspaceRoot: string }) => {
      assert.equal(id, "agent"); assert.equal(scope.workspaceRoot, "/tmp");
      const result = await runtime.archiveSession("thread");
      assert.equal(result.supported, !legacy); return result;
    },
  } as unknown as LocalAgentClient;
  const result = await new LocalSubagentExecutor({ stateDir: "/tmp", configDir: "/tmp" }, { client }).run({ target: "codex", prompt: "task", workspaceRoot: "/tmp", signal: new AbortController().signal, writeMode: "read_only" });
  assert.equal(result.status, "completed");
  assert.equal(calls.find(m => m.method === "thread/start")?.params.ephemeral, true);
  assert.deepEqual(calls.slice(-2).map(m => m.method), ["thread/archive", "thread/unsubscribe"]);
  assert.equal(calls.filter(m => m.method === "thread/start").length, legacy ? 2 : 1);
});

for (const outcome of ["idle", "error", "stopped", "unknown"] as const) test(`archive only confirmed terminal result: ${outcome}`, async () => {
  let archives = 0;
  const client = { start: async () => Result.ok({ id: "agent" }),
    get: async () => outcome === "unknown" ? Result.err(new Error("offline")) : Result.ok({ status: outcome }),
    archive: async () => { archives++; throw Error("archive unavailable"); },
  } as unknown as LocalAgentClient;
  const result = await new LocalSubagentExecutor({ stateDir: "/tmp", configDir: "/tmp" }, { client }).run({ target: "codex", prompt: "task", workspaceRoot: "/tmp", signal: new AbortController().signal, writeMode: "read_only" });
  assert.equal(archives, outcome === "unknown" ? 0 : 1);
  if (outcome === "idle") assert.equal(result.status, "completed");
});

test("protocol retains boolean ephemeral and scoped archive; rejects malformed values", () => {
  const base = { requestId: "1", protocolVersion: 1, authToken: "token" };
  const params = { target: "codex", prompt: "task", workspaceRoot: "/tmp", ephemeral: true };
  assert.equal((decodeLocalAgentDaemonRequest({ ...base, method: "agent.start", params }).params as typeof params).ephemeral, true);
  assert.throws(() => decodeLocalAgentDaemonRequest({ ...base, method: "agent.start", params: { ...params, ephemeral: "true" } }), /boolean/);
  assert.throws(() => decodeLocalAgentDaemonRequest({ ...base, method: "agent.archive", params: { id: "agent" } }));
});
