import assert from "node:assert/strict";
import { test } from "node:test";
import type { Express, Request, Response, RequestHandler } from "express";
import { createConsoleSession, registerSynrexConsole } from "./console-router.js";
import type { ServerConfig } from "./config.js";
import type { WorkflowRuntime } from "./workflow-runtime.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWorkspaceStoreResult, closeWorkspaceStoreResult } from "./workspace-store.js";
import { workflowDeliveryContext } from "./delivery/workflow-delivery-context.js";
import type { WorkflowRunRecord } from "./coding-workflow-types.js";
import { verificationFingerprint } from "./coding-workflows.js";

test("shared delivery context rejects legacy, MCP and stale approvals", t => {
  const dir = mkdtempSync(join(tmpdir(), "wave1-delivery-")), source = join(dir, "source"), managed = join(dir, "trees"), root = join(managed, "worker"), stateDir = join(dir, "state");
  mkdirSync(source); mkdirSync(managed);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q"); git("-c", "user.name=Test", "-c", "user.email=test@example.test", "commit", "--allow-empty", "-qm", "fixture");
  git("worktree", "add", "--detach", root, "HEAD");
  const store = createWorkspaceStoreResult(stateDir).unwrap();
  store.createSession({ id: "ws_delivery", root, sourceRoot: source, mode: "worktree", managed: true });
  closeWorkspaceStoreResult(store).unwrap();
  const run = { runId: "wfr_" + "c".repeat(24), workspaceRoot: root, workspaceId: "ws_delivery", status: "completed",
    steps: [{ id: "gate", kind: "approval", governanceTier: "L2" }],
    stepOutcomes: [{ stepId: "gate", kind: "approval", status: "completed", attempts: 1, startedAt: "" }] } as WorkflowRunRecord;
  const runtime = { getRunStatus: () => ({ run, continuity: { status: "satisfied" } }) } as unknown as WorkflowRuntime;
  const config = { stateDir, worktreeRoot: managed, allowedRoots: [source] } as ServerConfig;
  const context = () => workflowDeliveryContext(config, runtime, run.runId);
  assert.equal(context().approved, false, "Legacy outcome is not human approval");
  run.stepOutcomes[0]!.approval = { actorSource: "mcp_agent", decision: "approve", approvedAt: "", gateId: "gate", candidateBinding: verificationFingerprint(root, ["."]) };
  assert.equal(context().approved, false);
  run.stepOutcomes[0]!.approval!.actorSource = "human_console";
  assert.equal(context().approved, true);
  writeFileSync(join(root, "changed.txt"), "new candidate");
  assert.equal(context().approved, false, "Approval does not authorize subsequent candidate drift");
});

test("Console approval ignores a forged body source and always injects human_console", () => {
  const routes = new Map<string, RequestHandler[]>();
  const app = { use() {}, get() {}, patch() {}, delete() {},
    post(path: string, ...handlers: RequestHandler[]) { routes.set(path, handlers); } } as unknown as Express;
  let received: unknown[] = [];
  const origin = "https://owner.test", ownerToken = "owner";
  const handle = registerSynrexConsole(app, { stateDir: "/tmp/unused-wave1-test", publicBaseUrl: origin, oauth: { ownerToken } } as ServerConfig,
    { workflowRuntime: { approveRun: (...args: unknown[]) => { received = args; return {}; } } as unknown as WorkflowRuntime });
  try {
    const handlers = routes.get("/console/api/workflows/runs/:runId/approve")!;
    const headers: Record<string, string> = { origin, cookie: "rev_console=" + createConsoleSession(ownerToken) };
    const req = { header: (name: string) => headers[name], is: () => "application/json",
      params: { runId: "wfr_" + "a".repeat(24) }, body: { decision: "approve", actorSource: "mcp_agent" } } as unknown as Request;
    const res = { setHeader() {}, status() { return this; }, json() { return this; } } as unknown as Response;
    handlers[0]!(req, res, () => handlers.at(-1)!(req, res, () => {}));
    assert.equal(received[2], "human_console");
  } finally { handle.close(); }
});

test("delivery's registered auth and CSRF handlers reject requests before touching runtime (no socket)", async () => {
  const routes = new Map<string, RequestHandler[]>();
  const app = { use() {}, patch() {}, delete() {}, get(path: string, ...handlers: RequestHandler[]) { routes.set(`GET ${path}`, handlers); },
    post(path: string, ...handlers: RequestHandler[]) { routes.set(`POST ${path}`, handlers); } } as unknown as Express;
  const ownerToken = "test-owner", origin = "https://owner.test";
  const handle = registerSynrexConsole(app, { stateDir: "/tmp/unused-delivery-test", publicBaseUrl: origin, oauth: { ownerToken } } as ServerConfig);
  try {
    for (const action of ["preview", "export-patch", "merge", "cleanup"]) {
      const method = action === "preview" ? "GET" : "POST";
      const handlers = routes.get(`${method} /console/api/workflows/runs/:runId/delivery/${action}`)!;
      assert.ok(handlers);
      for (const authorized of [false, true]) {
        let status = 200, passed = false;
        const headers: Record<string, string> = { origin: "https://evil.test" };
        if (authorized) headers.cookie = `rev_console=${createConsoleSession(ownerToken)}`;
        const req = { header: (name: string) => headers[name], is: () => "application/json", params: { runId: "wfr_test" } } as unknown as Request;
        const res = { setHeader() {}, status(code: number) { status = code; return this; }, json() { return this; } } as unknown as Response;
        handlers[0]!(req, res, () => { passed = true; });
        if (passed) await handlers.at(-1)!(req, res, () => {});
        assert.equal(status, authorized ? 403 : 401);
      }
    }
  } finally { handle.close(); }
});
