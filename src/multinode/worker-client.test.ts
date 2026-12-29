import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test from "node:test";
import type { ToolInvoker } from "../tool-invoker.js";
import type { NodeLinkRequest } from "./link-hub.js";
import { NodeWorkerClient } from "./worker-client.js";
import { sanitizeDiagnostic } from "../diagnostic-trace.js";

test("peer re-advertises locally authorized roots when they change without restarting", async () => {
  let roots = ["/test/current"];
  const seen: Array<{ path: string; roots?: string[] }> = [];
  const worker = new NodeWorkerClient({
    gatewayUrl: "https://controller.example", nodeToken: "test-token",
    node: {
      id: "node_roots", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 }, platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {}, workspaceRoots: [...roots] },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    pollWaitMs: 1000, heartbeatMs: 15000,
    invoker: { call: async () => ({}) } as unknown as ToolInvoker,
    resolveWorkspaceRoots: () => roots,
    fetchImpl: (async (input, init) => {
      const body = JSON.parse(String(init?.body));
      seen.push({ path: String(input).split("/").pop()!, roots: body.node?.capabilities?.workspaceRoots });
      return new Response(JSON.stringify({ ok: true }));
    }) as typeof fetch,
  });
  const heartbeat = () => (worker as unknown as {heartbeat(): Promise<void>}).heartbeat();
  await worker.register();
  roots = ["/test/current", "/test/owner-approved"];
  await heartbeat();
  roots = ["/test/current"];
  await heartbeat();
  await heartbeat();
  assert.deepEqual(seen, [
    {path:"register",roots:["/test/current"]},
    {path:"register",roots:["/test/current","/test/owner-approved"]},
    {path:"register",roots:["/test/current"]},
    {path:"heartbeat",roots:undefined},
  ]);
  await worker.close();
});

test("peer control HTTP honors proxy variables without Node startup flags and bypasses loopback", async (t) => {
  const saved = Object.fromEntries([
    "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy",
    "NO_PROXY", "no_proxy", "NODE_USE_ENV_PROXY",
  ].map((key) => [key, process.env[key]]));
  const proxyRequests: string[] = [];
  const proxy = createServer((request, response) => {
    proxyRequests.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ ok: true }));
  });
  const local = createServer((_request, response) => {
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ local: true }));
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  await new Promise<void>((resolve) => local.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await Promise.all([new Promise<void>((resolve) => proxy.close(() => resolve())),
      new Promise<void>((resolve) => local.close(() => resolve()))]);
  });
  const proxyPort = (proxy.address() as { port: number }).port;
  const localPort = (local.address() as { port: number }).port;
  for (const key of Object.keys(saved)) delete process.env[key];
  process.env.HTTP_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.HTTPS_PROXY = `http://127.0.0.1:${proxyPort}`;
  process.env.NO_PROXY = "";
  const createWorker = (gatewayUrl: string) => new NodeWorkerClient({
    gatewayUrl,
    node: {
      id: "node_proxy", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 }, platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "secret", pollWaitMs: 1_000, heartbeatMs: 15_000,
    invoker: { call: async () => ({}) } as unknown as ToolInvoker,
  });
  const remote = createWorker("http://unresolvable-controller.invalid");
  const direct = createWorker(`http://127.0.0.1:${localPort}`);
  t.after(async () => { await remote.close(); await direct.close(); });
  const request = (worker: NodeWorkerClient) => (worker as unknown as {
    request(action: string, body: unknown, timeoutMs: number): Promise<unknown>;
  }).request("heartbeat", {}, 1000);
  assert.deepEqual(await request(remote), { ok: true });
  assert.deepEqual(proxyRequests, ["http://unresolvable-controller.invalid/_devspace/node/v1/heartbeat"]);
  assert.deepEqual(await request(direct), { local: true });
  assert.equal(proxyRequests.length, 1, "loopback traffic must not be proxied");
});

