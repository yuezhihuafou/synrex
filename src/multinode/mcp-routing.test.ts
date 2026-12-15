import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { McpRegistrationTarget } from "../mcp-modern-server.js";
import { withGeminiMcpProfile } from "../gemini-mcp-profile.js";
import { MultiNodeRouter, type NodeTransport } from "./router.js";
import { withMultiNodeRouting } from "./mcp-routing.js";
import { SqliteControlPlaneStore } from "./store.js";

test("recovered remote tasks remain usable by both conversations across coordinator restart", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "synrex-task-recovery-access-"));
  let store = new SqliteControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const capabilities = { toolMode: "codex" as const, features: [], labels: {}, workspaceRoots: ["/remote"],
    toolContracts: { open_workspace: 1, task_get: 1, task_cancel: 1, exec_command: 1 } };
  const local = store.ensureLocalNode({ platform: { os: "linux", arch: "x64" }, capabilities });
  const remote = store.registerRemoteNode({ id: "node_recovery_owner", platform: { os: "linux", arch: "x64" }, capabilities });
  const other = store.registerRemoteNode({ id: "node_other_owner", platform: { os: "linux", arch: "x64" }, capabilities });
  const localTaskId = "task_abcdef0123456789";
  let opens = 0;
  const forwarded: Array<{ nodeId: string; name: string; args: Record<string, unknown> }> = [];
  const transport: NodeTransport = { async call(nodeId, call) {
    forwarded.push({ nodeId, name: call.name, args: call.arguments });
    if (call.name === "open_workspace") return { structuredContent: {
      workspaceId: `ws_peer_${++opens}`, root: call.arguments.path,
      activeTasks: call.arguments.path === "/remote" ? [{ taskId: localTaskId, status: "working" }] : [],
    } };
    return { structuredContent: { taskId: call.arguments.taskId ?? localTaskId, status: "working" } };
  } };
  const handlers = new Map<string, (i: Record<string, unknown>, e: Record<string, unknown>) => unknown>();
  const register = () => {
    const target = { registerTool(name: string, _def: unknown, handler: (i: Record<string, unknown>, e: Record<string, unknown>) => unknown) {
      handlers.set(name, handler); return {};
    }, registerResource() { return {}; } } as unknown as McpRegistrationTarget;
    const routed = withMultiNodeRouting(target, { store, localNodeId: local.id,
      router: new MultiNodeRouter(store, transport, local.id) });
    for (const name of ["open_workspace", "task_get", "task_cancel", "exec_command"]) {
      (routed.registerTool as any)(name, {}, () => { throw Error("Unexpected local execution"); });
    }
  };
  register();
  const open = async (path: string, node = remote.id) => (await handlers.get("open_workspace")!({ path, node }, {}) as any).structuredContent;
  const a = await open("/remote"), b = await open("/remote");
  const taskId = a.activeTasks[0].taskId;
  assert.notEqual(a.workspaceId, b.workspaceId);
  assert.equal(b.activeTasks[0].taskId, taskId);
  assert.equal(store.resolveTask(taskId)?.workspaceId, a.workspaceId, "recovery must preserve the original binding");
  for (const workspaceId of [a.workspaceId, b.workspaceId]) {
    const got = await handlers.get("task_get")!({ workspaceId, taskId }, {}) as any;
    assert.equal(got.structuredContent.taskId, taskId);
    assert.equal(forwarded.at(-1)?.args.taskId, localTaskId);
  }
  store.close();
  store = new SqliteControlPlaneStore(dir);
  register();
  for (const workspaceId of [a.workspaceId, b.workspaceId]) {
    await handlers.get("task_get")!({ workspaceId, taskId }, {});
    await handlers.get("task_cancel")!({ workspaceId, taskId }, {});
    assert.equal(forwarded.at(-1)?.args.taskId, localTaskId);
    assert.equal(forwarded.at(-1)?.nodeId, remote.id);
    await handlers.get("exec_command")!({ workspaceId, cmd: `devspace-task get ${taskId}` }, {});
    assert.equal(forwarded.at(-1)?.args.cmd, `devspace-task get ${localTaskId}`);
  }
  const wrongRoot = await open("/remote/other"), wrongNode = await open("/remote", other.id);
  assert.notEqual(wrongNode.activeTasks[0].taskId, taskId);
  for (const workspaceId of [wrongRoot.workspaceId, wrongNode.workspaceId]) {
    for (const name of ["task_get", "task_cancel"]) {
      const before = forwarded.length;
      await assert.rejects(async () => handlers.get(name)!({ workspaceId, taskId }, {}), /does not belong/);
      assert.equal(forwarded.length, before, "unauthorized calls must not reach the peer");
    }
  }
});

