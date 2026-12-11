import assert from "node:assert/strict";
import { defaultGuardedCodingPolicy } from "./guarded-coding.js";
import { test } from "node:test";
import { createConsoleSession, verifyConsoleSession } from "./console-router.js";
import { registerSynrexConsole } from "./console-router.js";
import express from "express";
import type { Server } from "node:http";
import { mkdtemp, rm, mkdir, writeFile, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DiagnosticTrace } from "./diagnostic-trace.js";
import type { ServerConfig } from "./config.js";
import { openDatabase } from "./db/client.js";
import { UsageTrafficRecorder } from "./usage-ledger.js";
import { readConsoleSnapshot } from "./console-snapshot.js";
import { CodingWorkflowStore } from "./coding-workflows.js";
import { WorkflowRuntime } from "./workflow-runtime.js";
import { DesignCouncilRunner } from "./design-council.js";
import { lockOAuthEnrollment, getOAuthEnrollmentStatus, recordOAuthEnrollmentGrant, closeOAuthEnrollmentAfterGrant } from "./oauth-enrollment.js";
import { ToolInvoker } from "./tool-invoker.js";
import * as z from "zod/v4";
import { execFileSync } from "node:child_process";

function isolatedFixture(source: string, managed: string) {
  const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q");
  git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "fixture");
  return async () => {
    const root = path.join(managed, "worker");
    git("worktree", "add", "--detach", root, "HEAD");
    return { id: "ws_console_fixture", root };
  };
}

