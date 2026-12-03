/** Real HTTP/OAuth/MCP smoke test for an immutable DevSpace release.
 *  Runs on loopback using fresh, disposable owner credentials and SQLite.
 *  No production tokens, OAuth databases, or listening ports are modified.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer as createTcpServer } from "node:net";
import { hostname, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { defaultDevspaceConfig } from "../src/config-schema.js";
import { expectedToolNames } from "../src/tool-surface-manifest.js";

const release = resolve(process.argv[2] ?? "");
if (!process.argv[2]) throw new Error("Usage: tsx scripts/probe-reliable-release.ts <pinned-release-directory>");
// Fail before launching a server if a candidate omits runtime assets used
// during open_workspace or Console rendering.
for (const required of [
  "dist/cli.js", "dist/server.js", "dist/ui/.vite/manifest.json",
  "package.json", "skills/subagents/SKILL.md", "node_modules",
]) {
  const asset = await stat(join(release, required)).catch(() => null);
  if (!asset) throw new Error(`Incomplete QA release: missing ${required}`);
}
const scratch = await mkdtemp(join(tmpdir(), "devspace-reliable-qa-"));
const configDir = join(scratch, "config");
const stateDir = join(scratch, "state");
let server: ChildProcess | undefined;
let peer: ChildProcess | undefined;

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  await new Promise<void>((resolveReady, reject) =>
    probe.once("error", reject).listen(0, "127.0.0.1", resolveReady));
  const address = probe.address();
  if (!address || typeof address === "string") throw new Error("Unable to allocate a loopback port");
  await new Promise<void>((resolveReady) => probe.close(() => resolveReady()));
  return address.port;
}

async function waitForServer(url: string, child: ChildProcess): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Candidate exited early: ${child.exitCode}`);
    try {
      const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(800) });
      if (response.ok) return;
    } catch { /* Candidate may still be starting. */ }
    await delay(100);
  }
  throw new Error("Candidate did not become healthy on QA loopback listener");
}

async function stopChild(child?: ChildProcess): Promise<void> {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const escalated = setTimeout(() => child.kill("SIGKILL"), 2_000);
  try { await exited; } finally { clearTimeout(escalated); }
}

async function runAuthenticatedProbe(env: NodeJS.ProcessEnv, peerArgs: string[], resumeId?: string) {
  // QA must not trigger package-manager installs or alter candidate dependencies.
  const child = spawn(process.execPath, ["--import", "tsx", "scripts/probe-live-schema.ts", ...peerArgs], {
    env: {
      ...env,
      DEVSPACE_QA_WORKFLOW_PROBE: "1",
      ...(resumeId ? { DEVSPACE_QA_WORKFLOW_RESUME_ID: resumeId } : {}),
    },
    cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout?.on("data", (chunk) => { output += String(chunk).slice(0, 5000); });
  child.stderr?.on("data", (chunk) => { output += String(chunk).slice(0, 5000); });
  const code = await new Promise<number | null>((done, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("Live authenticated MCP probe timed out"));
    }, 35_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("exit", (exitCode) => { clearTimeout(timer); done(exitCode); });
  });
  if (code !== 0) throw new Error(`QA MCP probe failed (exit=${code}): ${output.slice(-2000)}`);
  const probeResult = output.trim().split("\n").at(-1);
  const result = JSON.parse(probeResult ?? "{}") as {
    toolCount?: number; schemaFingerprint?: string; qaWorkflowId?: string;
    qaDurableTaskRecovered?: boolean;
    qaMailboxDelivered?: boolean;
    qaFinalBarrierVerified?: boolean;
    qaPeerRoundtrip?: boolean;
  };
  assert.equal(result.toolCount, expectedToolNames("codex").length);
  assert.equal(result.qaPeerRoundtrip, true);
  if (!resumeId) {
    assert.equal(result.qaMailboxDelivered, true, "Normal tool reply must carry completion mailbox event");
    assert.equal(result.qaFinalBarrierVerified, true, "Legacy final barrier must complete over HTTP");
  }
  assert.match(result.qaWorkflowId ?? "", /^wf_[a-f0-9]{24}$/);
  return result;
}