test("worker logs which control RPC failed with a safe nested error code", async () => {
  const diagnostics: ReturnType<typeof sanitizeDiagnostic>[] = [];
  const worker = new NodeWorkerClient({
    gatewayUrl: "https://controller.example",
    node: {
      id: "node_diagnostic", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 }, platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "private-token", pollWaitMs: 1_000, heartbeatMs: 15_000,
    invoker: { call: async () => ({}) } as unknown as ToolInvoker,
    fetchImpl: (async () => {
      throw new TypeError("fetch failed: private-address", {
        cause: Object.assign(new Error("sensitive network info"), { code: "ETIMEDOUT" }),
      });
    }) as typeof fetch,
    onDiagnostic: (event, fields) => diagnostics.push(sanitizeDiagnostic(event, fields)),
  });
  const call = (worker as unknown as {
    request(action: string, body: unknown, timeoutMs: number): Promise<unknown>;
  }).request.bind(worker);
  await assert.rejects(() => call("poll", {}, 1000), /fetch failed/);
  assert.equal(diagnostics.length, 1);
  assert.equal(diagnostics[0]?.event, "node_transport");
  assert.equal(diagnostics[0]?.stage, "peer_poll");
  assert.equal(diagnostics[0]?.errorCategory, "timeout");
  assert.equal(diagnostics[0]?.errorCode, "ETIMEDOUT");
  assert.equal(diagnostics[0]?.phase, 0);
  assert.ok(!JSON.stringify(diagnostics).includes("private-address"));
  assert.ok(!JSON.stringify(diagnostics).includes("private-token"));
});

test("worker uses secondary controller URL only for transport faults", async () => {
  const seen: string[] = [];
  let primaryStatus = 0;
  const client = new NodeWorkerClient({
    gatewayUrl: "http://127.0.0.1:7678",
    gatewayFallbackUrl: "https://controller.example",
    node: {
      id: "node_failover", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "test-token", pollWaitMs: 1_000, heartbeatMs: 15_000,
    invoker: { call: async () => ({}) } as unknown as ToolInvoker,
    fetchImpl: (async (url: string | URL | Request) => {
      const requestUrl = String(url);
      seen.push(requestUrl);
      if (requestUrl.startsWith("http://127.0.0.1")) {
        if (primaryStatus === 0) throw new TypeError("SSH tunnel offline");
        return new Response("unauthorized", { status: primaryStatus });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { "content-type": "application/json" },
      });
    }) as typeof fetch,
  });
  const call = (client as unknown as {
    request(action: string, body: unknown, timeoutMs: number): Promise<unknown>;
  }).request.bind(client);
  assert.deepEqual(await call("heartbeat", {}, 2000), { ok: true });
  assert.equal(seen.length, 2);
  assert.ok(seen[1]?.startsWith("https://controller.example"));
  primaryStatus = 401;
  await assert.rejects(() => call("heartbeat", {}, 2000), /401/);
  assert.equal(seen.length, 3, "401 must not fall back to a different address");
});

test("failed primary is diagnosable after fallback and telemetry errors do not break requests", async () => {
  const events: ReturnType<typeof sanitizeDiagnostic>[] = [];
  const client = new NodeWorkerClient({
    gatewayUrl: "https://first.example", gatewayFallbackUrl: "https://second.example",
    node: {
      id: "node_metrics", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 }, platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "private", pollWaitMs: 1_000, heartbeatMs: 15_000,
    invoker: { call: async () => ({}) } as unknown as ToolInvoker,
    fetchImpl: (async (url: string | URL | Request) => String(url).includes("first.example")
      ? new Response("private gateway error text", { status: 503 })
      : new Response(JSON.stringify({ ok: true }), {
        status: 200, headers: { "content-type": "application/json" },
      })) as typeof fetch,
    onMetric: () => { throw new Error("observability exporter failed"); },
    onDiagnostic: (event, fields) => events.push(sanitizeDiagnostic(event, fields)),
  });
  const call = (client as unknown as {
    request(action: string, body: unknown, timeoutMs: number): Promise<unknown>;
  }).request.bind(client);
  assert.deepEqual(await call("heartbeat", {}, 1000), { ok: true });
  assert.equal(events.length, 1);
  assert.equal(events[0]?.stage, "peer_heartbeat");
  assert.equal(events[0]?.errorCategory, "transport");
  assert.equal(events[0]?.status, 503);
  assert.ok(!JSON.stringify(events).includes("private gateway error text"));
});