test("task routing rewrites receipt identities without altering command output or embedded JSON", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "synrex-task-payload-"));
  const store = new SqliteControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const caps = { toolMode: "codex" as const, features: [], labels: {} };
  const local = store.ensureLocalNode({ platform: { os: "linux", arch: "x64" }, capabilities: caps });
  const peer = store.registerRemoteNode({ id: "node_payload", platform: { os: "linux", arch: "x64" }, capabilities: caps });
  store.bindWorkspace({ workspaceId: "ws_global", nodeId: peer.id, localWorkspaceId: "ws_local" });
  const localTaskId = "task_abcdef0123456789";
  const taskId = "task_" + "b".repeat(32);
  store.bindTask({ taskId, nodeId: peer.id, workspaceId: "ws_global", localTaskId });
  const source = `source contains ${localTaskId} and ${localTaskId}_suffix\n`;
  const payload = { taskId: localTaskId, workspaceId: "ws_local", nested: { taskId: localTaskId } };
  const router = new MultiNodeRouter(store, { async call() { return {
    content: [{ type: "text", text: source }], structuredContent: {
      taskId: localTaskId, status: "completed", result: source, sourceResult: source, payload,
      detail: { taskId: localTaskId, status: "completed", command: source },
    }, _meta: { card: { payload: { patch: source } } },
  }; } }, local.id);
  const handlers = new Map<string, (i: Record<string, unknown>, e: Record<string, unknown>) => unknown>();
  const target = { registerTool(name: string, _def: unknown, handler: (i: Record<string, unknown>, e: Record<string, unknown>) => unknown) {
    handlers.set(name, handler); return {};
  }, registerResource() { return {}; } } as unknown as McpRegistrationTarget;
  const routed = withMultiNodeRouting(target, { router, store, localNodeId: local.id });
  (routed.registerTool as any)("task_get", {}, () => { throw Error("Unexpected local call"); });
  const got = await handlers.get("task_get")!({ workspaceId: "ws_global", taskId }, {}) as any;
  assert.equal(got.content[0].text, source);
  assert.equal(got.structuredContent.result, source);
  assert.equal(got.structuredContent.sourceResult, source);
  assert.deepEqual(got.structuredContent.payload, payload);
  assert.equal(got._meta.card.payload.patch, source);
  assert.equal(got.structuredContent.taskId, taskId);
  assert.equal(got.structuredContent.detail.taskId, taskId);
  assert.equal(got.structuredContent.detail.command, source);
  assert.ok(got.content.some((item: any) => item.type === "text" && item.text.includes(taskId)), "text-only clients still need the global handle");
});

test("Gemini response flattening runs after multi-node routing and preserves coordinator handles", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "synrex-gemini-route-"));
  const store = new SqliteControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const local = store.ensureLocalNode({
    alias: "local", platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: {}, workspaceRoots: ["/local"] },
  });
  const remote = store.registerRemoteNode({
    id: "node_gemini_remote", alias: "gateway", platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: {}, workspaceRoots: ["/remote"],
      toolContracts: { open_workspace: 1, exec_command: 1, read: 1 } },
  });
  const router = new MultiNodeRouter(store, { async call(_nodeId, call) {
    return call.name === "open_workspace"
      ? { content: [{ type: "text", text: "Opened remote workspace." }], structuredContent: { workspaceId: "ws_remote", root: "/remote", mode: "checkout" } }
      : call.name === "read" ? { content: [{ type: "text", text: "Remote file contents." }], structuredContent: { result: "Remote file contents." } }
      : { content: [{ type: "text", text: "Remote command started." }], structuredContent: { taskId: "task_remote", running: true } };
  } }, local.id);
  const handlers = new Map<string, (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>>();
  const target: McpRegistrationTarget = {
    registerTool: ((name: string, _definition: unknown, handler: (...args: any[]) => Promise<unknown>) => {
      handlers.set(name, handler as (input: Record<string, unknown>, extra: Record<string, unknown>) => Promise<unknown>); return {};
    }) as unknown as McpRegistrationTarget["registerTool"],
    registerResource: (() => ({})) as unknown as McpRegistrationTarget["registerResource"],
  };
  // Match production composition: Gemini wraps the local target, then the
  // coordinator's routing wrapper dispatches before Gemini serializes results.
  const profiled = withGeminiMcpProfile(target);
  const routed = withMultiNodeRouting(profiled, { router, store, localNodeId: local.id });
  for (const name of ["open_host", "open_workspace", "exec_command", "read"]) {
    (routed.registerTool as any)(name, {}, async () => { throw new Error("unexpected local execution"); });
  }
  profiled.registerCompositeTools();
  for (const name of ["open_host", "open_workspace"]) {
    const opened = await handlers.get(name)!({ node: "gateway", ...(name === "open_workspace" ? { path: "/remote" } : {}) }, {}) as {
      content: Array<{ type: string; text: string }>;
      structuredContent: Record<string, unknown>;
    };
    assert.equal(opened.content.length, 1);
    assert.equal(opened.content[0].type, "text");
    assert.match(opened.content[0].text, /Execution node: gateway/);
    assert.ok(opened.content[0].text.includes(JSON.stringify(opened.structuredContent)));
    assert.equal(store.resolveWorkspace(String(opened.structuredContent.workspaceId))?.nodeId, remote.id);
    const command = await handlers.get("exec_command")!({ workspaceId: opened.structuredContent.workspaceId, cmd: "echo test" }, {}) as {
      content: Array<{ type: string; text: string }>;
      structuredContent: Record<string, unknown>;
    };
    assert.equal(command.content.length, 1);
    assert.ok(command.content[0].text.includes(JSON.stringify(command.structuredContent)));
  }
  const inspected = await handlers.get("inspect_workspace")!({ node: "gateway", path: "/remote", files: [{ path: "README.md" }] }, {}) as any;
  assert.equal(inspected.structuredContent.inspectionFailed, false);
  assert.equal(store.resolveWorkspace(inspected.structuredContent.workspaceId)?.nodeId, remote.id);
  assert.match(inspected.content[0].text, /Remote file contents/);
  assert.match(inspected.content[0].text, /Execution node: gateway/);
  await assert.rejects(() => handlers.get("inspect_workspace")!({ node: "gateway", path: "/remote", files: [] }, {}), /1 to 8/);
});

