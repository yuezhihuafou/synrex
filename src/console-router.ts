import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync, existsSync, openSync, closeSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import express, { type Express, type Request, type Response } from "express";
import type { ServerConfig } from "./config.js";
import { inspectWorktreeLifecycle, listWorktreeLifecycle, pruneCompletedWorktrees } from "./workspace-lifecycle.js";
import { expectedPinnedConsoleRelease, consoleSnapshotReleaseMismatch } from "./console-release-consistency.js";
import { DiagnosticTrace } from "./diagnostic-trace.js";
import { readOtelFileTail } from "./otel-file-reader.js";
import { readArchivedTrace, readGatewayArchivedTrace, searchArchive, searchGatewayArchive, historyStats } from "./observability-history.js";
import { assignConversationLabel, readConversationLabels } from "./conversation-labels.js";
import { getOAuthEnrollmentStatus, lockOAuthEnrollment, openOAuthEnrollmentWindow } from "./oauth-enrollment.js";
import {
  CommandWorkbenchStore,
  defaultModelForProvider,
  isCommandProvider,
} from "./command-workbench-store.js";
import {
  envProviderAvailability,
  redactKey,
  runCommandTurn,
  validateProviderBaseUrl,
  type CommandToolExecutor,
} from "./command-workbench-llm.js";
import { withCodingWorkflowStore, type ExecutionContract, type WorkflowRunPolicy, type WorkflowStepSpec } from "./coding-workflows.js";
import type { WorkflowRuntime } from "./workflow-runtime.js";
import type { DesignCouncilRunner } from "./design-council.js";
import { AccessDeniedError, assertCanonicalAllowedPath, browseAllowedWorkspaces } from "./roots.js";
import { previewDelivery, exportDeliveryPatch, mergeDelivery, cleanupDeliveryWorktree, type DeliveryContext } from "./delivery/worktree-delivery.js";
import { hasActiveDurableTaskMarker } from "./workspace-lifecycle.js";
import { verificationFingerprint } from "./coding-workflows.js";
import { createLocalAgentClient } from "./local-agent-client.js";
import { createWorkspaceStoreResult, closeWorkspaceStoreResult } from "./workspace-store.js";
import { execFileSync } from "node:child_process";

export interface CommandWorkbenchRuntime {
  executor: CommandToolExecutor;
  listNodes?: () => Array<{ id: string; alias?: string; kind: string; health: string; os?: string }>;
  systemInstructions?: string;
  fetchImpl?: typeof fetch;
}

export interface WorkflowWorkerInfo {
  id: string;
  enabled: boolean;
  available: boolean;
  model?: string;
  reason?: string;
}

export interface SynrexConsoleOptions {
  commandRuntime?: CommandWorkbenchRuntime;
  workflowRuntime?: WorkflowRuntime;
  councilRunner?: DesignCouncilRunner;
  openWorkspace?: (input: { path: string; mode: "worktree" | "checkout" }) => Promise<{ id: string; root: string }>;
  listWorkers?: () => WorkflowWorkerInfo[];
  nodeAlias?: string;
}

export interface SynrexConsoleHandle {
  close(): void;
}

const COOKIE_NAME = "rev_console";
const SESSION_SECONDS = 8 * 60 * 60;
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_WINDOW_MS = 60_000;

function equal(a: string, b: string): boolean {
  const first = Buffer.from(a);
  const second = Buffer.from(b);
  return first.length === second.length && timingSafeEqual(first, second);
}

export function createConsoleSession(ownerToken: string, now = Date.now()): string {
  const expires = Math.floor(now / 1000) + SESSION_SECONDS;
  const payload = `${expires}.${randomBytes(12).toString("hex")}`;
  return `${payload}.${createHmac("sha256", ownerToken).update("rev-console-v1:" + payload).digest("base64url")}`;
}

export function verifyConsoleSession(value: string | undefined, ownerToken: string, now = Date.now()): boolean {
  if (!value || value.length > 250 || !/^\d{10,12}\.[a-f0-9]{24}\.[a-zA-Z0-9_-]{43}$/.test(value)) return false;
  const [expires, nonce, signature] = value.split(".");
  const end = Number(expires);
  if (!Number.isSafeInteger(end) || end * 1000 <= now || end * 1000 > now + SESSION_SECONDS * 1000) return false;
  const expected = createHmac("sha256", ownerToken)
    .update(`rev-console-v1:${expires}.${nonce}`).digest("base64url");
  return equal(signature!, expected);
}

function readCookie(request: Request): string | undefined {
  const header = request.header("cookie") ?? "";
  if (header.length > 2000) return undefined;
  const cookie = header.split(";").map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`));
  return cookie?.slice(COOKIE_NAME.length + 1);
}

function consoleManifest(): { file: string; css?: string[] } {
  const manifestPath = fileURLToPath(new URL("../dist/ui/.vite/manifest.json", import.meta.url));
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, { file: string; css?: string[] }>;
  const entry = manifest["console-app.html"];
  if (!entry?.file) throw new Error("Synrex Console assets missing. Build the full release first.");
  return entry;
}

function serveConsoleHtml(config: ServerConfig): string {
  const entry = consoleManifest();
  const origin = config.publicBaseUrl.replace(/\/+$/, "");
  const base = `${origin}/mcp-app-assets`;
  const resources = [entry.file, ...(entry.css ?? [])];
  if (resources.some((file) => !/^[a-zA-Z0-9/_-]+\.[a-zA-Z0-9._-]+$/.test(file))) {
    throw new Error("Invalid console asset path");
  }
  const css = (entry.css ?? []).map((file) => `<link rel="stylesheet" href="${base}/${file}">`).join("\n");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Synrex Console</title>${css}
<script type="module" crossorigin src="${base}/${entry.file}"></script>
</head><body><div id="app"></div></body></html>`;
}

/**
 * Separate browser session from MCP OAuth. Explicitly scoped owner actions and
 * optional BYO-API Command Workbench routed through Synrex's authorized ToolInvoker.
 */