test("timeout of the primary control URL attempts the secondary URL", async () => {
  const seen: string[] = [];
  const client = new NodeWorkerClient({
    gatewayUrl: "http://127.0.0.1:7678", gatewayFallbackUrl: "https://backup.example",
    node: {
      id: "node_timeout", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 }, platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "private-token", pollWaitMs: 1_000, heartbeatMs: 15_000,
    invoker: { call: async () => ({}) } as unknown as ToolInvoker,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(String(url));
      if (String(url).includes("127.0.0.1")) return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("deadline", "AbortError")), { once: true });
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  const call = (client as unknown as {
    request(action: string, body: unknown, timeoutMs: number): Promise<unknown>;
  }).request.bind(client);
  const timeout = new Promise<never>((_resolve, reject) => {
    setTimeout(() => reject(new Error("backup URL was not tried")), 500);
  });
  assert.deepEqual(await Promise.race([call("heartbeat", {}, 25), timeout]), { ok: true });
  assert.equal(seen.length, 2);
  assert.ok(seen[1]?.startsWith("https://backup.example"));
});

test("redelivery of a still-active write does not report an indeterminate outcome", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "synrex-inflight-delivery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  let releaseWrite!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseWrite = resolve; });
  let writes = 0;
  let completed = 0;
  const worker = new NodeWorkerClient({
    gatewayUrl: "https://controller.example",
    node: {
      id: "node_inflight", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 }, platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token", pollWaitMs: 1_000, heartbeatMs: 15_000,
    stateDir: root,
    invoker: { async call() { writes += 1; await blocked; return { structuredContent: { ok: true } }; } } as unknown as ToolInvoker,
    fetchImpl: (async () => {
      completed += 1;
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch,
  });
  const schedule = (worker as unknown as {
    schedule(request: NodeLinkRequest): Promise<void>;
  }).schedule.bind(worker);
  const request: NodeLinkRequest = {
    id: "nrq_inflight-write", createdAt: new Date().toISOString(),
    call: { name: "apply_patch", arguments: { workspaceId: "ws_project", patch: "write once" } },
  };
  const first = schedule(request);
  for (let i = 0; i < 40 && writes < 1; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(writes, 1);
  await schedule(request);
  assert.equal(writes, 1);
  assert.equal(completed, 0, "duplicate must not acknowledge while original is running");
  releaseWrite();
  await first;
  assert.equal(writes, 1);
  assert.equal(completed, 1);
});

test("failed peer poll reconnects without waiting for an unrelated active tool", async (t) => {
  let started!: () => void;
  const toolStarted = new Promise<void>((resolve) => { started = resolve; });
  let release!: () => void;
  const toolFinished = new Promise<void>((resolve) => { release = resolve; });
  let registers = 0;
  let polls = 0;
  let executed = 0;
  const request: NodeLinkRequest = {
    id: "nrq_ongoing-write", createdAt: new Date().toISOString(),
    call: { name: "apply_patch", arguments: { workspaceId: "ws_same", patch: "test" } },
  };
  const json = (data: unknown) => new Response(JSON.stringify(data), {
    status: 200, headers: { "content-type": "application/json" },
  });
  const client = new NodeWorkerClient({
    gatewayUrl: "https://coordinator.example",
    node: {
      id: "node_reconnect", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 }, platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token", pollWaitMs: 1_000, heartbeatMs: 60_000,
    maxConcurrentCalls: 2,
    invoker: { async call() { executed += 1; started(); await toolFinished; return { structuredContent: { ok: true } }; } } as unknown as ToolInvoker,
    fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
      const action = String(url).split("/").at(-1);
      if (action === "register") { registers += 1; return json({ ok: true }); }
      if (action === "complete") return json({ ok: true });
      if (action !== "poll") throw new Error("Unexpected control API action");
      polls += 1;
      if (polls === 1) return json({ ok: true, request });
      if (polls === 2) {
        await toolStarted;
        throw Object.assign(new Error("control link disconnected"), { code: "ECONNRESET" });
      }
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }) as typeof fetch,
  });
  t.after(async () => { release(); await client.close(); });
  client.start();
  for (let i = 0; i < 150 && registers < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(executed, 1);
  assert.ok(registers >= 2, "control loop should re-register even while another poller executes a write");
  release();
});

test("worker runs parallel reads but preserves per-workspace write ordering", async () => {
  let releaseReads!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseReads = resolve; });
  const calls: string[] = [];
  const worker = new NodeWorkerClient({
    gatewayUrl: "https://gateway.example",
    node: {
      id: "node_concurrent", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token", pollWaitMs: 1_000, heartbeatMs: 15_000,
    invoker: {
      async call(name: string, args: { path?: string }) {
        calls.push(name === "read" ? String(args.path) : name);
        if (name === "read") await blocked;
        return { structuredContent: { ok: true } };
      },
    } as unknown as ToolInvoker,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { "content-type": "application/json" },
    })) as typeof fetch,
  });
  const schedule = (worker as unknown as {
    schedule(request: NodeLinkRequest): Promise<void>;
  }).schedule.bind(worker);
  const makeCall = (id: string, name: string, path?: string): NodeLinkRequest => ({
    id: `nrq_${id}`, createdAt: new Date().toISOString(),
    call: { name, arguments: { workspaceId: "ws_same", path } },
  });
  const first = schedule(makeCall("read-a", "read", "a"));
  const second = schedule(makeCall("read-b", "read", "b"));
  const write = schedule(makeCall("write", "apply_patch"));
  for (let i = 0; i < 30 && calls.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.deepEqual(calls, ["a", "b"]);
  releaseReads();
  await Promise.all([first, second, write]);
  assert.deepEqual(calls, ["a", "b", "apply_patch"]);
  assert.equal((worker as unknown as { workspaceGates: Map<string, unknown> }).workspaceGates.size, 0,
    "completed workspaces must not retain scheduler gates indefinitely");
});