test("open_host selects an explicit online node and only existing advertised roots", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "synrex-open-host-"));
  const store = new SqliteControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const local = store.ensureLocalNode({
    alias: "local", platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: {}, workspaceRoots: ["/home/local"] },
  });
  const remote = store.registerRemoteNode({
    id: "node_gpu_host", alias: "gpu", platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: {}, workspaceRoots: ["/home/gpu/work", "/home/gpu/apps"],
      toolContracts: { open_workspace: 1, exec_command: 1 } },
  });
  const calls: Array<{ nodeId: string; name: string; args: Record<string, unknown> }> = [];
  let returnedRootOverride: string | undefined;
  const router = new MultiNodeRouter(store, { async call(nodeId, call) {
    calls.push({ nodeId, name: call.name, args: call.arguments });
    return call.name === "open_workspace"
      ? { structuredContent: { workspaceId: `ws_remote_host_${calls.length}`, root: returnedRootOverride ?? call.arguments.path, agentsFiles: [{ path: "AGENTS.md", content: "unrelated project" }] } }
      : { structuredContent: { result: "remote-host-ok" } };
  } }, local.id);
  const handlers = new Map<string, (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown>();
  const target: McpRegistrationTarget = {
    registerTool: ((name: string, _def: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => {
      handlers.set(name, handler); return {};
    }) as McpRegistrationTarget["registerTool"],
    registerResource: (() => ({})) as unknown as McpRegistrationTarget["registerResource"],
  };
  const surface = withMultiNodeRouting(target, { router, store, localNodeId: local.id });
  for (const name of ["open_host", "exec_command"]) {
    (surface.registerTool as unknown as (name: string, def: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => unknown)(
      name, {}, async (input) => ({ structuredContent: { workspaceId: "ws_local_host", root: input.path } }),
    );
  }
  await assert.rejects(() => Promise.resolve(handlers.get("open_host")!({ node: "unknown" }, {})), /Unknown execution node/);
  await assert.rejects(() => Promise.resolve(handlers.get("open_host")!({ node: "gpu", root: "/home/gpu" }, {})), /not an owner-authorized/);
  assert.equal(calls.length, 0);
  const opened = await handlers.get("open_host")!({ node: "gpu" }, {}) as Record<string, unknown>;
  const id = (opened.structuredContent as Record<string, unknown>).workspaceId as string;
  assert.equal(store.resolveWorkspace(id)?.nodeId, remote.id);
  await handlers.get("exec_command")!({ workspaceId: id, cmd: "hostname" }, {});
  assert.deepEqual(calls.map((c) => [c.nodeId, c.name]), [[remote.id, "open_workspace"], [remote.id, "exec_command"]]);
  assert.deepEqual(calls[0]?.args, { path: "/home/gpu/work", mode: "checkout" });
  const second = await handlers.get("open_host")!({ node: "gpu", root: "/home/gpu/apps" }, {}) as Record<string, unknown>;
  const host = second.structuredContent as Record<string, unknown>;
  assert.equal(host.scope, "host");
  assert.equal(host.root, "/home/gpu/apps");
  assert.deepEqual(host.allowedRoots, ["/home/gpu/work", "/home/gpu/apps"]);
  assert.equal(host.shellSandboxed, false);
  assert.equal(host.agentsFiles, undefined);
  assert.deepEqual(calls.at(-1)?.args, { path: "/home/gpu/apps", mode: "checkout" });
  returnedRootOverride = "/home/gpu/work";
  await assert.rejects(() => Promise.resolve(handlers.get("open_host")!({ node: "gpu", root: "/home/gpu/apps" }, {})), /different workspace root/);
});

test("MCP routing sends selected workspace to a remote node and keeps later tools sticky", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-mcp-routing-"));
  const store = new SqliteControlPlaneStore(stateDir);
  t.after(async () => {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const local = store.ensureLocalNode({
    alias: "local",
    platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: {}, workspaceRoots: ["/local"] },
  });
  const remote = store.registerRemoteNode({
    id: "node_remote",
    alias: "gpu",
    platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: { gpu: "true" }, workspaceRoots: ["/remote"], toolContracts: { open_workspace: 1, exec_command: 1, read: 1, task_get: 1, task_wait: 1 } },
  });
  const calls: Array<{ nodeId: string; name: string; args: Record<string, unknown> }> = [];
  const transport: NodeTransport = {
    async call(nodeId, call) {
      calls.push({ nodeId, name: call.name, args: call.arguments });
      if (call.name === "open_workspace") {
        return {
          content: [{ type: "text", text: "Opened workspace ws_remote." }],
          structuredContent: { workspaceId: "ws_remote", root: "/remote/repo" },
        };
      }
      if (call.name === "exec_command") {
        return {
          content: [{ type: "text", text: "task=task_local working" }],
          structuredContent: { taskId: "task_local", runId: "run_local", running: true },
        };
      }
      if (call.name === "task_get" || call.name === "task_wait") {
        return {
          content: [{ type: "text", text: `task=${String(call.arguments.taskId)} completed` }],
          structuredContent: {
            taskId: call.arguments.taskId, status: "completed", runId: "run_local",
            ...(call.arguments.detail === true ? { detail: {
              taskId: "task_local", status: "completed", runId: "run_local",
              revision: "r3", createdAt: new Date(Date.now() - 3_000).toISOString(),
              lastUpdatedAt: new Date().toISOString(), outputBytes: 3, outputLines: 1,
            } } : {}),
          },
        };
      }
      if (call.name === "read" && call.arguments.path === "media.png") {
        return {
          content: [{ type: "text", text: "remote preview" },
            { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
          structuredContent: { result: "remote preview",
            observation: { observationId: "obs_remote", source: { kind: "file.image", workspaceId: "ws_remote" } } },
        };
      }
      return { structuredContent: { result: "remote-read" } };
    },
  };
  const router = new MultiNodeRouter(store, transport, local.id);
  const handlers = new Map<string, (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown>();
  const target: McpRegistrationTarget = {
    registerTool: ((name: string, _def: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => {
      handlers.set(name, handler);
      return {};
    }) as McpRegistrationTarget["registerTool"],
    registerResource: (() => ({})) as unknown as McpRegistrationTarget["registerResource"],
  };
  const routed = withMultiNodeRouting(target, { router, store, localNodeId: local.id });
  (routed.registerTool as unknown as (name: string, def: unknown, handler: typeof handlers extends Map<string, infer H> ? H : never) => unknown)(
    "open_workspace",
    {},
    async () => ({ structuredContent: { workspaceId: "ws_local" } }),
  );
  (routed.registerTool as unknown as (name: string, def: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => unknown)(
    "read",
    {},
    async () => ({ structuredContent: { result: "local-read" } }),
  );
  for (const name of ["exec_command", "task_get", "task_wait"]) {
    (routed.registerTool as unknown as (name: string, def: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => unknown)(
      name,
      {},
      async () => ({ structuredContent: { result: "local" } }),
    );
  }

  const opened = await handlers.get("open_workspace")!({ path: "/remote/repo", node: "gpu" }, {} as Record<string, unknown>) as Record<string, unknown>;
  const workspaceId = (opened.structuredContent as Record<string, unknown>).workspaceId as string;
  assert.notEqual(workspaceId, "ws_remote");
  const read = await handlers.get("read")!({ workspaceId, path: "README.md" }, {}) as Record<string, unknown>;
  assert.equal((read.structuredContent as Record<string, unknown>).result, "remote-read");
  assert.deepEqual(calls.map((call) => [call.nodeId, call.name]), [
    [remote.id, "open_workspace"],
    [remote.id, "read"],
  ]);
  assert.equal(calls[1]?.args.workspaceId, "ws_remote");

  const grouped = await handlers.get("read")!({ workspaceId, files: [
    { path: "a.ts" }, { path: "b.ts", offset: 10, limit: 20 },
  ] }, {}) as { structuredContent: { files: Array<{ path: string; result: string }>; errorCount: number } };
  assert.deepEqual(grouped.structuredContent.files.map((file) => file.path), ["a.ts", "b.ts"]);
  assert.deepEqual(grouped.structuredContent.files.map((file) => file.result), ["remote-read", "remote-read"]);
  assert.equal(grouped.structuredContent.errorCount, 0);
  assert.equal(calls[2]?.args.path, "a.ts");
  assert.equal(calls[3]?.args.path, "b.ts");
  assert.equal(calls[3]?.args.files, undefined);

  const remoteImage = await handlers.get("read")!({ workspaceId, path: "media.png" }, {}) as {
    content: Array<{ type: string; data?: string }>;
    structuredContent: { observation: { observationId: string; source: { workspaceId: string } } };
  };
  assert.equal(remoteImage.content.find(item => item.type === "image")?.data, "iVBORw0KGgo=");
  assert.equal(remoteImage.structuredContent.observation.observationId, "obs_remote");
  assert.equal(remoteImage.structuredContent.observation.source.workspaceId, workspaceId);
  const mixedBatch = await handlers.get("read")!({ workspaceId, files: [
    { path: "media.png" }, { path: "b.ts" },
  ] }, {}) as {
    content: Array<{ type: string; data?: string }>;
    structuredContent: { observations: Array<{ path: string; observation: { source: { workspaceId: string } } }> };
  };
  assert.equal(mixedBatch.content.find(item => item.type === "image")?.data, "iVBORw0KGgo=");
  assert.equal(mixedBatch.structuredContent.observations[0]?.path, "media.png");
  assert.equal(mixedBatch.structuredContent.observations[0]?.observation.source.workspaceId, workspaceId);

  const started = await handlers.get("exec_command")!({ workspaceId, cmd: "sleep 5" }, {}) as Record<string, unknown>;
  const globalTaskId = (started.structuredContent as Record<string, unknown>).taskId as string;
  assert.match(globalTaskId, /^task_[0-9a-f]{32}$/);
  assert.notEqual(globalTaskId, "task_local");
  const task = await handlers.get("task_get")!({ workspaceId, taskId: globalTaskId }, {}) as Record<string, unknown>;
  assert.equal((task.structuredContent as Record<string, unknown>).taskId, globalTaskId);
  assert.equal(calls.at(-1)?.args.taskId, "task_local");
  const waited = await handlers.get("task_wait")!({ workspaceId, taskId: globalTaskId, sinceRevision: "prior" }, {}) as Record<string, unknown>;
  assert.equal((waited.structuredContent as Record<string, unknown>).taskId, globalTaskId);
  assert.equal(calls.at(-1)?.args.taskId, "task_local");
  assert.equal(calls.at(-1)?.args.sinceRevision, "prior");

  const compatTask = await handlers.get("exec_command")!(
    { workspaceId, cmd: `devspace-task get ${globalTaskId}` },
    {},
  ) as Record<string, unknown>;
  assert.equal((compatTask.structuredContent as Record<string, unknown>).taskId, globalTaskId);
  assert.equal(calls.at(-1)?.args.cmd, "devspace-task get task_local");

  const compatWait = await handlers.get("exec_command")!(
    { workspaceId, cmd: `devspace-task wait ${globalTaskId}` },
    {},
  ) as Record<string, unknown>;
  assert.equal((compatWait.structuredContent as Record<string, unknown>).taskId, globalTaskId);
  assert.equal(calls.at(-1)?.name, "task_wait", "compat wait must not relaunch a command");
  assert.equal(calls.at(-1)?.args.taskId, "task_local");

  const remoteFinal = await handlers.get("exec_command")!(
    { workspaceId, cmd: `devspace-task final ${globalTaskId}` }, {},
  ) as { structuredContent: { taskId: string; finalBarrier: { stage: string } } };
  assert.equal(remoteFinal.structuredContent.taskId, globalTaskId);
  assert.equal(remoteFinal.structuredContent.finalBarrier.stage, "terminal");
  assert.equal(calls.at(-2)?.name, "task_wait", "remote final cannot execute a new shell command");
  assert.equal(calls.at(-1)?.name, "task_get", "final barrier requires verified read-only state");
  const remoteNativeFinal = await handlers.get("task_wait")!(
    { workspaceId, taskId: globalTaskId, final: true }, {},
  ) as { structuredContent: { taskId: string; finalBarrier: { stage: string } } };
  assert.equal(remoteNativeFinal.structuredContent.taskId, globalTaskId);
  assert.equal(remoteNativeFinal.structuredContent.finalBarrier.stage, "terminal");

  const replayedStart = await handlers.get("exec_command")!(
    { workspaceId, cmd: "sleep 5" },
    {},
  ) as Record<string, unknown>;
  assert.equal(
    (replayedStart.structuredContent as Record<string, unknown>).taskId,
    globalTaskId,
  );

});

test("new task_wait polls legacy task_get-only peer without replaying execution", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "synrex-legacy-task-wait-"));
  const store = new SqliteControlPlaneStore(stateDir);
  t.after(async () => { store.close(); await rm(stateDir, { recursive: true, force: true }); });
  const local = store.ensureLocalNode({
    alias: "swy1", platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: {} },
  });
  const remote = store.registerRemoteNode({
    id: "node_legacy", alias: "gateway", platform: { os: "linux", arch: "x64" },
    capabilities: {
      toolMode: "codex", features: [], labels: {}, workspaceRoots: ["/gateway"],
      toolContracts: { open_workspace: 1, exec_command: 1, task_get: 1 },
    },
  });
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  let pollCount = 0;
  let corruptTaskId = false;
  const transport: NodeTransport = {
    async call(nodeId, call) {
      assert.equal(nodeId, remote.id);
      calls.push({ name: call.name, args: call.arguments });
      if (call.name === "open_workspace") {
        return { structuredContent: { workspaceId: "ws_legacy" } };
      }
      if (call.name === "exec_command") {
        return { structuredContent: { taskId: "task_legacy", running: true } };
      }
      if (call.name === "task_get") {
        pollCount++;
        return {
          content: [{ type: "text", text: "legacy task status" }],
          structuredContent: {
            taskId: corruptTaskId ? "task_other" : "task_legacy",
            revision: pollCount === 1 ? "r1" : "r2",
            status: pollCount === 1 ? "working" : "completed",
            exitCode: pollCount === 1 ? undefined : 0,
            detail: { command: "must-not-appear-in-model-context".repeat(100) },
          },
        };
      }
      throw new Error("Legacy node must never receive task_wait");
    },
  };
  const target = {
    registerTool: (name: string, _definition: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => {
      handlers.set(name, handler); return {};
    },
    registerResource: () => ({}),
  } as unknown as McpRegistrationTarget;
  const handlers = new Map<string, (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown>();
  const routed = withMultiNodeRouting(target, {
    router: new MultiNodeRouter(store, transport, local.id), store, localNodeId: local.id,
  });
  for (const name of ["open_workspace", "exec_command", "task_wait"]) {
    (routed.registerTool as unknown as (n: string, def: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => unknown)(
      name, {}, async () => ({ structuredContent: { result: "local" } }),
    );
  }
  const opened = await handlers.get("open_workspace")!({ path: "/gateway/project", node: "gateway" }, {});
  const workspaceId = (opened as { structuredContent: { workspaceId: string } }).structuredContent.workspaceId;
  const started = await handlers.get("exec_command")!({ workspaceId, cmd: "printf once" }, {});
  const taskId = (started as { structuredContent: { taskId: string } }).structuredContent.taskId;
  const waited = await handlers.get("task_wait")!({ workspaceId, taskId }, {}) as {
    structuredContent: { taskId: string; status: string; exitCode: number };
  };
  assert.equal(waited.structuredContent.taskId, taskId);
  assert.equal(waited.structuredContent.status, "completed");
  assert.equal(waited.structuredContent.exitCode, 0);
  assert.ok(JSON.stringify(waited).length < 500, "legacy wait response must remain compact");
  assert.equal(pollCount, 2);
  assert.equal(calls.filter((call) => call.name === "exec_command").length, 1);
  assert.equal(calls.some((call) => call.name === "task_wait"), false);
  assert.equal(calls.filter((call) => call.name === "task_get").every(
    (call) => call.args.taskId === "task_legacy" && call.args.detail === true,
  ), true);
  const waitedViaSixTools = await handlers.get("exec_command")!({
    workspaceId, cmd: `devspace-task wait ${taskId}`,
  }, {}) as { structuredContent: { taskId: string; status: string; exitCode: number } };
  assert.equal(waitedViaSixTools.structuredContent.taskId, taskId);
  assert.equal(waitedViaSixTools.structuredContent.status, "completed");
  assert.equal(waitedViaSixTools.structuredContent.exitCode, 0);
  assert.equal(calls.filter((call) => call.name === "exec_command").length, 1,
    "six-tool compatibility wait must use read-only task_get on the legacy peer");
  corruptTaskId = true;
  await assert.rejects(
    async () => handlers.get("task_wait")!({ workspaceId, taskId }, {}),
    /invalid or mismatched task receipt/,
  );
  assert.equal(calls.filter((call) => call.name === "exec_command").length, 1);
});


test("migrated coordinator preserves global workspace/task IDs while executing local sessions", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-migrated-local-route-"));
  const store = new SqliteControlPlaneStore(stateDir);
  t.after(async () => { store.close(); await rm(stateDir, { recursive: true, force: true }); });
  const local = store.ensureLocalNode({ alias: "swy1", platform: { os: "linux", arch: "x64" }, capabilities: { toolMode: "codex", features: [], labels: {} } });
  store.bindWorkspace({ workspaceId: "ws_global", nodeId: local.id, localWorkspaceId: "ws_original" });
  const globalTaskId = "task_" + "a".repeat(32);
  store.bindTask({ taskId: globalTaskId, nodeId: local.id, workspaceId: "ws_global", localTaskId: "task_original" });
  const handlers = new Map<string, (i: Record<string, unknown>, e: Record<string, unknown>) => unknown>();
  const target = {
    registerTool: (name: string, _def: unknown, handler: (i: Record<string, unknown>, e: Record<string, unknown>) => unknown) => { handlers.set(name, handler); return {}; },
    registerResource: () => ({}),
  } as unknown as McpRegistrationTarget;
  const transport: NodeTransport = { async call() { throw new Error("Local route must not dispatch to a worker"); } };
  const routed = withMultiNodeRouting(target, { router: new MultiNodeRouter(store, transport, local.id), store, localNodeId: local.id });
  const inputs: Record<string, unknown>[] = [];
  for (const name of ["read", "task_get", "task_wait", "exec_command"]) {
    (routed.registerTool as unknown as (n: string, d: unknown, h: (i: Record<string, unknown>) => unknown) => unknown)(name, {}, (input) => {
      inputs.push(input);
      if (input.workspaceId === "ws_other_local") throw new Error("Task does not belong to the workspace root");
      return { structuredContent: { workspaceId: input.workspaceId, ...(name === "read" ? {} : { taskId: "task_original" }) }, content: [{ type: "text", text: "workspace ws_original" }] };
    });
  }
  const read = await handlers.get("read")!({ workspaceId: "ws_global", path: "AGENTS.md" }, {}) as { structuredContent: { workspaceId: string } };
  assert.equal(inputs.at(-1)?.workspaceId, "ws_original"); assert.equal(read.structuredContent.workspaceId, "ws_global");
  const task = await handlers.get("task_get")!({ workspaceId: "ws_global", taskId: globalTaskId }, {}) as { structuredContent: { taskId: string } };
  assert.equal(inputs.at(-1)?.taskId, "task_original"); assert.equal(task.structuredContent.taskId, globalTaskId);
  const waited = await handlers.get("task_wait")!({ workspaceId: "ws_global", taskId: globalTaskId }, {}) as { structuredContent: { taskId: string } };
  assert.equal(inputs.at(-1)?.taskId, "task_original"); assert.equal(waited.structuredContent.taskId, globalTaskId);
  await handlers.get("exec_command")!({ workspaceId: "ws_global", cmd: `devspace-task get ${globalTaskId}` }, {});
  assert.equal(inputs.at(-1)?.cmd, "devspace-task get task_original");
  assert.equal(store.resolveTask(globalTaskId)?.localTaskId, "task_original");
  store.bindWorkspace({ workspaceId: "ws_resumed", nodeId: local.id, localWorkspaceId: "ws_resumed_local" });
  const resumed = await handlers.get("task_get")!({ workspaceId: "ws_resumed", taskId: globalTaskId }, {}) as typeof task;
  assert.equal(resumed.structuredContent.taskId, globalTaskId);
  assert.equal(inputs.at(-1)?.workspaceId, "ws_resumed_local");
  await assert.rejects(async () => handlers.get("exec_command")!({
    workspaceId: "ws_resumed", cmd: `devspace-task cancel ${globalTaskId}`,
  }, {}), /does not belong/);
  assert.equal(store.resolveTask(globalTaskId)?.workspaceId, "ws_global", "Recovery must not rebind the old receipt");
  store.bindWorkspace({ workspaceId: "ws_other", nodeId: local.id, localWorkspaceId: "ws_other_local" });
  await assert.rejects(async () => handlers.get("task_get")!({ workspaceId: "ws_other", taskId: globalTaskId }, {}), /does not belong to the workspace root/);
  const differentNode = store.registerRemoteNode({ id: "node_other", platform: local.platform, capabilities: local.capabilities });
  store.bindWorkspace({ workspaceId: "ws_elsewhere", nodeId: differentNode.id, localWorkspaceId: "ws_elsewhere_local" });
  await assert.rejects(async () => handlers.get("task_wait")!({ workspaceId: "ws_elsewhere", taskId: globalTaskId }, {}), /does not belong/);
});

test("MCP mount proxy calls are routed to the node that owns the workspace", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "synrex-mcp-mount-route-"));
  const store = new SqliteControlPlaneStore(stateDir);
  t.after(async () => { store.close(); await rm(stateDir, { recursive: true, force: true }); });
  const local = store.ensureLocalNode({
    alias: "swy1", platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex", features: [], labels: {}, workspaceRoots: ["/local"] },
  });
  const remote = store.registerRemoteNode({
    id: "node_gateway", alias: "gateway", platform: { os: "linux", arch: "x64" },
    capabilities: {
      toolMode: "codex", features: ["mcp.mount"], labels: {}, workspaceRoots: ["/gateway"],
      toolContracts: { open_workspace: 1, mcp_mount: 1 },
    },
  });
  const calls: Array<{ nodeId: string; name: string; args: Record<string, unknown> }> = [];
  const router = new MultiNodeRouter(store, { async call(nodeId, call) {
    calls.push({ nodeId, name: call.name, args: call.arguments });
    if (call.name === "open_workspace") {
      return { structuredContent: { workspaceId: "ws_gateway_local", root: "/gateway/project" } };
    }
    return {
      content: [{ type: "text", text: `remote:${call.name}` }],
      structuredContent: {
        server: typeof call.arguments.request === "string"
          ? (JSON.parse(call.arguments.request) as Record<string, unknown>).server
          : undefined,
        tool: typeof call.arguments.request === "string"
          ? (JSON.parse(call.arguments.request) as Record<string, unknown>).tool
          : undefined,
        workspaceId: call.arguments.workspaceId,
      },
    };
  } }, local.id);
  const handlers = new Map<string, (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown>();
  const target: McpRegistrationTarget = {
    registerTool: ((name: string, _definition: unknown, handler: (input: Record<string, unknown>, extra: Record<string, unknown>) => unknown) => {
      handlers.set(name, handler);
      return {};
    }) as McpRegistrationTarget["registerTool"],
    registerResource: (() => ({})) as unknown as McpRegistrationTarget["registerResource"],
  };
  const routed = withMultiNodeRouting(target, { router, store, localNodeId: local.id });
  (routed.registerTool as unknown as (name: string, definition: unknown, handler: (input: Record<string, unknown>) => unknown) => unknown)(
    "open_workspace", {}, async () => ({ structuredContent: { workspaceId: "ws_local" } }),
  );
  for (const name of ["mcp_mount"]) {
    (routed.registerTool as unknown as (name: string, definition: unknown, handler: (input: Record<string, unknown>) => unknown) => unknown)(
      name, {}, async () => ({ structuredContent: { local: true } }),
    );
  }

  const opened = await handlers.get("open_workspace")!({ path: "/gateway/project", node: "gateway" }, {});
  const workspaceId = (opened as { structuredContent: { workspaceId: string } }).structuredContent.workspaceId;
  const args = { workspaceId, request: JSON.stringify({ server: "agent-desktop", tool: "desktop_snapshot", arguments: { app: "Files" } }) };
  const result = await handlers.get("mcp_mount")!(args, {}) as {
    structuredContent: { workspaceId: string; server: string; tool: string };
  };

  assert.equal(result.structuredContent.workspaceId, workspaceId);
  assert.equal(result.structuredContent.server, "agent-desktop");
  assert.equal(result.structuredContent.tool, "desktop_snapshot");
  assert.deepEqual(calls.map((call) => [call.nodeId, call.name]), [
    [remote.id, "open_workspace"],
    [remote.id, "mcp_mount"],
  ]);
  assert.equal(calls[1]?.args.workspaceId, "ws_gateway_local");
  assert.equal(calls[1]?.args.request, args.request);
});