export function registerSynrexConsole(
  app: Express,
  config: ServerConfig,
  options: SynrexConsoleOptions = {},
): SynrexConsoleHandle {
  const attempts = new Map<string, { count: number; until: number }>();
  const activeCommandRuns = new Map<string, {
    controller: AbortController;
    status: "running" | "completed" | "failed" | "cancelled";
    startedAt: string;
    finishedAt?: string;
    error?: string;
    subscribers: Set<(event: unknown) => void>;
    promise: Promise<void>;
  }>();
  let workbenchStore: CommandWorkbenchStore | undefined;
  const getWorkbenchStore = (): CommandWorkbenchStore => {
    workbenchStore ??= new CommandWorkbenchStore(config.stateDir);
    return workbenchStore;
  };
  const expectedOrigin = new URL(config.publicBaseUrl).origin;
  const https = expectedOrigin.startsWith("https:");
  const sessionCookieOptions = {
    httpOnly: true, sameSite: "strict" as const, secure: https,
    path: "/console", maxAge: SESSION_SECONDS * 1000,
  };
  const auth = (req: Request, res: Response, next: () => void): void => {
    if (!verifyConsoleSession(readCookie(req), config.oauth.ownerToken)) {
      res.setHeader("Cache-Control", "no-store");
      res.status(401).json({ error: "Login required" });
      return;
    }
    next();
  };
  const sameOrigin = (req: Request): boolean =>
    req.header("origin") === expectedOrigin && req.is("application/json") === "application/json";
  const noStore = (_req: Request, res: Response, next: () => void) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  };
  app.use("/console", noStore);
  app.get(["/console", "/console/"], (_req, res) => {
    res.setHeader("Content-Security-Policy", [
      "default-src 'none'", "script-src 'self'", "style-src 'self'",
      "connect-src 'self'", "img-src 'self' data:", "font-src 'self'",
      "base-uri 'none'", "frame-ancestors 'none'", "form-action 'self'",
    ].join("; "));
    res.type("html").send(serveConsoleHtml(config));
  });
  app.get("/console/browser-extension.zip", auth, (_req, res) => {
    const archive = fileURLToPath(new URL("../browser-extension/synrex-browser-trace.zip", import.meta.url));
    if (!existsSync(archive)) { res.status(404).json({ error: "Extension archive not included in this release" }); return; }
    res.download(archive, "synrex-browser-trace.zip");
  });
  app.post("/console/api/login", express.json({ limit: "2kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const remote = req.ip ?? "unknown";
    const now = Date.now();
    const entry = attempts.get(remote);
    if (entry && now < entry.until && entry.count >= MAX_LOGIN_ATTEMPTS) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil((entry.until - now) / 1000))));
      res.status(429).json({ error: "Too many login attempts" });
      return;
    }
    const ownerToken = typeof req.body?.password === "string" ? req.body.password : "";
    if (!equal(ownerToken, config.oauth.ownerToken)) {
      const prior = entry && now < entry.until ? entry.count : 0;
      if (attempts.size > 2000) attempts.clear();
      attempts.set(remote, { count: prior + 1, until: now + LOGIN_WINDOW_MS });
      res.status(401).json({ error: "Invalid owner password" });
      return;
    }
    attempts.delete(remote);
    res.cookie(COOKIE_NAME, createConsoleSession(config.oauth.ownerToken), sessionCookieOptions);
    res.status(200).json({ authenticated: true });
  });
  app.get("/console/api/session", auth, (_req, res) => {
    res.json({ authenticated: true });
  });
  app.get("/console/api/oauth-enrollment", auth, (_req, res) => {
    res.json(getOAuthEnrollmentStatus(config.stateDir));
  });
  app.post("/console/api/oauth-enrollment", auth, express.json({ limit: "1kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const { action, minutes, once } = req.body ?? {};
    if (action !== "lock" && (action !== "window" || !Number.isInteger(minutes) || minutes < 1 || minutes > 15 || typeof once !== "boolean")) {
      res.status(400).json({ error: "Invalid enrollment action" }); return;
    }
    try {
      if (action === "lock") lockOAuthEnrollment(config.stateDir);
      else {
        if (!getOAuthEnrollmentStatus(config.stateDir).locked) {
          res.status(409).json({ error: "Password-only enrollment is already enabled" }); return;
        }
        openOAuthEnrollmentWindow(config.stateDir, minutes, Date.now(), { closeAfterGrant: once });
      }
      res.json(getOAuthEnrollmentStatus(config.stateDir));
    } catch { res.status(503).json({ error: "Enrollment policy unavailable" }); }
  });
  app.get("/console/api/clock", auth, (_req, res) => {
    res.json({ serverTimeMs: Date.now() });
  });
  app.get("/console/api/workspaces", auth, (_req, res) => {
    try { res.json({ workspaces: listWorktreeLifecycle(config.stateDir) }); }
    catch { res.status(503).json({ error: "Workspace lifecycle data unavailable" }); }
  });
  app.get("/console/api/workspaces/:id", auth, async (req, res) => {
    const id = String(req.params.id ?? "");
    if (!/^ws_[a-zA-Z0-9_-]{5,100}$/.test(id)) { res.status(400).json({ error: "Invalid workspace ID" }); return; }
    try {
      const detail = await inspectWorktreeLifecycle(config.stateDir, id);
      if (!detail) { res.status(404).json({ error: "Unknown managed worktree" }); return; }
      res.json(detail);
    } catch { res.status(503).json({ error: "Workspace details unavailable" }); }
  });
  app.post("/console/api/workspaces/gc", auth, express.json({ limit: "2kb" }), async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    if (req.body?.execute !== true && req.body?.execute !== false) {
      res.status(400).json({ error: "Provide execute boolean" }); return;
    }
    // A browser login and Origin header are not authority for mass file deletion.
    // Keep this interface preview-only; an operator must run the explicit
    // conservative CLI command in the intended execution peer.
    if (req.body.execute) {
      res.status(403).json({ error: "Browser worktree deletion disabled; use explicit owner CLI --execute" });
      return;
    }
    try {
      const result = await pruneCompletedWorktrees(config, new Date(), true);
      if (result.isErr()) { res.status(503).json({ error: result.error.message }); return; }
      const data = result.value;
      res.json({ executed: req.body.execute,
        removed: data.removed.map(item => item.workspaceId),
        eligible: data.wouldRemove, skipped: data.skipped,
        failed: data.failed.map(item => ({ workspaceId: item.workspaceId, error: item.error.message })) });
    } catch { res.status(503).json({ error: "Conservative GC unavailable" }); }
  });
  app.get("/console/api/run-log/:runId", auth, (req, res) => {
    const runId=typeof req.params.runId==="string"?req.params.runId:"";
    if (!/^run_\d{14}_[a-zA-Z0-9]{4,32}$/.test(runId)) {
      res.status(400).json({error:"Invalid run ID"});return;
    }
    const day=runId.slice(4,8)+"-"+runId.slice(8,10)+"-"+runId.slice(10,12);
    const root=process.env.DEVSPACE_COMPACT_RUN_ROOT??path.join(homedir(),".local","share","devspace","runs");
    const file=path.join(root,day,runId,"output.log");
    try {
      const size=statSync(file).size;
      const raw=Number(req.query.offset??0);
      if (!Number.isSafeInteger(raw) || raw<0 || raw>size) {res.status(400).json({error:"Invalid offset"});return;}
      const limit=16*1024;
      const length=Math.min(limit,size-raw);
      const buf=Buffer.alloc(length);
      const fd=openSync(file,"r");
      try {readSync(fd,buf,0,length,raw);}finally{closeSync(fd);}
      res.json({runId,offset:raw,nextOffset:raw+length,size,text:buf.toString("utf8")});
    }catch{res.status(404).json({error:"Run log unavailable"});}
  });
  app.get("/console/api/browser-extension", auth, (_req, res) => {
    const archive = fileURLToPath(new URL("../deploy/observability/browser-extension.zip",import.meta.url));
    if(!existsSync(archive)){res.status(404).json({error:"Extension package unavailable"});return;}
    res.download(archive,"synrex-browser-observer.zip");
  });
  app.post("/console/api/logout", (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    res.clearCookie(COOKIE_NAME, sessionCookieOptions);
    res.json({ authenticated: false });
  });
  const currentPinnedRelease = expectedPinnedConsoleRelease(import.meta.url);
  app.get("/console/api/snapshot", auth, (_req, res) => {
    try {
      const file=path.join(config.stateDir,"observability","console-snapshot.json");
      if(existsSync(file)){
        const snap=JSON.parse(readFileSync(file,"utf8")) as {generatedAt?:string;service?:{release?:string};sourceHealth?:{available:boolean}};
        const age=Date.now()-Date.parse(snap.generatedAt??"");
        if(Number.isFinite(age)){
          const releaseMismatch=consoleSnapshotReleaseMismatch(snap.service?.release,currentPinnedRelease);
          res.setHeader("X-Synrex-Snapshot-Age-Ms",String(Math.max(0,Math.round(age))));
          res.json({...snap,snapshotAgeMs:age,
            snapshotStale:age>45000||snap.sourceHealth?.available===false||releaseMismatch,
            ...(releaseMismatch?{snapshotMode:"release_mismatch",currentPinnedRelease}:{})});
          return;
        }
      }
      // Never build a snapshot synchronously on the owner MCP HTTP thread.
      // The independent collector owns all expensive DB/log/systemctl reads.
      // An absent snapshot is an explicit degraded state, not fresh data.
      res.setHeader("Cache-Control", "no-store");
      res.status(503).json({ error: "Console snapshot collector unavailable", snapshotStale: true });
    } catch {
      res.status(503).json({ error: "Status data temporarily unavailable" });
    }
  });
  app.get("/console/api/usage", auth, (_req,res)=>{
    try{
      const file=path.join(config.stateDir,"observability","usage-rollup.json");
      if(!existsSync(file)){res.status(202).json({status:"awaiting_offline_rollup"});return;}
      res.type("json").send(readFileSync(file,"utf8"));
    }catch{res.status(503).json({error:"Offline usage report unavailable"});}
  });
  app.get("/console/api/history", auth, async (req, res) => {
    try {
      const start=typeof req.query.start==="string"?req.query.start:undefined;
      const end=typeof req.query.end==="string"?req.query.end:undefined;
      const event=typeof req.query.event==="string"?req.query.event:undefined;
      const local=searchArchive(config.stateDir,{start,end,event});
      const remote=await searchGatewayArchive({start,end,event});
      const events=[...local,...remote.events].sort((a,b)=>b.ts.localeCompare(a.ts)).slice(0,500);
      const ownerLabels = new Map(readConversationLabels(config.stateDir,
        events.map(e=>e.requestId).filter((s):s is string=>Boolean(s)))
        .map(label=>[label.requestId,label]));
      res.json({events:events.map(e=>({...e,
        ...(e.requestId && ownerLabels.has(e.requestId)
          ? {conversationTitle:ownerLabels.get(e.requestId)!.conversationTitle}:{}),
      })),stats:historyStats(config.stateDir),retentionDays:7,
        gatewayHistory:remote.available?"available":"unavailable"});
    } catch {res.status(503).json({error:"Archive temporarily unavailable"});}
  });
  app.get("/console/api/trace", auth, async (req, res) => {
    const requestId = req.query.requestId;
    if (typeof requestId !== "string" || !/^[a-zA-Z0-9_-]{1,110}$/.test(requestId)) {
      res.status(400).json({ error: "Invalid request ID" });
      return;
    }
    try {
      const recent = new DiagnosticTrace(config.stateDir).read({ minutes: 24 * 60, limit: 20_000, requestId });
      const localHistory=readArchivedTrace(config.stateDir,requestId);
      const peerKey=localHistory.events.find(e=>e.otelTraceId)?.otelTraceId ?? requestId;
      const peerHistory=await readGatewayArchivedTrace(peerKey);
      const relatedNodeRequestIds=new Set(localHistory.events.map(e=>e.nodeRequestId).filter(Boolean));
      const linkedPeerEvents=peerHistory.events.filter(e=>e.nodeRequestId && relatedNodeRequestIds.has(e.nodeRequestId));
      const linkedPeerRequestIds=new Set(linkedPeerEvents.map(e=>e.requestId).filter(Boolean));
      const archived = [
        ...[...localHistory.events,...readOtelFileTail(config.stateDir).logs].filter(e=>
          e.requestId === requestId || e.traceId === requestId || e.nodeRequestId === requestId),
        ...linkedPeerEvents,
      ];
      const found = new Map([...archived, ...recent].map(e => [
        [e.ts,e.event,e.requestId,e.callId,e.stage,e.nodeRequestId].join("|"), e,
      ]));
      const all = [...found.values()].sort((a, b) => a.ts.localeCompare(b.ts));
      const allSpans=[...localHistory.spans,...peerHistory.spans.filter(s=>
        s.requestId && linkedPeerRequestIds.has(s.requestId))];
      const uniqueSpans=[...new Map(allSpans.map(s=>[s.traceId+":"+s.spanId,s])).values()];
      const ownerLabel=readConversationLabels(config.stateDir,[requestId])[0];
      const hostLabel=all.find(e=>e.event==="conversation_labeled" && e.conversationTitle)?.conversationTitle;
      res.json({ requestId, conversationTitle:ownerLabel?.conversationTitle??hostLabel??null,
        titleSource:ownerLabel?"owner":hostLabel?"host":"unknown",
        events: all.slice(-1000), spans:uniqueSpans.slice(-1000),
        truncated: all.length > 1000 || uniqueSpans.length>1000,
        archiveCoverage: historyStats(config.stateDir).events ? "indexed_7d" : "bounded_tail",
        remoteState:peerHistory.remoteState,
        remoteTraceGroupExcluded:peerHistory.spans.length-allSpans.length+localHistory.spans.length,
        hostInternalStages: "not_observed" });
    } catch {
      res.status(503).json({ error: "Trace temporarily unavailable" });
    }
  });
  app.post("/console/api/conversation-label", auth, express.json({limit:"2kb"}), (req,res)=>{
    if (!sameOrigin(req)) {res.status(403).json({error:"Origin rejected"});return;}
    try {
      const id=req.body?.requestId;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_-]{1,110}$/.test(id)) {
        res.status(400).json({error:"Invalid request ID"});return;
      }
      const inRecent=new DiagnosticTrace(config.stateDir).read({minutes:1440,limit:20000,requestId:id}).length>0;
      const archived=readArchivedTrace(config.stateDir,id).events.length>0;
      if (!inRecent && !archived) {
        res.status(404).json({error:"Cannot label an unobserved request"});return;
      }
      const label=assignConversationLabel(config.stateDir,id,req.body?.conversationTitle);
      new DiagnosticTrace(config.stateDir).record("conversation_labeled", {
        requestId:id,conversationTitle:label.conversationTitle,
      });
      res.status(200).json({label});
    } catch {
      res.status(400).json({error:"Invalid label"});
    }
  });

  // Built-in BYO-API Multi-Session Command Workbench (owner-authenticated + CSRF-checked).
  const sessionIdPattern = /^cmd_[a-f0-9]{16}$/;
  app.get("/console/api/command/config", auth, (_req, res) => {
    const runtime = options.commandRuntime;
    const tools = runtime ? runtime.executor.toolDefinitions().map((tool) => ({
      name: tool.name,
      description: tool.description.slice(0, 220),
    })) : [];
    const nodes = runtime?.listNodes?.() ?? [];
    res.json({
      available: Boolean(runtime),
      envKeys: envProviderAvailability(),
      defaultModels: {
        openai: defaultModelForProvider("openai"),
        anthropic: defaultModelForProvider("anthropic"),
        gemini: defaultModelForProvider("gemini"),
      },
      tools,
      nodes,
    });
  });

  app.get("/console/api/command/sessions", auth, (_req, res) => {
    try {
      res.json({ sessions: getWorkbenchStore().listSessions() });
    } catch {
      res.status(503).json({ error: "Command workbench store unavailable" });
    }
  });

  app.post("/console/api/command/sessions", auth, express.json({ limit: "8kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    try {
      const body = req.body ?? {};
      const provider = body.provider !== undefined ? body.provider : "openai";
      if (!isCommandProvider(provider)) {
        res.status(400).json({ error: "Unsupported provider. Use openai, anthropic, or gemini." });
        return;
      }
      if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
        validateProviderBaseUrl(provider, body.baseUrl);
      }
      const session = getWorkbenchStore().createSession({
        title: typeof body.title === "string" ? body.title : undefined,
        provider,
        model: typeof body.model === "string" ? body.model : undefined,
        baseUrl: typeof body.baseUrl === "string" ? body.baseUrl : undefined,
        nodeHint: typeof body.nodeHint === "string" ? body.nodeHint : undefined,
        workspaceHint: typeof body.workspaceHint === "string" ? body.workspaceHint : undefined,
      });
      res.status(201).json({ session });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid session parameters" });
    }
  });

  app.get("/console/api/command/sessions/:id", auth, (req, res) => {
    const id = String(req.params.id ?? "");
    if (!sessionIdPattern.test(id)) { res.status(400).json({ error: "Invalid session ID" }); return; }
    try {
      const store = getWorkbenchStore();
      const session = store.getSession(id);
      if (!session) { res.status(404).json({ error: "Session not found" }); return; }
      const runState = activeCommandRuns.get(id);
      res.json({
        session,
        messages: store.listMessages(id),
        ...(runState ? {
          activeRun: {
            status: runState.status,
            startedAt: runState.startedAt,
            ...(runState.finishedAt ? { finishedAt: runState.finishedAt } : {}),
            ...(runState.error ? { error: runState.error } : {}),
          },
        } : {}),
      });
    } catch {
      res.status(503).json({ error: "Command workbench store unavailable" });
    }
  });

  app.patch("/console/api/command/sessions/:id", auth, express.json({ limit: "8kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id ?? "");
    if (!sessionIdPattern.test(id)) { res.status(400).json({ error: "Invalid session ID" }); return; }
    try {
      const store = getWorkbenchStore();
      const existing = store.getSession(id);
      if (!existing) { res.status(404).json({ error: "Session not found" }); return; }
      const body = req.body ?? {};
      const nextProvider = body.provider !== undefined ? body.provider : existing.provider;
      if (!isCommandProvider(nextProvider)) {
        res.status(400).json({ error: "Unsupported provider" });
        return;
      }
      if (typeof body.baseUrl === "string" && body.baseUrl.trim()) {
        validateProviderBaseUrl(nextProvider, body.baseUrl);
      }
      const session = store.updateSession(id, {
        title: typeof body.title === "string" ? body.title : undefined,
        provider: nextProvider,
        model: typeof body.model === "string" ? body.model : undefined,
        baseUrl: body.baseUrl === null ? null : typeof body.baseUrl === "string" ? body.baseUrl : undefined,
        nodeHint: body.nodeHint === null ? null : typeof body.nodeHint === "string" ? body.nodeHint : undefined,
        workspaceHint: body.workspaceHint === null ? null : typeof body.workspaceHint === "string" ? body.workspaceHint : undefined,
      });
      res.json({ session });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Invalid update" });
    }
  });

  app.delete("/console/api/command/sessions/:id", auth, (req, res) => {
    if (req.header("origin") !== expectedOrigin) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id ?? "");
    if (!sessionIdPattern.test(id)) { res.status(400).json({ error: "Invalid session ID" }); return; }
    try {
      const deleted = getWorkbenchStore().deleteSession(id);
      if (!deleted) { res.status(404).json({ error: "Session not found" }); return; }
      res.json({ deleted: true });
    } catch {
      res.status(503).json({ error: "Command workbench store unavailable" });
    }
  });

  app.post("/console/api/command/sessions/:id/turns", auth, express.json({ limit: "64kb" }), async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id ?? "");
    if (!sessionIdPattern.test(id)) { res.status(400).json({ error: "Invalid session ID" }); return; }
    const runtime = options.commandRuntime;
    if (!runtime) {
      res.status(503).json({ error: "Command Workbench runtime is unavailable on this server instance." });
      return;
    }
    if (activeCommandRuns.get(id)?.status === "running") {
      res.status(409).json({ error: "A turn is already running for this session. Wait or cancel it first." });
      return;
    }
    const store = getWorkbenchStore();
    const session = store.getSession(id);
    if (!session) { res.status(404).json({ error: "Session not found" }); return; }
    const body = req.body ?? {};
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey : undefined;
    const maxSteps = typeof body.maxSteps === "number" ? body.maxSteps : undefined;
    const maxWallMs = typeof body.maxWallMs === "number" ? body.maxWallMs : undefined;
    const abortOnDisconnect = body.abortOnDisconnect === true;
    const controller = new AbortController();
    if (abortOnDisconnect) {
      res.on("close", () => {
        if (!res.writableEnded) controller.abort();
      });
    }
    const entry = {
      controller,
      status: "running" as "running" | "completed" | "failed" | "cancelled",
      startedAt: new Date().toISOString(),
      finishedAt: undefined as string | undefined,
      error: undefined as string | undefined,
      subscribers: new Set<(event: unknown) => void>(),
      promise: Promise.resolve(),
    };
    activeCommandRuns.set(id, entry);
    let turnResult: unknown;
    let turnError: unknown;
    entry.promise = (async () => {
      try {
        turnResult = await runCommandTurn({
          session,
          prompt,
          apiKey,
          maxSteps,
          maxWallMs,
          systemInstructions: runtime.systemInstructions ?? "",
          executor: runtime.executor,
          store,
          fetchImpl: runtime.fetchImpl,
          signal: controller.signal,
        });
        entry.status = "completed";
      } catch (error) {
        turnError = error;
        entry.status = controller.signal.aborted ? "cancelled" : "failed";
        entry.error = redactKey(error instanceof Error ? error.message : "Command turn failed", apiKey);
      } finally {
        entry.finishedAt = new Date().toISOString();
      }
    })();
    await entry.promise;
    if (res.writableEnded || res.destroyed) return;
    if (turnError) {
      const message = entry.error ?? "Command turn failed";
      const status = /Missing API key|Prompt must not be empty|Invalid provider/i.test(message) ? 400 : 502;
      res.status(status).json({ error: message });
      return;
    }
    res.json(turnResult);
  });

  app.post("/console/api/command/sessions/:id/turns/stream", auth, express.json({ limit: "64kb" }), async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id ?? "");
    if (!sessionIdPattern.test(id)) { res.status(400).json({ error: "Invalid session ID" }); return; }
    const runtime = options.commandRuntime;
    if (!runtime) {
      res.status(503).json({ error: "Command Workbench runtime is unavailable on this server instance." });
      return;
    }
    if (activeCommandRuns.get(id)?.status === "running") {
      res.status(409).json({ error: "A turn is already running for this session. Wait or cancel it first." });
      return;
    }
    const store = getWorkbenchStore();
    const session = store.getSession(id);
    if (!session) { res.status(404).json({ error: "Session not found" }); return; }
    const body = req.body ?? {};
    const prompt = typeof body.prompt === "string" ? body.prompt : "";
    const apiKey = typeof body.apiKey === "string" ? body.apiKey : undefined;
    const maxSteps = typeof body.maxSteps === "number" ? body.maxSteps : undefined;
    const maxWallMs = typeof body.maxWallMs === "number" ? body.maxWallMs : undefined;
    const abortOnDisconnect = body.abortOnDisconnect === true;

    res.status(200);
    res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    res.setHeader("Cache-Control", "no-store, no-transform");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders?.();

    const writeEvent = (event: unknown) => {
      if (res.writableEnded || res.destroyed) return;
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(": keepalive\n\n");
    }, 12_000);
    keepalive.unref();

    const controller = new AbortController();
    const entry = {
      controller,
      status: "running" as "running" | "completed" | "failed" | "cancelled",
      startedAt: new Date().toISOString(),
      finishedAt: undefined as string | undefined,
      error: undefined as string | undefined,
      subscribers: new Set<(event: unknown) => void>([writeEvent]),
      promise: Promise.resolve(),
    };
    activeCommandRuns.set(id, entry);

    // Server-owned detached lifecycle: closing the browser unsubscribes SSE
    // without killing the in-flight turn unless abortOnDisconnect was requested.
    res.on("close", () => {
      entry.subscribers.delete(writeEvent);
      clearInterval(keepalive);
      if (abortOnDisconnect && !res.writableEnded) controller.abort();
    });

    const broadcast = (event: unknown) => {
      for (const subscriber of entry.subscribers) subscriber(event);
    };

    entry.promise = (async () => {
      try {
        await runCommandTurn({
          session,
          prompt,
          apiKey,
          maxSteps,
          maxWallMs,
          systemInstructions: runtime.systemInstructions ?? "",
          executor: runtime.executor,
          store,
          fetchImpl: runtime.fetchImpl,
          signal: controller.signal,
          onEvent: broadcast,
        });
        entry.status = "completed";
      } catch (error) {
        const raw = error instanceof Error ? error.message : "Command turn failed";
        const redacted = redactKey(raw, apiKey);
        entry.status = controller.signal.aborted ? "cancelled" : "failed";
        entry.error = redacted;
        broadcast({ type: "error", error: redacted });
      } finally {
        entry.finishedAt = new Date().toISOString();
        clearInterval(keepalive);
        if (!res.writableEnded && !res.destroyed) res.end();
      }
    })();

    await entry.promise;
  });

  app.post("/console/api/command/sessions/:id/cancel", auth, express.json({ limit: "4kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id ?? "");
    if (!sessionIdPattern.test(id)) { res.status(400).json({ error: "Invalid session ID" }); return; }
    const entry = activeCommandRuns.get(id);
    if (!entry || entry.status !== "running") {
      res.json({ cancelled: false, status: entry?.status ?? "idle" });
      return;
    }
    entry.controller.abort();
    entry.status = "cancelled";
    res.json({ cancelled: true, status: "cancelled" });
  });

  const runIdPattern = /^wfr_[a-f0-9]{24}$/;
  const isInsideAllowedRoots = (candidate: string): boolean => {
    const roots = config.allowedRoots ?? [];
    if (roots.length === 0) return false;
    const resolvedCandidate = path.resolve(candidate);
    return roots.some((root) => {
      const resolvedRoot = path.resolve(root);
      const rel = path.relative(resolvedRoot, resolvedCandidate);
      return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
    });
  };

  app.get("/console/api/workflows/config", auth, (_req, res) => {
    const workers = options.listWorkers?.() ?? [];
    const nodes = options.commandRuntime?.listNodes?.() ?? [];
    res.json({
      available: Boolean(options.workflowRuntime),
      councilAvailable: Boolean(options.councilRunner),
      nodeAlias: options.nodeAlias ?? config.node?.alias ?? null,
      allowedRoots: config.allowedRoots ?? [],
      subagentsEnabled: Boolean(config.subagents?.enabled),
      workers,
      nodes,
    });
  });

  app.get("/console/api/workflows/runs", auth, (req, res) => {
    const includeTerminal = req.query.includeTerminal === "1" || req.query.includeTerminal === "true";
    const runs = options.workflowRuntime
      ? options.workflowRuntime.listRuns({ includeTerminal, limit: 50 })
      : withCodingWorkflowStore(config.stateDir, (store) => store.listRuns({ includeTerminal, limit: 50 }));
    res.json({ runs });
  });

  app.post("/console/api/workflows/runs", auth, express.json({ limit: "32kb" }), async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    if (!options.workflowRuntime) { res.status(503).json({ error: "WorkflowRuntime unavailable" }); return; }
    const body = req.body ?? {};
    const goal = typeof body.goal === "string" ? body.goal.trim().slice(0, 4000) : "";
    if (!goal) { res.status(400).json({ error: "Goal is required." }); return; }
    const title = typeof body.title === "string" && body.title.trim()
      ? body.title.trim().slice(0, 120)
      : goal.replace(/\s+/g, " ").slice(0, 80);
    const requestedRoot = typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()
      ? body.workspaceRoot.trim()
      : (config.allowedRoots?.[0] ?? "");
    if (!requestedRoot || !isInsideAllowedRoots(requestedRoot)) {
      res.status(400).json({ error: "Workspace root must be inside configured allowedRoots." });
      return;
    }
    const policyRaw = typeof body.policy === "string" ? body.policy : "guarded-coding";
    const policy: WorkflowRunPolicy = (["direct", "guarded-coding", "research-iteration", "custom"].includes(policyRaw)
      ? policyRaw
      : "guarded-coding") as WorkflowRunPolicy;
    const workerTarget = typeof body.workerTarget === "string" ? body.workerTarget.trim().slice(0, 64) : "";
    const criticTarget = typeof body.criticTarget === "string" ? body.criticTarget.trim().slice(0, 64) : "";
    const verifyCommand = typeof body.verifyCommand === "string" ? body.verifyCommand.trim().slice(0, 2000) : "";
    const writeMode = body.writeMode === "read_only" ? "read_only" as const : "workspace_write" as const;
    const requireApproval = body.requireApproval === true;
    const wantWorktree = body.isolatedWorktree !== false && writeMode !== "read_only";
    const criteria = Array.isArray(body.acceptanceCriteria)
      ? body.acceptanceCriteria
          .filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item: string) => item.trim().slice(0, 1000))
          .slice(0, 20)
      : [];
    const acceptanceCriteria = criteria.length > 0 ? criteria : [goal];

    const steps: WorkflowStepSpec[] = [];
    if (workerTarget) {
      steps.push({
        id: "work",
        kind: "agent",
        title: `Run ${workerTarget} worker`,
        target: workerTarget,
        prompt: goal,
        writeMode,
      });
    }
    if (verifyCommand) {
      steps.push({
        id: "verify",
        kind: "verify",
        title: "Verify checks",
        command: verifyCommand,
      });
    }
    if (!workerTarget && !verifyCommand) {
      res.status(400).json({ error: "Select a worker target or provide a verification command." });
      return;
    }
    if (policy === "guarded-coding" && workerTarget && criticTarget && criticTarget !== workerTarget) {
      steps.push({
        id: "review",
        kind: "review",
        title: `Heterogeneous review (${criticTarget})`,
        workerTarget,
        criticTarget,
      });
    }
    if (requireApproval) {
      steps.push({
        id: "approval",
        kind: "approval",
        title: "Owner approval gate",
        governanceTier: "L2",
        approvalReason: `Approve completion & changes for: ${title}`,
      });
    }

    let resolvedRoot = path.resolve(requestedRoot);
    let workspaceId: string | undefined;
    let usedWorktree = false;
    if (options.openWorkspace) {
      try {
        const opened = await options.openWorkspace({
          path: resolvedRoot,
          mode: wantWorktree ? "worktree" : "checkout",
        });
        workspaceId = opened.id;
        resolvedRoot = opened.root;
        usedWorktree = wantWorktree && resolvedRoot !== path.resolve(requestedRoot);
      } catch (worktreeErr) {
        if (wantWorktree) {
          if (existsSync(path.join(resolvedRoot, ".git"))) {
            res.status(500).json({ error: `Failed to open isolated Git worktree: ${worktreeErr instanceof Error ? worktreeErr.message : String(worktreeErr)}` });
            return;
          }
          try {
            const fallback = await options.openWorkspace({ path: resolvedRoot, mode: "checkout" });
            workspaceId = fallback.id;
            resolvedRoot = fallback.root;
          } catch {
            // Fall back to verified non-Git allowedRoot directly.
          }
        }
      }
    }

    const rawGuardrails = body.guardrails && typeof body.guardrails === "object"
      ? body.guardrails as Record<string, unknown>
      : {};
    const allowedPaths = Array.isArray(rawGuardrails.allowedPaths)
      ? rawGuardrails.allowedPaths
          .filter((item: unknown): item is string => typeof item === "string" && item.trim().length > 0)
          .map((item: string) => item.trim().slice(0, 256))
          .slice(0, 32)
      : undefined;
    const maxDiffFiles = typeof rawGuardrails.maxDiffFiles === "number" && Number.isFinite(rawGuardrails.maxDiffFiles)
      ? Math.max(1, Math.min(200, Math.trunc(rawGuardrails.maxDiffFiles)))
      : undefined;
    const maxDiffLines = typeof rawGuardrails.maxDiffLines === "number" && Number.isFinite(rawGuardrails.maxDiffLines)
      ? Math.max(10, Math.min(20_000, Math.trunc(rawGuardrails.maxDiffLines)))
      : undefined;
    const allowTestEdits = typeof rawGuardrails.allowTestEdits === "boolean"
      ? rawGuardrails.allowTestEdits
      : undefined;
    const guardrails = {
      ...(criticTarget && criticTarget !== workerTarget ? { criticTarget } : {}),
      ...(allowedPaths?.length ? { allowedPaths } : {}),
      ...(maxDiffFiles !== undefined ? { maxDiffFiles } : {}),
      ...(maxDiffLines !== undefined ? { maxDiffLines } : {}),
      ...(allowTestEdits !== undefined ? { allowTestEdits } : {}),
    };

    try {
      const run = options.workflowRuntime.startRun({
        title,
        goal,
        workspaceRoot: resolvedRoot,
        workspaceId,
        nodeAlias: options.nodeAlias ?? config.node?.alias ?? undefined,
        acceptanceCriteria,
        policy,
        steps,
        guardrails: Object.keys(guardrails).length > 0 ? guardrails : undefined,
      });
      res.status(201).json({ run, workspaceId, workspaceRoot: resolvedRoot, isolatedWorktree: usedWorktree });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to start workflow run" });
    }
  });

  const deliveryContext = (runId: string): DeliveryContext => {
    if (!options.workflowRuntime) throw Error("WorkflowRuntime unavailable");
    const { run, continuity } = options.workflowRuntime.getRunStatus(runId);
    const row = listWorktreeLifecycle(config.stateDir).find(r => r.workspaceId === run.workspaceId && r.path === run.workspaceRoot);
    if (!row?.sourceRoot || !config.worktreeRoot) throw Error("Registered isolated workspace required");
    const fingerprint = verificationFingerprint(run.workspaceRoot, ["."]);
    if (!fingerprint) throw Error("Verification fingerprint unavailable");
    return {
      stateDir: config.stateDir, runId, workspaceId: row.workspaceId,
      sourceRoot: row.sourceRoot, worktreeRoot: row.path, managedRoot: config.worktreeRoot,
      allowedRoots: config.allowedRoots, verificationFingerprint: fingerprint,
      targetRef: execFileSync("git", ["-C", row.sourceRoot, "symbolic-ref", "HEAD"], { encoding: "utf8", timeout: 5000 }).trim(),
      approved: run.status === "completed" && continuity.status === "satisfied" && run.steps.some(step => step.kind === "approval" && step.governanceTier === "L2"
        && run.stepOutcomes.some(out => out.stepId === step.id && out.status === "completed")),
      activityBlockers: async () => {
        const blockers: string[] = [];
        const current = options.workflowRuntime!.getRunStatus(runId).run;
        if (!["completed", "failed", "cancelled"].includes(current.status)) blockers.push("Workflow active or unknown");
        const detail = await inspectWorktreeLifecycle(config.stateDir, row.workspaceId);
        if (!detail || detail.leases > 0 || detail.status === "active" || detail.status === "protected") blockers.push("Active lease/workflow or unknown workspace ownership");
        if (!detail || detail.processScan !== "best_effort" || detail.processes.length) blockers.push("Active process or unknown process state");
        if (hasActiveDurableTaskMarker(row.path)) blockers.push("Active durable task");
        try {
          const agents = await createLocalAgentClient(config).list({ workspaceRoot: row.path, workspaceId: row.workspaceId }, { existingOnly: true });
          if (agents.isErr() || agents.value.some(a => !["idle", "stopped", "error"].includes(a.status))) blockers.push("Active agent or unknown agent state");
        } catch { blockers.push("Unknown agent state"); }
        return blockers;
      },
      markCleaned: () => {
        const store = createWorkspaceStoreResult(config.stateDir).unwrap();
        try { store.markSessionPruned(row.workspaceId).unwrap(); }
        finally { closeWorkspaceStoreResult(store).unwrap(); }
      },
      claimCleanup: () => {
        const store = createWorkspaceStoreResult(config.stateDir).unwrap();
        try {
          if (!store.claimStaleForGc(row.workspaceId, row.lastUsedAt).unwrap()) throw Error("Workspace changed before cleanup claim");
        } catch (error) { closeWorkspaceStoreResult(store).unwrap(); throw error; }
        return () => {
          try { store.releaseGcClaim(row.workspaceId).unwrap(); }
          finally { closeWorkspaceStoreResult(store).unwrap(); }
        };
      },
    };
  };
  for (const action of ["preview", "export-patch", "merge", "cleanup"] as const) {
    const handler = async (req: Request, res: Response) => {
      const originOk = action === "preview"
        ? req.header("origin") === expectedOrigin || (!req.header("origin") && req.header("sec-fetch-site") === "same-origin")
        : sameOrigin(req);
      if (!originOk) { res.status(403).json({ error: "Origin rejected" }); return; }
      const id = String(req.params.runId ?? "");
      if (!runIdPattern.test(id)) { res.status(400).json({ error: "Invalid workflow run ID" }); return; }
      try {
        const context = deliveryContext(id);
        const result = action === "preview" ? await previewDelivery(context)
          : action === "export-patch" ? await exportDeliveryPatch(context)
          : action === "merge" ? await mergeDelivery(context, req.body)
          : await cleanupDeliveryWorktree(context);
        res.json(result);
      } catch (error) { res.status(409).json({ error: error instanceof Error ? error.message : "Delivery refused" }); }
    };
    const route = `/console/api/workflows/runs/:runId/delivery/${action}`;
    if (action === "preview") app.get(route, auth, handler);
    else app.post(route, auth, express.json({ limit: "8kb" }), handler);
  }

  app.get("/console/api/workflows/runs/:runId", auth, (req, res) => {
    const runId = String(req.params.runId ?? "");
    if (!runIdPattern.test(runId)) { res.status(400).json({ error: "Invalid workflow run ID" }); return; }
    if (!options.workflowRuntime) { res.status(503).json({ error: "WorkflowRuntime unavailable" }); return; }
    try {
      res.json(options.workflowRuntime.getRunStatus(runId));
    } catch (error) {
      res.status(404).json({ error: error instanceof Error ? error.message : "Run not found" });
    }
  });

  app.post("/console/api/workflows/runs/:runId/approve", auth, express.json({ limit: "8kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const runId = String(req.params.runId ?? "");
    if (!runIdPattern.test(runId)) { res.status(400).json({ error: "Invalid workflow run ID" }); return; }
    if (!options.workflowRuntime) { res.status(503).json({ error: "WorkflowRuntime unavailable" }); return; }
    const decision = req.body?.decision === "reject" ? "reject" : "approve";
    const note = typeof req.body?.note === "string" ? req.body.note.slice(0, 1_000) : undefined;
    try {
      res.json({ run: options.workflowRuntime.approveRun(runId, decision, note) });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Approval failed" });
    }
  });

  app.post("/console/api/workflows/runs/:runId/cancel", auth, express.json({ limit: "8kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const runId = String(req.params.runId ?? "");
    if (!runIdPattern.test(runId)) { res.status(400).json({ error: "Invalid workflow run ID" }); return; }
    if (!options.workflowRuntime) { res.status(503).json({ error: "WorkflowRuntime unavailable" }); return; }
    const reason = typeof req.body?.reason === "string" ? req.body.reason.slice(0, 500) : "Cancelled from Console.";
    try {
      res.json({ run: options.workflowRuntime.cancelRun(runId, reason) });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Cancel failed" });
    }
  });

  app.get("/console/api/workflows/leases", auth, (_req, res) => {
    const leases = withCodingWorkflowStore(config.stateDir, (store) => store.listResourceLeases());
    res.json({ leases });
  });

  // Phase 0 Read-Only Multi-CLI Design Council endpoints
  app.get("/console/api/workflows/browse", auth, (req, res) => {
    const { root, depth, q } = req.query;
    if ([root, depth, q].some((v) => v !== undefined && typeof v !== "string") ||
        (root !== undefined && !(root as string).trim()) ||
        (depth !== undefined && (!/^\d+$/.test(depth as string) || !Number.isSafeInteger(Number(depth))))) {
      res.status(400).json({ error: "Invalid browse parameters." }); return;
    }
    try {
      res.json(browseAllowedWorkspaces({ allowedRoots: config.allowedRoots ?? [], root: root as string | undefined, depth: depth === undefined ? undefined : Number(depth), query: q as string | undefined }));
    } catch (error) { res.status(error instanceof AccessDeniedError ? 403 : 400).json({ error: error instanceof Error ? error.message : "Browse failed" }); }
  });
  const councilIdPattern = /^cnc_[a-f0-9]{24}$/;
  app.get("/console/api/workflows/councils", auth, (_req, res) => {
    const councils = options.councilRunner
      ? options.councilRunner.listCouncils(30)
      : withCodingWorkflowStore(config.stateDir, (store) => store.listCouncils(30));
    res.json({ councils });
  });

  app.post("/console/api/workflows/councils", auth, express.json({ limit: "32kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    if (!options.councilRunner) { res.status(503).json({ error: "DesignCouncilRunner unavailable" }); return; }
    const body = req.body ?? {};
    const prompt = typeof body.prompt === "string" ? body.prompt.trim().slice(0, 8000) : "";
    if (!prompt) { res.status(400).json({ error: "Prompt is required." }); return; }
    const requestedRoot = typeof body.workspaceRoot === "string" && body.workspaceRoot.trim()
      ? body.workspaceRoot.trim()
      : (config.allowedRoots?.[0] ?? "");
    if (body.scopeMode !== undefined && !["workspace", "brainstorm"].includes(body.scopeMode) ||
        body.locale !== undefined && !["zh", "en"].includes(body.locale) ||
        body.mode !== undefined && !["full", "fast", "debate"].includes(body.mode)) {
      res.status(400).json({ error: "Invalid council options." }); return;
    }
    const scopeMode = body.scopeMode === "brainstorm" ? "brainstorm" : "workspace";
    if (scopeMode === "workspace" && !requestedRoot) {
      res.status(400).json({ error: "Workspace root must be inside configured allowedRoots." });
      return;
    }
    const rawParticipants: string[] = Array.isArray(body.participants)
      ? body.participants.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0).map((p: string) => p.trim().slice(0, 64))
      : [];
    const participants: string[] = [...new Set(rawParticipants)].slice(0, 4);
    if (participants.length === 0) {
      res.status(400).json({ error: "Select at least one participant CLI." });
      return;
    }
    const mode = body.mode === "fast" ? "fast" as const : body.mode === "debate" ? "debate" as const : "full" as const;
    const chairTarget = typeof body.chairTarget === "string" && body.chairTarget.trim()
      ? body.chairTarget.trim().slice(0, 64)
      : undefined;
    try {
      const council = options.councilRunner.startCouncil({
        workspaceRoot: scopeMode === "brainstorm" ? "" : assertCanonicalAllowedPath(requestedRoot, config.allowedRoots ?? []),
        scopeMode,
        locale: body.locale,
        nodeAlias: options.nodeAlias ?? config.node?.alias ?? undefined,
        prompt,
        participants,
        mode,
        chairTarget,
      });
      res.status(201).json({ council });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to start design council" });
    }
  });

  app.get("/console/api/workflows/councils/:id", auth, (req, res) => {
    const id = String(req.params.id ?? "");
    if (!councilIdPattern.test(id)) { res.status(400).json({ error: "Invalid council ID" }); return; }
    const council = options.councilRunner
      ? options.councilRunner.getCouncil(id)
      : withCodingWorkflowStore(config.stateDir, (store) => store.getCouncilById(id));
    if (!council) { res.status(404).json({ error: "Design council not found" }); return; }
    res.json({ council });
  });

  app.post("/console/api/workflows/councils/:id/cancel", auth, express.json({ limit: "4kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id ?? "");
    if (!councilIdPattern.test(id)) { res.status(400).json({ error: "Invalid council ID" }); return; }
    if (!options.councilRunner) { res.status(503).json({ error: "DesignCouncilRunner unavailable" }); return; }
    try {
      res.json({ council: options.councilRunner.cancelCouncil(id) });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Cancel failed" });
    }
  });

  app.post("/console/api/workflows/councils/:id/followup", auth, express.json({ limit: "32kb" }), (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id);
    if (!councilIdPattern.test(id)) { res.status(400).json({ error: "Invalid council ID" }); return; }
    if (!options.councilRunner) { res.status(503).json({ error: "DesignCouncilRunner unavailable" }); return; }
    if (!options.councilRunner.getCouncil(id)) { res.status(404).json({ error: "Design council not found" }); return; }
    const body = req.body ?? {};
    if (typeof body.steeringPrompt !== "string" || !body.steeringPrompt.trim() || body.steeringPrompt.length > 8000 ||
        body.expectedRound !== undefined && (!Number.isSafeInteger(body.expectedRound) || body.expectedRound < 1) ||
        body.mode !== undefined && !["full", "fast", "debate"].includes(body.mode) ||
        body.chairTarget !== undefined && (typeof body.chairTarget !== "string" || !body.chairTarget.trim() || body.chairTarget.length > 64)) {
      res.status(400).json({ error: "Invalid followup options." }); return;
    }
    try {
      res.status(202).json({ council: options.councilRunner.followupCouncil(id, { steeringPrompt: body.steeringPrompt, expectedRound: body.expectedRound, mode: body.mode, chairTarget: body.chairTarget }) });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Followup failed";
      res.status(message.includes("CONFLICT:") ? 409 : 400).json({ error: message });
    }
  });

  app.post("/console/api/workflows/councils/:id/dispatch", auth, express.json({ limit: "32kb" }), async (req, res) => {
    if (!sameOrigin(req)) { res.status(403).json({ error: "Origin rejected" }); return; }
    const id = String(req.params.id ?? "");
    if (!councilIdPattern.test(id)) { res.status(400).json({ error: "Invalid council ID" }); return; }
    if (!options.councilRunner || !options.workflowRuntime) {
      res.status(503).json({ error: "Council or WorkflowRuntime unavailable" });
      return;
    }
    const council = options.councilRunner.getCouncil(id);
    if (!council) { res.status(404).json({ error: "Design council not found" }); return; }
    if (council.status === "dispatched") {
      res.status(409).json({ error: "Design council has already been dispatched.", dispatchedRunId: council.dispatchedRunId });
      return;
    }
    if (council.status !== "ready" || !council.contract) {
      res.status(400).json({ error: `Design council is not ready to dispatch (status=${council.status}).` });
      return;
    }
    const body = req.body ?? {};
    const brainstorm = council.scopeMode === "brainstorm" || !council.workspaceRoot;
    if (brainstorm && (typeof body.workspaceRoot !== "string" || !body.workspaceRoot.trim())) {
      res.status(400).json({ error: "Brainstorm councils require selecting an allowed workspaceRoot before dispatch." }); return;
    }
    let dispatchRoot: string;
    try { dispatchRoot = assertCanonicalAllowedPath(brainstorm ? body.workspaceRoot : council.workspaceRoot, config.allowedRoots ?? []); }
    catch (error) { res.status(400).json({ error: error instanceof Error ? error.message : "Invalid workspace root" }); return; }
    const base = council.contract;
    const title = typeof body.title === "string" && body.title.trim() ? body.title.trim().slice(0, 120) : base.title;
    const goal = typeof body.goal === "string" && body.goal.trim() ? body.goal.trim().slice(0, 4000) : base.goal;
    const allowedPaths = Array.isArray(body.allowedPaths)
      ? body.allowedPaths.filter((p: unknown): p is string => typeof p === "string" && p.trim().length > 0).map((p: string) => p.trim().slice(0, 256)).slice(0, 32)
      : base.allowedPaths;
    const maxDiffFiles = typeof body.maxDiffFiles === "number" && Number.isFinite(body.maxDiffFiles)
      ? Math.max(1, Math.min(200, Math.trunc(body.maxDiffFiles)))
      : base.maxDiffFiles;
    const maxDiffLines = typeof body.maxDiffLines === "number" && Number.isFinite(body.maxDiffLines)
      ? Math.max(10, Math.min(20_000, Math.trunc(body.maxDiffLines)))
      : base.maxDiffLines;
    const verifyCommand = typeof body.verifyCommand === "string"
      ? body.verifyCommand.trim().slice(0, 2000)
      : (base.verifyCommand ?? "");
    const workerTarget = typeof body.workerTarget === "string" && body.workerTarget.trim()
      ? body.workerTarget.trim().slice(0, 64)
      : (base.recommendedWorker ?? council.participants[0] ?? "");
    const criticTarget = typeof body.criticTarget === "string"
      ? body.criticTarget.trim().slice(0, 64)
      : (base.recommendedCritic ?? "");
    const acceptanceCriteria = Array.isArray(body.acceptanceCriteria) && body.acceptanceCriteria.length > 0
      ? body.acceptanceCriteria.filter((c: unknown): c is string => typeof c === "string" && c.trim().length > 0).map((c: string) => c.trim().slice(0, 1000)).slice(0, 20)
      : (base.acceptanceCriteria.length > 0 ? base.acceptanceCriteria : [goal]);
    const allowTestEdits = typeof body.allowTestEdits === "boolean" ? body.allowTestEdits : undefined;
    const requireApproval = body.requireApproval !== false;
    const wantWorktree = body.isolatedWorktree !== false;

    if (!workerTarget && !verifyCommand) {
      res.status(400).json({ error: "Select a worker target or provide a verification command." });
      return;
    }

    const steps: WorkflowStepSpec[] = [];
    if (workerTarget) {
      steps.push({
        id: "work",
        kind: "agent",
        title: `Run ${workerTarget} worker (Contract ${id.slice(0, 10)})`,
        target: workerTarget,
        prompt: goal,
        writeMode: "workspace_write",
      });
    }
    if (verifyCommand) {
      steps.push({
        id: "verify",
        kind: "verify",
        title: "Verify checks",
        command: verifyCommand,
      });
    }
    if (workerTarget && criticTarget && criticTarget !== workerTarget) {
      steps.push({
        id: "review",
        kind: "review",
        title: `Heterogeneous review (${criticTarget})`,
        workerTarget,
        criticTarget,
      });
    }
    if (requireApproval) {
      steps.push({
        id: "approval",
        kind: "approval",
        title: "Owner approval gate",
        governanceTier: "L2",
        approvalReason: `Approve frozen-contract delivery for: ${title}`,
      });
    }

    let resolvedRoot = dispatchRoot;
    let workspaceId: string | undefined;
    let usedWorktree = false;
    if (options.openWorkspace) {
      try {
        const opened = await options.openWorkspace({
          path: resolvedRoot,
          mode: wantWorktree ? "worktree" : "checkout",
        });
        workspaceId = opened.id;
        resolvedRoot = opened.root;
        usedWorktree = wantWorktree && resolvedRoot !== dispatchRoot;
      } catch (worktreeErr) {
        if (wantWorktree) {
          if (existsSync(path.join(resolvedRoot, ".git"))) {
            res.status(500).json({ error: `Failed to open isolated Git worktree: ${worktreeErr instanceof Error ? worktreeErr.message : String(worktreeErr)}` });
            return;
          }
          try {
            const fallback = await options.openWorkspace({ path: resolvedRoot, mode: "checkout" });
            workspaceId = fallback.id;
            resolvedRoot = fallback.root;
          } catch {
            // Fall back to verified non-Git allowedRoot directly.
          }
        }
      }
    }

    const mergedContract: ExecutionContract = {
      ...base,
      title,
      goal,
      allowedPaths,
      maxDiffFiles,
      maxDiffLines,
      ...(verifyCommand ? { verifyCommand } : { verifyCommand: undefined }),
      acceptanceCriteria,
      ...(workerTarget ? { recommendedWorker: workerTarget } : {}),
      ...(criticTarget && criticTarget !== workerTarget ? { recommendedCritic: criticTarget } : { recommendedCritic: undefined }),
    };

    try {
      const run = options.workflowRuntime.startRun({
        title,
        goal,
        workspaceRoot: resolvedRoot,
        workspaceId,
        nodeAlias: options.nodeAlias ?? config.node?.alias ?? undefined,
        acceptanceCriteria,
        policy: "guarded-coding",
        steps,
        guardrails: {
          ...(criticTarget && criticTarget !== workerTarget ? { criticTarget } : {}),
          ...(allowedPaths.length > 0 ? { allowedPaths } : {}),
          maxDiffFiles,
          maxDiffLines,
          ...(allowTestEdits !== undefined ? { allowTestEdits } : {}),
        },
      });
      const updatedCouncil = options.councilRunner.markDispatched(id, run.runId, mergedContract);
      res.status(201).json({
        run,
        council: updatedCouncil,
        workspaceId,
        workspaceRoot: resolvedRoot,
        isolatedWorktree: usedWorktree,
      });
    } catch (error) {
      res.status(400).json({ error: error instanceof Error ? error.message : "Failed to dispatch council run" });
    }
  });

  return {
    close() {
      for (const entry of activeCommandRuns.values()) {
        if (entry.status === "running") entry.controller.abort();
      }
      activeCommandRuns.clear();
      workbenchStore?.close();
      workbenchStore = undefined;
    },
  };
}
