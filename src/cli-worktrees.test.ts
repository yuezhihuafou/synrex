import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { openDatabase } from "./db/client.js";
import { writeTestDevspaceConfig } from "./test-support/config.test.js";
import { SqliteWorkspaceStore } from "./workspace-store.js";
import { CodingWorkflowStore } from "./coding-workflows.js";

const execFileAsync = promisify(execFile);
const cliPath = fileURLToPath(new URL("./cli.ts", import.meta.url));

test("worktrees prune removes only managed worktrees unused for three days", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "devspace-cli-worktree-test-"));
  const sourceRoot = join(root, "repo");
  const worktreeRoot = join(root, "worktrees");
  const oldWorktree = join(worktreeRoot, "old");
  const recentWorktree = join(worktreeRoot, "recent");
  const stateDir = join(root, "state");
  const configDir = join(root, "config");
  await mkdir(sourceRoot);
  await mkdir(worktreeRoot);
  await writeFile(join(sourceRoot, "README.md"), "initial\n");
  await git(sourceRoot, ["init"]);
  await git(sourceRoot, ["config", "user.email", "devspace@example.com"]);
  await git(sourceRoot, ["config", "user.name", "DevSpace Test"]);
  await git(sourceRoot, ["add", "."]);
  await git(sourceRoot, ["commit", "-m", "Initial commit"]);
  await git(sourceRoot, ["worktree", "add", "--detach", oldWorktree, "HEAD"]);
  await git(sourceRoot, ["worktree", "add", "--detach", recentWorktree, "HEAD"]);

  const baseSha = await git(sourceRoot, ["rev-parse", "HEAD"]);
  // The safe policy proves commit ancestry against the canonical tracking ref.
  await git(sourceRoot, ["update-ref", "refs/remotes/origin/main", baseSha]);
  const store = new SqliteWorkspaceStore(stateDir);
  store.createSession({
    id: "ws_old",
    root: oldWorktree,
    mode: "worktree",
    sourceRoot,
    baseSha,
    managed: true,
  });
  store.createSession({
    id: "ws_recent",
    root: recentWorktree,
    mode: "worktree",
    sourceRoot,
    baseSha,
    managed: true,
  });
  store.close();

  const database = openDatabase(stateDir);
  database.sqlite
    .prepare("update workspace_sessions set last_used_at = ? where id = 'ws_old'")
    .run(new Date(Date.now() - 4 * 24 * 60 * 60 * 1000).toISOString());
  database.close();
  // Historical worktrees without workflow ownership are protected, even
  // if their Git contents happen to be clean and old.
  const workflows = new CodingWorkflowStore(stateDir);
  const completed = workflows.create(oldWorktree, {
    title: "Verified old worktree", goal: "Finish isolated fixture",
    acceptanceCriteria: ["test passes"], constraints: [], workspaceId: "ws_old",
  });
  // The clean-up fixture must use the same evidence-backed finish gate as production.
  const verified = workflows.observe(oldWorktree, completed.workflowId, {
    eventKey: "fixture:worktree-check", kind: "verification",
    status: "completed", exitCode: 0, command: "pnpm test",
    source: "exec_command", verificationScope: [],
  });
  workflows.checkpoint(oldWorktree, {
    workflowId: completed.workflowId, expectedRevision: 0, status: "completed",
    checkpoint: { summary: "Verified", phase: "finished", completedSteps: ["check"],
      nextSteps: [], blockers: [], checks: ["fixture check"], taskIds: [],
      criterionEvidence: [{ criterion: 0, eventId: verified.eventId }] },
  });
  workflows.close();

  const env = writeTestDevspaceConfig(configDir, {
    workspaces: { allowedRoots: [sourceRoot], worktreeRoot },
    storage: { stateDir },
  });

  t.after(async () => {
    await git(sourceRoot, ["worktree", "remove", "--force", oldWorktree]).catch(() => undefined);
    await git(sourceRoot, ["worktree", "remove", "--force", recentWorktree]).catch(() => undefined);
    await rm(root, { recursive: true, force: true });
  });

  const preview = await execFileAsync(
    process.execPath,
    ["--import", "tsx", cliPath, "worktrees", "prune", "--dry-run"],
    { env: { ...process.env, ...env }, encoding: "utf8" },
  );
  assert.match(preview.stdout, /Would prune 1 safe, stale managed worktree\./);
  assert.match(preview.stdout, /Eligible: ws_old/);
  assert.equal(await pathExists(oldWorktree), true, "Dry-run must not mutate Git or workspace state");

  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const closed = once(listener, "close");
  listener.close();
  await closed;
  const serveEnv = writeTestDevspaceConfig(configDir, {
    server: { port: address.port },
    workspaces: { allowedRoots: [sourceRoot], worktreeRoot },
    storage: { stateDir },
    logging: { level: "info", format: "json" },
  });
  const child = spawn(process.execPath, ["--import", "tsx", cliPath, "serve"], {
    env: { ...process.env, ...serveEnv, SYNREX_CORE_LISTEN_PORT: "" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += String(chunk); });
  child.stderr.on("data", (chunk) => { output += String(chunk); });
  const stopped = once(child, "close");
  try {
    const deadline = Date.now() + 20_000;
    while (!output.includes("synrex listening") && child.exitCode === null && Date.now() < deadline) {
      await delay(50);
    }
    assert.match(output, /synrex listening/);
    const health = await fetch(`http://127.0.0.1:${address.port}/healthz`, { signal: AbortSignal.timeout(2_000) });
    assert.equal(health.status, 200);
    await health.arrayBuffer();
    assert.doesNotMatch(output, /managed_worktree_cleanup_preview/, "Startup must not scan eligible worktrees");
    assert.equal(await pathExists(oldWorktree), true);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    const force = setTimeout(() => child.kill("SIGKILL"), 3_000);
    try { await stopped; } finally { clearTimeout(force); }
  }

  const { stdout } = await execFileAsync(
    process.execPath,
    ["--import", "tsx", cliPath, "worktrees", "prune", "--execute"],
    { env: { ...process.env, ...env }, encoding: "utf8" },
  );

  assert.match(stdout, /Pruned 1 stale managed worktree\./);
  assert.equal(await pathExists(oldWorktree), false);
  assert.equal(await pathExists(recentWorktree), true);
});

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd, encoding: "utf8" });
  return stdout.trim();
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (typeof error === "object" && error && "code" in error && error.code === "ENOENT") {
      return false;
    }
    throw error;
  }
}