test("delivery routes require owner authentication and same origin before resolving a run", async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "delivery-http-"));
  const app = express(), origin = "https://console.example.test", ownerToken = "delivery-owner";
  const handle = registerSynrexConsole(app, { stateDir, publicBaseUrl: origin, oauth: { ownerToken } } as ServerConfig);
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(async () => { handle.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await rm(stateDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api/workflows/runs/wfr_test/delivery`;
  for (const action of ["preview", "export-patch", "merge", "cleanup"]) {
    const method = action === "preview" ? "GET" : "POST";
    assert.equal((await fetch(`${base}/${action}`, { method })).status, 401);
    assert.equal((await fetch(`${base}/${action}`, { method, headers: {
      cookie: `rev_console=${createConsoleSession(ownerToken)}`, origin: "https://evil.test", "content-type": "application/json",
    } })).status, 403);
  }
});

test("V2.3 browse, brainstorm dispatch and atomic followup HTTP boundaries", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "console-wave1-"));
  const root = path.join(stateDir, "repo");
  await mkdir(path.join(root, "git", "ros"), { recursive: true });
  await writeFile(path.join(root, "git", ".git"), "gitdir: /never/inspect");
  await writeFile(path.join(root, "git", "ros", "package.xml"), "<package/>");
  await symlink(stateDir, path.join(root, "escape"), "dir");
  let blocked = false;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const councilRunner = new DesignCouncilRunner({ stateDir, agentExecutor: { async run() {
    if (blocked) await gate;
    return { status: "completed", responseText: '{"rootCause":"cause","minimalPlan":"plan","allowedPaths":["src/core.ts"]}' };
  } } });
  const runtime = new WorkflowRuntime({ policyPort: defaultGuardedCodingPolicy, stateDir, worktreeRoot: path.join(stateDir, "worktrees"), commandExecutor: { run: async () => ({ exitCode: 0, output: "ok" }) }, agentExecutor: { run: async () => ({ status: "completed", responseText: "done" }) } });
  const app = express(), origin = "https://console.example.test", ownerToken = "wave1-secret";
  const worktreeRoot = path.join(stateDir, "worktrees");
  await mkdir(worktreeRoot);
  const openWorkspace = isolatedFixture(root, worktreeRoot);
  const handle = registerSynrexConsole(app, { stateDir, publicBaseUrl: origin, worktreeRoot, allowedRoots: [root], oauth: { ownerToken }, subagents: { enabled: true, instructions: "on-demand", providers: [] } } as unknown as ServerConfig,
    { councilRunner, workflowRuntime: runtime, openWorkspace, listWorkers: () => [{ id: "codex", enabled: true, available: true }, { id: "claude", enabled: true, available: true }] });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(async () => { release(); await councilRunner.close(); await runtime.close(); handle.close(); server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())); await rm(stateDir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api/workflows`;
  const headers = { cookie: `rev_console=${createConsoleSession(ownerToken)}`, origin, "content-type": "application/json" };
  const post = (route: string, body: unknown) => fetch(`${base}${route}`, { method: "POST", headers, body: JSON.stringify(body) });
  assert.equal((await fetch(`${base}/browse`)).status, 401);
  const browse = await fetch(`${base}/browse`, { headers });
  assert.equal(browse.status, 200);
  const listing = await browse.json() as { entries: Array<{ name: string; isGitRepo: boolean; isRos2Pkg: boolean }> };
  assert.ok(listing.entries.some((e) => e.name === "git" && e.isGitRepo));
  assert.ok(listing.entries.some((e) => e.name === "ros" && e.isRos2Pkg));
  for (const outside of [`${root}/../`, path.join(root, "escape")]) assert.equal((await fetch(`${base}/browse?root=${encodeURIComponent(outside)}`, { headers })).status, 403);
  for (const query of ["root=a&root=b", "depth=nope", "q=a&q=b"]) assert.equal((await fetch(`${base}/browse?${query}`, { headers })).status, 400);
  const creation = await post("/councils", { scopeMode: "brainstorm", locale: "en", mode: "fast", prompt: "Explore options", participants: ["codex", "claude"] });
  assert.equal(creation.status, 201);
  const { council } = await creation.json() as { council: { councilId: string; workspaceRoot: string; scopeMode: string } };
  assert.equal(council.workspaceRoot, "");
  assert.equal(council.scopeMode, "brainstorm");
  await councilRunner.waitForIdle();
  const id = council.councilId;
  const missing = await post(`/councils/${id}/dispatch`, {});
  assert.equal(missing.status, 409);
  assert.match((await missing.json() as { error: string }).error, /workspaceRoot/);
  assert.equal((await post(`/councils/${id}/dispatch`, { workspaceRoot: path.join(root, "escape") })).status, 409);
  assert.equal((await post(`/councils/${id}/followup`, { steeringPrompt: "Refine", expectedRound: 99 })).status, 409);
  assert.equal((await post(`/councils/${id}/followup`, { steeringPrompt: "" })).status, 400);
  assert.equal((await fetch(`${base}/councils/${id}/followup`, { method: "POST", headers: { ...headers, origin: "https://evil.test" }, body: '{"steeringPrompt":"Refine"}' })).status, 403);
  assert.equal((await post(`/councils/cnc_${"0".repeat(24)}/followup`, { steeringPrompt: "Refine" })).status, 404);
  blocked = true;
  assert.equal((await post(`/councils/${id}/followup`, { steeringPrompt: "Refine", expectedRound: 1, mode: "debate" })).status, 202);
  assert.equal((await post(`/councils/${id}/followup`, { steeringPrompt: "Again" })).status, 409);
  release();
  await councilRunner.waitForIdle();
  const dispatched = await post(`/councils/${id}/dispatch`, { workspaceRoot: root, requireApproval: true });
  assert.equal(dispatched.status, 201);
  const dispatchedBody = await dispatched.json() as { run: { workspaceRoot: string } };
  assert.equal(dispatchedBody.run.workspaceRoot, path.join(worktreeRoot, "worker"));
});

test("OAuth enrollment Console actions are owner-only, same-origin and bounded", async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-console-enrollment-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  lockOAuthEnrollment(stateDir);
  const app = express(), ownerToken = "enrollment-owner-test", origin = "https://console.example.test";
  registerSynrexConsole(app, { stateDir, publicBaseUrl: origin, oauth: { ownerToken } } as ServerConfig);
  const server = await new Promise<Server>(resolve => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const url = `http://127.0.0.1:${(server.address() as {port:number}).port}/console/api/oauth-enrollment`;
  const cookie = "rev_console=" + createConsoleSession(ownerToken);
  const send = (body: unknown, headers: Record<string,string>) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const window = { action: "window", minutes: 10, once: true };
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await send(window, { origin })).status, 401);
  assert.equal((await send(window, { cookie, origin: "https://evil.example.test" })).status, 403);
  assert.equal((await send(window, { cookie, origin: "null" })).status, 403);
  assert.equal((await send({ ...window, minutes: 16 }, { cookie, origin })).status, 400);
  assert.equal(getOAuthEnrollmentStatus(stateDir).acceptingNewConnections, false);
  const opened = await send(window, { cookie, origin });
  assert.equal(opened.status, 200);
  const status = await opened.json() as {locked:boolean; acceptingNewConnections:boolean; allowUntilMs:number};
  assert.equal(status.acceptingNewConnections, true);
  assert.equal(status.locked, true);
  assert.equal(getOAuthEnrollmentStatus(stateDir, status.allowUntilMs).acceptingNewConnections, false);
  recordOAuthEnrollmentGrant(stateDir, "test-hash");
  assert.equal(closeOAuthEnrollmentAfterGrant(stateDir, "test-hash"), true);
  assert.equal(getOAuthEnrollmentStatus(stateDir).acceptingNewConnections, false);
  assert.equal((await send({ ...window, once: false }, { cookie, origin })).status, 200);
  assert.equal((await send({ action: "lock" }, { cookie, origin })).status, 200);
  assert.equal(getOAuthEnrollmentStatus(stateDir).acceptingNewConnections, false);
});