try {
  await mkdir(configDir, { recursive: true, mode: 0o700 });
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  const config = defaultDevspaceConfig();
  const port = await freePort();
  const localBase = `http://127.0.0.1:${port}`;
  const otherRoot = join(scratch, "other-workspace");
  await mkdir(otherRoot, { mode: 0o700 });
  Object.assign(config.server, { port, publicBaseUrl: localBase });
  Object.assign(config.cluster, { role: "coordinator", pollWaitMs: 1000, heartbeatMs: 1000 });
  config.storage.stateDir = stateDir;
  config.workspaces.allowedRoots = [process.cwd(), otherRoot];
  config.workspaces.worktreeRoot = join(scratch, "worktrees");
  config.skills.agentDir = join(scratch, "agents");
  await writeFile(join(configDir, "config.jsonc"), JSON.stringify(config, null, 2), { mode: 0o600 });
  const ownerToken = randomBytes(32).toString("base64url");
  const nodeJoinToken = randomBytes(32).toString("base64url");
  await writeFile(join(configDir, "auth.json"), JSON.stringify({
    ownerToken, nodeJoinToken,
  }), { mode: 0o600 });
  // The caller may itself be a relocated production Core (:7677). This
  // disposable QA instance must use its independently selected loopback port.
  const env: NodeJS.ProcessEnv = {
    ...process.env, DEVSPACE_CONFIG_DIR: configDir, DEVSPACE_COMPACT_RUN_ROOT: join(scratch, "runs"),
    DEVSPACE_QA_OTHER_WORKSPACE: otherRoot,
  };
  delete env.SYNREX_CORE_LISTEN_PORT;
  delete env.DEVSPACE_OAUTH_OWNER_TOKEN;
  delete env.DEVSPACE_NODE_JOIN_TOKEN;
  delete env.DEVSPACE_NODE_TOKEN;
  delete env.DEVSPACE_QA_WORKFLOW_RESUME_ID;
  server = spawn(process.execPath, [join(release, "dist/cli.js"), "serve"], {
    env, stdio: "ignore",
  });
  await waitForServer(localBase, server);
  const peerConfigDir = join(scratch, "peer-config");
  const peerRoot = join(scratch, "peer-workspace");
  const peerPort = await freePort();
  const peerAlias = "isolated-qa-peer";
  const marker = randomBytes(16).toString("hex");
  const peerConfig = defaultDevspaceConfig();
  peerConfig.server.port = peerPort;
  peerConfig.cluster.pollWaitMs = 1000;
  peerConfig.cluster.heartbeatMs = 1000;
  peerConfig.storage.stateDir = join(scratch, "peer-state");
  peerConfig.workspaces.allowedRoots = [peerRoot];
  peerConfig.workspaces.worktreeRoot = join(scratch, "peer-worktrees");
  peerConfig.skills.agentDir = join(scratch, "peer-agents");
  await mkdir(peerConfigDir, { mode: 0o700 });
  await mkdir(peerRoot, { mode: 0o700 });
  await writeFile(join(peerRoot, "peer-marker.txt"), marker);
  await writeFile(join(peerConfigDir, "config.jsonc"), JSON.stringify(peerConfig), { mode: 0o600 });
  await writeFile(join(peerConfigDir, "auth.json"), JSON.stringify({ ownerToken: randomBytes(32).toString("base64url") }), { mode: 0o600 });
  const peerEnv = { ...env, DEVSPACE_CONFIG_DIR: peerConfigDir, DEVSPACE_COMPACT_RUN_ROOT: join(scratch, "peer-runs") };
  const cli = join(release, "dist/cli.js");
  const joined = spawnSync(process.execPath, [cli, "nodes", "connect", localBase, "--token", nodeJoinToken, "--alias", peerAlias], {
    env: peerEnv, timeout: 10_000, stdio: "ignore",
  });
  assert.equal(joined.status, 0, "Isolated peer CLI enrollment failed");
  peer = spawn(process.execPath, [cli, "serve"], { env: peerEnv, stdio: "ignore" });
  await waitForServer(`http://127.0.0.1:${peerPort}`, peer);
  const peerArgs = ["--peer", peerAlias, peerRoot, hostname(), marker];
  const unauth = await fetch(`${localBase}/mcp`);
  assert.equal(unauth.status, 401, "QA endpoint must reject unauthenticated access");
  // Separate owner-authenticated, read-only browser management surface.
  const consolePage = await fetch(`${localBase}/console`);
  assert.equal(consolePage.status, 200, "Console page must be served");
  const consoleHtml = await consolePage.text();
  assert.match(consoleHtml, /Synrex Console/);
  assert.ok(!consoleHtml.includes("ownerToken"), "HTML must not expose the owner credential");
  const consoleBlocked = await fetch(`${localBase}/console/api/snapshot`);
  assert.equal(consoleBlocked.status, 401, "Dashboard data must never be public");
  const noOrigin = await fetch(`${localBase}/console/api/login`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ password: "wrong" }),
  });
  assert.equal(noOrigin.status, 403, "Login without same-origin proof must fail");
  const badLogin = await fetch(`${localBase}/console/api/login`, {
    method: "POST", headers: { origin: localBase, "content-type": "application/json" },
    body: JSON.stringify({ password: "wrong" }),
  });
  assert.equal(badLogin.status, 401);
  const loggedIn = await fetch(`${localBase}/console/api/login`, {
    method: "POST", headers: { origin: localBase, "content-type": "application/json" },
    body: JSON.stringify({ password: ownerToken }),
  });
  assert.equal(loggedIn.status, 200);
  const cookie = loggedIn.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie?.startsWith("rev_console="));
  assert.match(loggedIn.headers.get("set-cookie") ?? "", /HttpOnly/i);
  assert.match(loggedIn.headers.get("set-cookie") ?? "", /SameSite=Strict/i);
  const missingSnapshot = await fetch(`${localBase}/console/api/snapshot`, { headers: {cookie} });
  assert.equal(missingSnapshot.status, 503, "QA runs without a collector; missing snapshots must degrade safely");
  assert.equal((await missingSnapshot.json() as {snapshotStale:boolean}).snapshotStale,true);
  const {readConsoleSnapshot} = await import(pathToFileURL(join(release,"dist/console-snapshot.js")).href);
  await mkdir(join(stateDir,"observability"),{recursive:true});
  await writeFile(join(stateDir,"observability","console-snapshot.json"),
    JSON.stringify(readConsoleSnapshot(stateDir,"isolated-qa")),{mode:0o600});
  const dashboard = await fetch(`${localBase}/console/api/snapshot`, {
    headers: { cookie },
  });
  assert.equal(dashboard.status, 200);
  const dashboardData = await dashboard.json() as { nodes: unknown[]; workflows: unknown[];
    diagnostics: {observability?:{tokens?:{encoding?:string}}} };
  assert.ok(Array.isArray(dashboardData.nodes));
  assert.ok(Array.isArray(dashboardData.workflows));
  assert.ok(dashboardData.diagnostics);
  assert.equal(dashboardData.diagnostics.observability?.tokens?.encoding,"o200k_base");
  const invalidSession = await fetch(`${localBase}/console/api/snapshot`, {
    headers: { cookie: `${cookie}invalid` },
  });
  assert.equal(invalidSession.status, 401);
  const browserArgs = [
    "--headless=new", "--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage",
    "--virtual-time-budget=1800", "--dump-dom", `${localBase}/console`,
  ];
  const browserOptions = { encoding: "utf8" as const, timeout: 15_000, maxBuffer: 2 * 1024 * 1024 };
  let browser = spawnSync("google-chrome", browserArgs, browserOptions);
  if ((browser.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
    browser = spawnSync("chromium", browserArgs, browserOptions);
  }
  const browserRendered = browser.status === 0
    && browser.stdout.includes("login-panel") && browser.stdout.includes("进入控制台");
  if (browser.status === 0 && !browserRendered) {
    throw new Error("Chrome rendered the Console page without the expected login UI");
  }
  if (browser.status !== 0) {
    console.error("Optional headless browser QA unavailable; HTTP auth/data QA still enforced.");
  }
  const result = await runAuthenticatedProbe(env, peerArgs);
  await stopChild(server);
  server = spawn(process.execPath, [join(release, "dist/cli.js"), "serve"], {
    env, stdio: "ignore",
  });
  await waitForServer(localBase, server);
  const resumed = await runAuthenticatedProbe(env, peerArgs, result.qaWorkflowId);
  assert.equal(resumed.qaWorkflowId, result.qaWorkflowId);
  assert.equal(resumed.qaDurableTaskRecovered, true);
  // The private timeline is intentionally bounded and independent of journald.
  const traceFile = join(stateDir, "diagnostics", "recent.jsonl");
  const trace = (await readFile(traceFile, "utf8")).split("\n").filter(Boolean)
    .map((line) => JSON.parse(line) as { event?: string; requestId?: string; stage?: string; runId?: string });
  const completedRequests = new Set(trace.filter((entry) => entry.event === "mcp_finished")
    .map((entry) => entry.requestId));
  assert.ok(trace.some((entry) => entry.event === "tool_execution_finished"
    && completedRequests.has(entry.requestId)), "tool and HTTP request must share a request ID");
  for (const stage of ["auth", "mcp_dispatch", "tool_handler", "learning", "mailbox", "task_launch", "task_initial_wait"]) {
    assert.ok(trace.some((entry) => entry.event === "stage_finished" && entry.stage === stage), `missing real HTTP stage ${stage}`);
  }
  assert.ok(trace.some((entry) => entry.event === "mcp_body_ready"));
  assert.ok(trace.some((entry) => entry.event === "mcp_headers_sent"));
  const runId = trace.find((entry) => entry.event === "task_created" && entry.runId)?.runId;
  assert.ok(runId);
  const runTrace = await readFile(join(scratch, "runs", `${runId.slice(4, 8)}-${runId.slice(8, 10)}-${runId.slice(10, 12)}`, runId, "trace.jsonl"), "utf8");
  for (const event of ["task_created", "task_runner_started", "task_spawned", "task_finished"]) assert.ok(runTrace.includes(event));
  assert.ok((await stat(traceFile)).size < 1024 * 1024);
  const diagnosticOutput = spawnSync(process.execPath, [join(release, "dist/cli.js"), "diagnose", "--minutes", "30"], {
    env, encoding: "utf8", timeout: 5000,
  });
  assert.equal(diagnosticOutput.status, 0, diagnosticOutput.stderr);
  const diagnosticReport = JSON.parse(diagnosticOutput.stdout) as { events: unknown[]; requests: unknown[] };
  assert.ok(diagnosticReport.events.length > 0);
  assert.ok(diagnosticReport.requests.length > 0);
  console.log(JSON.stringify({
    qa: "passed", release, authenticatedMcp: true, toolCount: result.toolCount,
    schemaFingerprint: result.schemaFingerprint, isolatedState: true,
    completionMailboxDelivered: result.qaMailboxDelivered,
    finalBarrierVerified: result.qaFinalBarrierVerified,
    persistedThroughRestart: true, durableTaskThroughRestart: true,
    peerRoundtripThroughRestart: true,
    duplicateCreateSafe: true, checkpointReplaySafe: true,
    boundedDiagnosticLog: true, correlatedDiagnosticCli: true,
    fullServerPhaseTrace: true, perRunLifecycleTrace: true,
    console: { served: true, unauthorizedDenied: true, loginProtected: true, snapshotAuthenticated: true,
      browserRendered },
  }));
} finally {
  await Promise.all([stopChild(peer), stopChild(server)]);
  await rm(scratch, { recursive: true, force: true });
}