test("worker serializes physical checkout across different conversation workspace IDs", async () => {
  let releaseRead!: () => void;
  const blocked = new Promise<void>((resolve) => { releaseRead = resolve; });
  const observed: string[] = [];
  const worker = new NodeWorkerClient({
    gatewayUrl: "https://gateway.example",
    node: {
      id: "node_shared_root", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token", pollWaitMs: 1_000, heartbeatMs: 15_000,
    resolveWorkspaceRoot: async (id) => id === "ws_other" ? "/other/repo" : "/shared/repo",
    invoker: {
      async call(name: string, args: { workspaceId: string }) {
        observed.push(`${name}:${args.workspaceId}`);
        if (name === "read") await blocked;
        return { structuredContent: { ok: true } };
      },
    } as unknown as ToolInvoker,
    fetchImpl: (async () => new Response(JSON.stringify({ ok: true }), {
      status: 200, headers: { "content-type": "application/json" },
    })) as typeof fetch,
  });
  const schedule = (worker as unknown as {
    schedule(request: NodeLinkRequest): Promise<void>;
  }).schedule.bind(worker);
  const call = (id: string, name: string, workspaceId: string): NodeLinkRequest => ({
    id: `nrq_${id}`, createdAt: new Date().toISOString(),
    call: { name, arguments: { workspaceId } },
  });
  const first = schedule(call("a", "read", "ws_conversation_1"));
  const sameRootWriter = schedule(call("b", "apply_patch", "ws_conversation_2"));
  const otherRootWriter = schedule(call("c", "apply_patch", "ws_other"));
  for (let i = 0; i < 20 && observed.length < 2; i++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(observed.includes("read:ws_conversation_1"));
  assert.ok(observed.includes("apply_patch:ws_other"));
  assert.ok(!observed.includes("apply_patch:ws_conversation_2"));
  releaseRead();
  await Promise.all([first, sameRootWriter, otherRootWriter]);
  assert.ok(observed.includes("apply_patch:ws_conversation_2"));
  assert.equal((worker as unknown as { workspaceGates: Map<string, unknown> }).workspaceGates.size, 0);
});

test("worker close interrupts reconnect backoff and heartbeat requests never overlap", async () => {
  let registrations = 0;
  let heartbeats = 0;
  const worker = new NodeWorkerClient({
    gatewayUrl: "https://gateway.example",
    node: {
      id: "node_backoff", kind: "local", health: "online",
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(), lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token", pollWaitMs: 1_000, heartbeatMs: 5,
    invoker: { call: async () => ({}) } as unknown as ToolInvoker,
    fetchImpl: (async (input, init) => {
      if (String(input).endsWith("/register")) {
        registrations += 1;
        throw new Error("gateway unavailable");
      }
      heartbeats += 1;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
      });
    }) as typeof fetch,
  });
  worker.start();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(registrations, 1);
  assert.equal(heartbeats, 1);
  const startedAt = performance.now();
  await worker.close();
  assert.ok(performance.now() - startedAt < 200);
});

test("worker replays a persisted completion instead of re-executing after delivery failure", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-worker-receipt-"));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });
  const request: NodeLinkRequest = {
    id: "nrq_11111111-1111-4111-8111-111111111111",
    createdAt: new Date().toISOString(),
    call: {
      name: "exec_command",
      arguments: { workspaceId: "ws_local", cmd: "sleep 5" },
    },
  };
  let executions = 0;
  let completionAttempts = 0;
  const invoker = {
    async call() {
      executions += 1;
      return {
        content: [{ type: "text", text: "task=task_local working" }],
        structuredContent: { taskId: "task_local", runId: "run_local", running: true },
      };
    },
  } as unknown as ToolInvoker;
  const fetchImpl = async (input: string | URL | Request): Promise<Response> => {
    const url = String(input);
    if (!url.endsWith("/complete")) throw new Error(`Unexpected request: ${url}`);
    completionAttempts += 1;
    if (completionAttempts === 1) throw new Error("link dropped after execution");
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const options = {
    gatewayUrl: "https://gateway.example",
    node: {
      id: "node_worker",
      kind: "local" as const,
      health: "online" as const,
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex" as const, features: [], labels: {} },
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token",
    pollWaitMs: 1_000,
    heartbeatMs: 15_000,
    invoker,
    fetchImpl: fetchImpl as typeof fetch,
    stateDir,
  };

  const firstWorker = new NodeWorkerClient(options);
  await assert.rejects(
    () => (firstWorker as unknown as { execute(request: NodeLinkRequest): Promise<void> }).execute(request),
    /link dropped/,
  );
  assert.equal(executions, 1);

  const secondWorker = new NodeWorkerClient(options);
  await (secondWorker as unknown as { execute(request: NodeLinkRequest): Promise<void> }).execute(request);
  assert.equal(executions, 1);
  assert.equal(completionAttempts, 2);
});

test("worker does not replay a non-idempotent tool after the started journal survives a crash window", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-worker-started-journal-"));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });
  const request: NodeLinkRequest = {
    id: "nrq_22222222-2222-4222-8222-222222222222",
    createdAt: new Date().toISOString(),
    call: {
      name: "semantic_edit",
      arguments: {
        workspaceId: "ws_local",
        action: "insert_after",
        path: "src/example.ts",
        symbol: "target",
        body: "sideEffect();",
      },
    },
  };
  let executions = 0;
  const invoker = {
    async call() {
      executions += 1;
      return { structuredContent: { result: "edited" } };
    },
  } as unknown as ToolInvoker;
  const completions: Array<Record<string, unknown>> = [];
  const fetchImpl = async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    completions.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };
  const options = {
    gatewayUrl: "https://gateway.example",
    node: {
      id: "node_worker",
      kind: "local" as const,
      health: "online" as const,
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex" as const, features: [], labels: {} },
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token",
    pollWaitMs: 1_000,
    heartbeatMs: 15_000,
    invoker,
    fetchImpl: fetchImpl as typeof fetch,
    stateDir,
  };

  const firstWorker = new NodeWorkerClient(options);
  const originalWriteReceipt = (firstWorker as unknown as {
    writeReceipt(receipt: { state: string }): Promise<void>;
  }).writeReceipt.bind(firstWorker);
  let writes = 0;
  (firstWorker as unknown as {
    writeReceipt(receipt: { state: string }): Promise<void>;
  }).writeReceipt = async (receipt) => {
    writes += 1;
    if (writes === 2) throw new Error("crash after tool side effect");
    await originalWriteReceipt(receipt);
  };
  await assert.rejects(
    () => (firstWorker as unknown as { execute(request: NodeLinkRequest): Promise<void> }).execute(request),
    /crash after tool side effect/,
  );
  assert.equal(executions, 1);

  const secondWorker = new NodeWorkerClient(options);
  await (secondWorker as unknown as { execute(request: NodeLinkRequest): Promise<void> }).execute(request);
  assert.equal(executions, 1);
  const error = completions.at(-1)?.error as { name?: string } | undefined;
  assert.equal(error?.name, "IndeterminateNodeToolOutcome");
});

test("worker may replay a read-only tool after the started journal survives a crash window", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-worker-safe-replay-"));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
  });
  const request: NodeLinkRequest = {
    id: "nrq_33333333-3333-4333-8333-333333333333",
    createdAt: new Date().toISOString(),
    call: {
      name: "read",
      arguments: { workspaceId: "ws_local", path: "README.md" },
    },
  };
  let executions = 0;
  const invoker = {
    async call() {
      executions += 1;
      return { structuredContent: { result: "ok" } };
    },
  } as unknown as ToolInvoker;
  const fetchImpl = async (): Promise<Response> => new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  const options = {
    gatewayUrl: "https://gateway.example",
    node: {
      id: "node_worker",
      kind: "local" as const,
      health: "online" as const,
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex" as const, features: [], labels: {} },
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token",
    pollWaitMs: 1_000,
    heartbeatMs: 15_000,
    invoker,
    fetchImpl: fetchImpl as typeof fetch,
    stateDir,
  };

  const firstWorker = new NodeWorkerClient(options);
  const originalWriteReceipt = (firstWorker as unknown as {
    writeReceipt(receipt: { state: string }): Promise<void>;
  }).writeReceipt.bind(firstWorker);
  let writes = 0;
  (firstWorker as unknown as {
    writeReceipt(receipt: { state: string }): Promise<void>;
  }).writeReceipt = async (receipt) => {
    writes += 1;
    if (writes === 2) throw new Error("crash after read");
    await originalWriteReceipt(receipt);
  };
  await assert.rejects(
    () => (firstWorker as unknown as { execute(request: NodeLinkRequest): Promise<void> }).execute(request),
    /crash after read/,
  );
  assert.equal(executions, 1);

  const secondWorker = new NodeWorkerClient(options);
  await (secondWorker as unknown as { execute(request: NodeLinkRequest): Promise<void> }).execute(request);
  assert.equal(executions, 2);
});