test("owner console session is signed, expiring and isolated from another secret", () => {
  const now = Date.now();
  const token = createConsoleSession("owner-secret-1", now);
  assert.ok(verifyConsoleSession(token, "owner-secret-1", now));
  assert.equal(verifyConsoleSession(token, "owner-secret-2", now), false);
  assert.equal(verifyConsoleSession(token, "owner-secret-1", now + 9 * 60 * 60_000), false);
  assert.equal(verifyConsoleSession(token + "changed", "owner-secret-1", now), false);
  assert.equal(verifyConsoleSession("../../", "owner-secret-1", now), false);
  assert.ok(!token.includes("owner-secret"));
});

test("worktree lifecycle Console endpoints require owner session and same-origin write intent", async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-console-workspaces-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const database = openDatabase(stateDir); database.close();
  const app = express();
  const ownerToken = "workspace-owner-test";
  registerSynrexConsole(app, { stateDir, publicBaseUrl: "https://console.example.test",
    oauth: { ownerToken }, worktreeRoot: path.join(stateDir, "trees"), allowedRoots: [stateDir] } as ServerConfig);
  const server = await new Promise<Server>(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  t.after(() => new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api`;
  const cookie = "rev_console=" + createConsoleSession(ownerToken);
  assert.equal((await fetch(root + "/workspaces")).status, 401);
  const inspected = await fetch(root + "/workspaces", { headers: { cookie } });
  assert.equal(inspected.status, 200);
  assert.deepEqual((await inspected.json() as { workspaces: unknown[] }).workspaces, []);
  assert.equal((await fetch(root + "/workspaces/../bad", { headers: { cookie } })).status, 404);
  const send = (origin: string) => fetch(root + "/workspaces/gc", {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ execute: false }),
  });
  assert.equal((await send("https://untrusted.example.test")).status, 403);
  const preview = await send("https://console.example.test");
  assert.equal(preview.status, 200);
  assert.deepEqual((await preview.json() as { removed: string[] }).removed, []);
  const blocked = await fetch(root + "/workspaces/gc", {
    method: "POST", headers: { cookie, origin: "https://console.example.test", "content-type": "application/json" },
    body: JSON.stringify({ execute: true }),
  });
  assert.equal(blocked.status, 403, "A browser session must not grant directory-deletion authority");
});

test("browser trace query stays owner-authenticated, bounded and read-only", async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-console-trace-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const diagnostics = new DiagnosticTrace(dir);
  diagnostics.record("mcp_received", { requestId: "request-1" });
  diagnostics.record("mcp_finished", { requestId: "request-1", durationMs: 24, status: 200 });
  const app = express();
  const secret = "owner-test-token";
  registerSynrexConsole(app, {
    stateDir: dir, publicBaseUrl: "https://console.example.test",
    oauth: { ownerToken: secret },
  } as ServerConfig);
  const server = await new Promise<Server>(resolve => {
    const instance = app.listen(0, "127.0.0.1", () => resolve(instance));
  });
  t.after(() => new Promise<void>((resolve,reject) =>
    server.close(error=>error?reject(error):resolve())));
  const base = `http://127.0.0.1:${(server.address() as {port:number}).port}/console/api/trace`;
  assert.equal((await fetch(base+"?requestId=request-1")).status, 401);
  const cookie = "rev_console="+createConsoleSession(secret);
  const missing = await fetch(base+"?requestId=../../secret", { headers: {cookie} });
  assert.equal(missing.status, 400);
  const response = await fetch(base+"?requestId=request-1", { headers: {cookie} });
  assert.equal(response.status, 200);
  const payload = await response.json() as {events:Array<{event:string;requestId:string}>; truncated:boolean};
  assert.deepEqual(payload.events.map(x=>x.event), ["mcp_received","mcp_finished"]);
  assert.ok(payload.events.every(x=>x.requestId==="request-1"));
  assert.equal(payload.truncated, false);
});

test("explicit title binding requires authenticated, same-origin request and known ID", async t => {
  const dir=await mkdtemp(path.join(tmpdir(),"synrex-console-title-"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  new DiagnosticTrace(dir).record("mcp_finished",{requestId:"req-0001",status:200});
  const app=express(),ownerToken="owner-test-secret";
  registerSynrexConsole(app,{stateDir:dir,publicBaseUrl:"https://console.example.test",
    oauth:{ownerToken}} as ServerConfig);
  const server=await new Promise<Server>(resolve=>{
    const s=app.listen(0,"127.0.0.1",()=>resolve(s));
  });
  t.after(()=>new Promise<void>((resolve,reject)=>server.close(e=>e?reject(e):resolve())));
  const base=`http://127.0.0.1:${(server.address() as {port:number}).port}/console/api`;
  const cookie="rev_console="+createConsoleSession(ownerToken);
  const body=JSON.stringify({requestId:"req-0001",conversationTitle:"评估全链路日志"});
  const send=(id:string,headers:Record<string,string>,json=body)=>fetch(base+id,{
    method:"POST",headers:{"content-type":"application/json",...headers},body:json,
  });
  assert.equal((await send("/conversation-label",{"origin":"https://console.example.test"})).status,401);
  assert.equal((await send("/conversation-label",{cookie,origin:"https://evil.example.test"})).status,403);
  assert.equal((await send("/conversation-label",{cookie,origin:"https://console.example.test"},
    JSON.stringify({requestId:"not-present",conversationTitle:"Title"}))).status,404);
  assert.equal((await send("/conversation-label",{cookie,origin:"https://console.example.test"})).status,200);
  const trace=await fetch(base+"/trace?requestId=req-0001",{headers:{cookie}});
  const detail=await trace.json() as {conversationTitle:string;titleSource:string};
  assert.equal(detail.conversationTitle,"评估全链路日志");
  assert.equal(detail.titleSource,"owner");
});

test("owner-only HTTP snapshot exposes usage while unauthenticated clients are rejected", async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-console-http-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const db = openDatabase(stateDir); db.close();
  new CodingWorkflowStore(stateDir).close();
  const recorder = new UsageTrafficRecorder(stateDir);
  recorder.record({ event: "mcp_received", ts: new Date().toISOString(), requestId: "r1", inputBytes: 250 });
  assert.ok(recorder.flush()); recorder.close();
  await mkdir(path.join(stateDir,"observability"),{recursive:true});
  const snapshot=readConsoleSnapshot(stateDir,"test-release");
  const snapshotFile=path.join(stateDir,"observability","console-snapshot.json");
  await writeFile(snapshotFile,JSON.stringify(snapshot));
  const app=express();
  const ownerToken="test-owner-secret";
  const config={stateDir,publicBaseUrl:"http://127.0.0.1:12345",oauth:{ownerToken}} as ServerConfig;
  registerSynrexConsole(app,config);
  const server=app.listen(0,"127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  await new Promise<void>(resolve => server.once("listening",()=>resolve()));
  const port=(server.address() as {port:number}).port;
  const endpoint=`http://127.0.0.1:${port}/console/api/snapshot`;
  assert.equal((await fetch(endpoint)).status,401);
  const response=await fetch(endpoint,{headers:{cookie:`rev_console=${createConsoleSession(ownerToken)}`}});
  assert.equal(response.status,200);
  const payload=await response.json() as {usage:{periods:{"24h":{requests:number;inputBytes:number}}};snapshotStale:boolean};
  assert.equal(payload.snapshotStale,false);
  assert.equal(payload.usage.periods["24h"].requests,1);
  assert.equal(payload.usage.periods["24h"].inputBytes,250);
  await writeFile(snapshotFile,JSON.stringify({...snapshot,sourceHealth:{available:false,unavailable:["devspace.sqlite:read_failed"]}}));
  const degraded=await fetch(endpoint,{headers:{cookie:`rev_console=${createConsoleSession(ownerToken)}`}});
  assert.equal(degraded.status,200);
  assert.equal((await degraded.json() as {snapshotStale:boolean}).snapshotStale,true);
  // A broken or missing collector artifact must never synchronously scan
  // SQLite/logs inside the live MCP process.
  await writeFile(snapshotFile,"{");
  assert.equal((await fetch(endpoint,{headers:{cookie:`rev_console=${createConsoleSession(ownerToken)}`}})).status,503);
  await rm(snapshotFile);
  assert.equal((await fetch(endpoint,{headers:{cookie:`rev_console=${createConsoleSession(ownerToken)}`}})).status,503);
});

test("Command Workbench HTTP endpoints enforce owner auth, CSRF, and execute routed ToolInvoker turns", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-console-command-"));
  const invoker = new ToolInvoker();
  const invoked: Array<Record<string, unknown>> = [];
  (invoker.registrationTarget.registerTool as unknown as (
    name: string,
    def: Record<string, unknown>,
    handler: (input: Record<string, unknown>) => unknown,
  ) => void)(
    "open_host",
    { description: "Open host session", inputSchema: { node: z.string().optional() } },
    async (input) => {
      invoked.push(input);
      return { content: [{ type: "text", text: "Host ready" }], structuredContent: { workspaceId: "ws_host_1", node: input.node ?? "local" } };
    },
  );
  let turnCalls = 0;
  const app = express();
  const ownerToken = "workbench-owner-secret";
  const origin = "https://console.example.test";
  const handle = registerSynrexConsole(app, { stateDir, publicBaseUrl: origin, oauth: { ownerToken } } as ServerConfig, {
    commandRuntime: {
      executor: invoker,
      listNodes: () => [{ id: "node_local", alias: "workstation", kind: "local", health: "online", os: "linux" }],
      systemInstructions: "Test instructions",
      fetchImpl: async () => {
        turnCalls += 1;
        if (turnCalls === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: "",
                tool_calls: [{ id: "call_h1", type: "function", function: { name: "open_host", arguments: "{\"node\":\"workstation\"}" } }],
              },
            }],
          }), { status: 200 });
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: "Host session ws_host_1 is online." } }],
        }), { status: 200 });
      },
    },
  });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(async () => {
    handle.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api/command`;
  const cookie = `rev_console=${createConsoleSession(ownerToken)}`;

  assert.equal((await fetch(`${base}/config`)).status, 401);
  const cfg = await (await fetch(`${base}/config`, { headers: { cookie } })).json() as {
    available: boolean; tools: Array<{ name: string }>; nodes: Array<{ alias?: string }>;
  };
  assert.equal(cfg.available, true);
  assert.equal(cfg.tools[0]?.name, "open_host");
  assert.equal(cfg.nodes[0]?.alias, "workstation");

  assert.equal((await fetch(`${base}/sessions`, {
    method: "POST",
    headers: { cookie, origin: "https://evil.example.test", "content-type": "application/json" },
    body: JSON.stringify({ provider: "openai" }),
  })).status, 403);

  const created = await (await fetch(`${base}/sessions`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ provider: "openai", model: "gpt-4.1", baseUrl: "http://127.0.0.1:11434/v1" }),
  })).json() as { session: { id: string } };
  assert.match(created.session.id, /^cmd_[a-f0-9]{16}$/);

  const turnResp = await fetch(`${base}/sessions/${created.session.id}/turns`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Check workstation health" }),
  });
  assert.equal(turnResp.status, 200);
  const turn = await turnResp.json() as { steps: number; newMessages: Array<{ role: string; content: string }> };
  assert.equal(turn.steps, 2);
  assert.equal(invoked[0]?.node, "workstation");
  assert.equal(turn.newMessages.at(-1)?.content, "Host session ws_host_1 is online.");

  // Verify SSE streaming turn endpoint enforces auth/origin and streams ordered SSE frames
  assert.equal((await fetch(`${base}/sessions/${created.session.id}/turns/stream`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Unauth stream" }),
  })).status, 401);
  assert.equal((await fetch(`${base}/sessions/${created.session.id}/turns/stream`, {
    method: "POST",
    headers: { cookie, origin: "https://evil.example.test", "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Bad origin stream" }),
  })).status, 403);

  turnCalls = 0;
  const streamResp = await fetch(`${base}/sessions/${created.session.id}/turns/stream`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Stream workstation check" }),
  });
  assert.equal(streamResp.status, 200);
  assert.match(streamResp.headers.get("content-type") ?? "", /text\/event-stream/);
  const rawSse = await streamResp.text();
  const sseEvents = rawSse
    .split(/\r?\n\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data:"))
    .map((block) => JSON.parse(block.slice(5).trim()) as { type: string });
  assert.deepEqual(
    sseEvents.map((e) => e.type),
    ["user_saved", "step_started", "assistant_message", "tool_started", "tool_finished", "step_started", "assistant_message", "done"],
  );

  assert.equal((await fetch(`${base}/sessions/${created.session.id}`, {
    method: "DELETE",
    headers: { cookie, origin: "https://evil.example.test" },
  })).status, 403);
  assert.equal((await fetch(`${base}/sessions/${created.session.id}`, {
    method: "DELETE",
    headers: { cookie, origin },
  })).status, 200);
});

test("V2.1 Workflow Cockpit endpoints enforce auth/CSRF/allowedRoots and start governed runs", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-console-wf-"));
  const allowedRoot = path.join(stateDir, "repo");
  await mkdir(allowedRoot, { recursive: true });
  const runtime = new WorkflowRuntime({
    policyPort: defaultGuardedCodingPolicy,
    stateDir,
    commandExecutor: {
      run: async () => ({ exitCode: 0, output: "ok" }),
    },
  });
  const app = express();
  const ownerToken = "cockpit-owner-secret";
  const origin = "https://console.example.test";
  const handle = registerSynrexConsole(app, {
    stateDir,
    publicBaseUrl: origin,
    allowedRoots: [allowedRoot],
    oauth: { ownerToken },
    subagents: { enabled: true, instructions: "on-demand", providers: [] },
  } as unknown as ServerConfig, {
    workflowRuntime: runtime,
    nodeAlias: "swy1",
    listWorkers: () => [
      { id: "codex", enabled: true, available: true },
      { id: "antigravity", enabled: true, available: true },
    ],
  });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(async () => {
    await runtime.close();
    handle.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api/workflows`;
  const cookie = `rev_console=${createConsoleSession(ownerToken)}`;

  assert.equal((await fetch(`${base}/config`)).status, 401);
  const cfg = await (await fetch(`${base}/config`, { headers: { cookie } })).json() as {
    available: boolean; nodeAlias: string; allowedRoots: string[]; workers: Array<{ id: string }>;
  };
  assert.equal(cfg.available, true);
  assert.equal(cfg.nodeAlias, "swy1");
  assert.deepEqual(cfg.allowedRoots, [allowedRoot]);
  assert.equal(cfg.workers.length, 2);

  // Reject wrong origin and outside allowedRoots
  assert.equal((await fetch(`${base}/runs`, {
    method: "POST",
    headers: { cookie, origin: "https://evil.example.test", "content-type": "application/json" },
    body: JSON.stringify({ goal: "Check tests", workspaceRoot: allowedRoot, verifyCommand: "echo ok" }),
  })).status, 403);
  assert.equal((await fetch(`${base}/runs`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ goal: "Escape root", workspaceRoot: "/etc", verifyCommand: "echo ok" }),
  })).status, 400);

  // Start a governed run with verify + L2 approval gate
  const startedResp = await fetch(`${base}/runs`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({
      goal: "Verify cockpit pipeline",
      workspaceRoot: allowedRoot,
      policy: "direct",
      verifyCommand: "echo ok",
      requireApproval: true,
    }),
  });
  assert.equal(startedResp.status, 201);
  const started = await startedResp.json() as { run: { runId: string; steps: Array<{ kind: string }> } };
  assert.match(started.run.runId, /^wfr_[a-f0-9]{24}$/);
  assert.deepEqual(started.run.steps.map((s) => s.kind), ["verify", "approval"]);
});

