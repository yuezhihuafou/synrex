import assert from "node:assert/strict";
import { defaultGuardedCodingPolicy } from "./guarded-coding.js";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import express from "express";
import type { ServerConfig } from "./config.js";
import { createConsoleSession, registerSynrexConsole } from "./console-router.js";
import { ToolInvoker } from "./tool-invoker.js";
import { WorkflowRuntime } from "./workflow-runtime.js";

test("Command Workbench detached stream survives browser disconnect and persists completion", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-detached-wb-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));

  const app = express();
  const ownerToken = "detached-owner-secret";
  const origin = "https://console.example.test";
  let releaseModel!: () => void;
  const modelStarted = new Promise<void>((resolve) => {
    const waitGate = new Promise<void>((res) => { releaseModel = res; });
    const invoker = new ToolInvoker();
    const handle = registerSynrexConsole(app, {
      stateDir,
      publicBaseUrl: origin,
      oauth: { ownerToken },
    } as ServerConfig, {
      commandRuntime: {
        executor: invoker,
        fetchImpl: (async (_url, init) => {
          resolve();
          await waitGate;
          if (init?.signal?.aborted) throw new Error("unexpected abort");
          return new Response(JSON.stringify({
            choices: [{ message: { content: "Completed after browser disconnected." } }],
          }), { status: 200, headers: { "content-type": "application/json" } });
        }) as typeof fetch,
      },
    });
    t.after(() => handle.close());
  });

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api`;
  const cookie = "rev_console=" + createConsoleSession(ownerToken);

  const created = await fetch(`${base}/command/sessions`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify({ provider: "openai", model: "gpt-4.1", baseUrl: "http://127.0.0.1:11434/v1" }),
  });
  assert.equal(created.status, 201);
  const { session } = await created.json() as { session: { id: string } };

  // Start streaming turn, then abruptly disconnect the HTTP client once LLM call starts
  const clientAbort = new AbortController();
  const streamPromise = fetch(`${base}/command/sessions/${session.id}/turns/stream`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify({ prompt: "Run detached task" }),
    signal: clientAbort.signal,
  }).catch(() => undefined);

  await modelStarted;
  clientAbort.abort();
  await streamPromise;

  // Release the model after disconnect — turn MUST still finish and persist!
  releaseModel();

  let assistantReply = "";
  for (let i = 0; i < 40; i += 1) {
    const res = await fetch(`${base}/command/sessions/${session.id}`, { headers: { cookie } });
    const data = await res.json() as { messages: Array<{ role: string; content: string }>; activeRun?: { status: string } };
    const found = data.messages.find((m) => m.role === "assistant");
    if (found && data.activeRun?.status === "completed") {
      assistantReply = found.content;
      break;
    }
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(assistantReply, "Completed after browser disconnected.");
});

test("Console exposes owner-authenticated workflow runs, approval, and persistent leases", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "synrex-console-wfr-"));
  const repoDir = await mkdtemp(path.join(tmpdir(), "synrex-console-repo-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  t.after(() => rm(repoDir, { recursive: true, force: true }));

  const workflowRuntime = new WorkflowRuntime({ policyPort: defaultGuardedCodingPolicy, stateDir });
  t.after(() => workflowRuntime.close());

  const app = express();
  const ownerToken = "wfr-owner-secret";
  const origin = "https://console.example.test";
  const handle = registerSynrexConsole(app, {
    stateDir,
    publicBaseUrl: origin,
    oauth: { ownerToken },
  } as ServerConfig, { workflowRuntime });
  t.after(() => handle.close());

  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/console/api`;
  const cookie = "rev_console=" + createConsoleSession(ownerToken);

  const run = workflowRuntime.startRun({
    workspaceRoot: repoDir,
    goal: "Pause for Console approval",
    acceptanceCriteria: ["Approved and echoed"],
    policy: "direct",
    steps: [
      { id: "gate", kind: "approval", governanceTier: "L2", approvalReason: "Approve via Console" },
      { id: "done", kind: "command", command: "echo ok" },
    ],
  });
  await workflowRuntime.waitForSettled(run.runId, 5_000);

  assert.equal((await fetch(`${base}/workflows/runs`)).status, 401);
  const listed = await fetch(`${base}/workflows/runs`, { headers: { cookie } });
  assert.equal(listed.status, 200);
  const listJson = await listed.json() as { runs: Array<{ runId: string; status: string }> };
  assert.equal(listJson.runs[0]?.runId, run.runId);
  assert.equal(listJson.runs[0]?.status, "input_required");

  const approved = await fetch(`${base}/workflows/runs/${run.runId}/approve`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify({ decision: "approve", note: "Approved in Console" }),
  });
  assert.equal(approved.status, 200);

  const settled = await workflowRuntime.waitForSettled(run.runId, 5_000);
  assert.equal(settled.status, "completed");

  const leases = await fetch(`${base}/workflows/leases`, { headers: { cookie } });
  assert.equal(leases.status, 200);
});