test("worker shutdown aborts concurrent poll and heartbeat requests", async () => {
  let activeLongRequests = 0;
  let abortedLongRequests = 0;
  const fetchImpl = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input);
    if (url.endsWith("/register")) {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (!url.endsWith("/poll") && !url.endsWith("/heartbeat")) {
      throw new Error(`Unexpected request: ${url}`);
    }
    activeLongRequests += 1;
    return await new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      signal?.addEventListener("abort", () => {
        abortedLongRequests += 1;
        reject(new DOMException("aborted", "AbortError"));
      }, { once: true });
    });
  };
  const invoker = { call: async () => ({}) } as unknown as ToolInvoker;
  const worker = new NodeWorkerClient({
    gatewayUrl: "https://gateway.example",
    node: {
      id: "node_worker_shutdown",
      kind: "local",
      health: "online",
      protocol: { major: 1, minor: 0 },
      platform: { os: "linux", arch: "x64" },
      capabilities: { toolMode: "codex", features: [], labels: {} },
      createdAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    },
    nodeToken: "token",
    pollWaitMs: 1_000,
    heartbeatMs: 10,
    invoker,
    fetchImpl: fetchImpl as typeof fetch,
  });
  worker.start();
  for (let attempt = 0; attempt < 50 && activeLongRequests < 2; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.ok(activeLongRequests >= 2);
  const startedAt = performance.now();
  await worker.close();
  assert.ok(performance.now() - startedAt < 500);
  assert.ok(abortedLongRequests >= 2);
});