test("V2.2 Design Council endpoints enforce auth/CSRF/allowedRoots and dispatch frozen contract into governed run", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-console-council-"));
  const allowedRoot = path.join(stateDir, "repo");
  await mkdir(allowedRoot, { recursive: true });
  const worktreeRoot = path.join(stateDir, "worktrees");
  await mkdir(worktreeRoot);
  const openWorkspace = isolatedFixture(allowedRoot, worktreeRoot);
  const runtime = new WorkflowRuntime({
    policyPort: defaultGuardedCodingPolicy,
    stateDir,
    worktreeRoot,
    commandExecutor: { run: async () => ({ exitCode: 0, output: "ok" }) },
    agentExecutor: { run: async () => ({ status: "completed", responseText: "Implemented cleanly." }) },
  });
  const councilRunner = new DesignCouncilRunner({
    stateDir,
    agentExecutor: {
      async run(req) {
        assert.equal(req.writeMode, "read_only");
        if (req.prompt.includes("Round 1 (BLIND")) {
          return {
            status: "completed",
            responseText: JSON.stringify({
              rootCause: `Cause from ${req.target}`,
              minimalPlan: `Minimal plan from ${req.target}`,
              allowedPaths: ["src/core.ts"],
              risks: ["Minor edge case"],
              verifyCommand: "echo ok",
            }),
          };
        }
        return {
          status: "completed",
          responseText: JSON.stringify({
            title: "Tight core fix",
            goal: "Update src/core.ts with minimal diff",
            summary: "Both CLIs agreed on src/core.ts.",
            allowedPaths: ["src/core.ts"],
            maxDiffFiles: 2,
            maxDiffLines: 60,
            verifyCommand: "echo ok",
            acceptanceCriteria: ["Tests pass"],
            disagreements: [],
            recommendedWorker: "codex",
            recommendedCritic: "antigravity",
          }),
        };
      },
    },
  });
  const app = express();
  const ownerToken = "council-owner-secret";
  const origin = "https://console.example.test";
  const handle = registerSynrexConsole(app, {
    stateDir,
    publicBaseUrl: origin,
    worktreeRoot,
    allowedRoots: [allowedRoot],
    oauth: { ownerToken },
    subagents: { enabled: true, instructions: "on-demand", providers: [] },
  } as unknown as ServerConfig, {
    workflowRuntime: runtime,
    openWorkspace,
    councilRunner,
    nodeAlias: "swy1",
    listWorkers: () => [
      { id: "codex", enabled: true, available: true },
      { id: "antigravity", enabled: true, available: true },
    ],
  });
  const server = await new Promise<Server>((resolve) => { const s = app.listen(0, "127.0.0.1", () => resolve(s)); });
  t.after(async () => {
    await councilRunner.close();
    await runtime.close();
    handle.close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(stateDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api/workflows`;
  const cookie = `rev_console=${createConsoleSession(ownerToken)}`;

  assert.equal((await fetch(`${base}/councils`)).status, 401);
  assert.equal((await fetch(`${base}/councils`, {
    method: "POST",
    headers: { cookie, origin: "https://evil.example.test", "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Design fix", workspaceRoot: allowedRoot, participants: ["codex", "antigravity"] }),
  })).status, 403);
  assert.equal((await fetch(`${base}/councils`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({ prompt: "Escape root", workspaceRoot: "/etc", participants: ["codex"] }),
  })).status, 400);

  const createdResp = await fetch(`${base}/councils`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({
      prompt: "Fix core timeout cleanly",
      workspaceRoot: allowedRoot,
      participants: ["codex", "antigravity"],
      mode: "full",
    }),
  });
  assert.equal(createdResp.status, 201);
  const created = await createdResp.json() as { council: { councilId: string } };
  assert.match(created.council.councilId, /^cnc_[a-f0-9]{24}$/);

  await councilRunner.waitForIdle();
  const ready = await (await fetch(`${base}/councils/${created.council.councilId}`, { headers: { cookie } })).json() as {
    council: { status: string; contract?: { allowedPaths: string[]; maxDiffLines: number } };
  };
  assert.equal(ready.council.status, "ready");
  assert.deepEqual(ready.council.contract?.allowedPaths, ["src/core.ts"]);
  assert.equal(ready.council.contract?.maxDiffLines, 60);

  // Dispatch frozen contract into a governed run
  const dispatchResp = await fetch(`${base}/councils/${created.council.councilId}/dispatch`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({
      allowedPaths: ["src/core.ts", "src/helper.ts"],
      maxDiffLines: 90,
      requireApproval: true,
    }),
  });
  assert.equal(dispatchResp.status, 201);
  const dispatched = await dispatchResp.json() as {
    run: { runId: string; policy: string; guardrails?: { allowedPaths?: string[]; maxDiffLines?: number } };
    council: { status: string; dispatchedRunId?: string };
  };
  assert.match(dispatched.run.runId, /^wfr_[a-f0-9]{24}$/);
  assert.equal(dispatched.run.policy, "guarded-coding");
  assert.deepEqual(dispatched.run.guardrails?.allowedPaths, ["src/core.ts", "src/helper.ts"]);
  assert.equal(dispatched.run.guardrails?.maxDiffLines, 90);
  assert.equal(dispatched.council.status, "dispatched");
  assert.equal(dispatched.council.dispatchedRunId, dispatched.run.runId);

  // Duplicate dispatch returns the same worker.
  const dupResp = await fetch(`${base}/councils/${created.council.councilId}/dispatch`, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json" },
    body: JSON.stringify({}),
  });
  assert.equal(dupResp.status, 201);
  assert.equal((await dupResp.json() as { run: { runId: string } }).run.runId, dispatched.run.runId);
});
