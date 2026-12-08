import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync, unlinkSync, existsSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { previewDelivery, exportDeliveryPatch, mergeDelivery, cleanupDeliveryWorktree, type DeliveryContext, type DeliveryBinding } from "./worktree-delivery.js";

function git(root: string, ...args: string[]) {
  return execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}
function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "delivery-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sourceRoot = join(root, "source"), managedRoot = join(root, "managed"), worktreeRoot = join(managedRoot, "candidate");
  mkdirSync(sourceRoot); mkdirSync(managedRoot);
  git(sourceRoot, "init", "-b", "main");
  git(sourceRoot, "config", "user.name", "Test"); git(sourceRoot, "config", "user.email", "test@example.test");
  writeFileSync(join(sourceRoot, "a"), "old\n"); writeFileSync(join(sourceRoot, "delete"), "remove\n");
  git(sourceRoot, "add", "."); git(sourceRoot, "commit", "-m", "base");
  git(sourceRoot, "worktree", "add", "-b", "candidate", worktreeRoot);
  const c: DeliveryContext = { stateDir: join(root, "state"), runId: "run", workspaceId: "ws", sourceRoot,
    worktreeRoot, managedRoot, allowedRoots: [sourceRoot], targetRef: "refs/heads/main",
    verificationFingerprint: "verified", approved: true, activityBlockers: async () => [] };
  const commit = () => { writeFileSync(join(worktreeRoot, "a"), "new\n"); git(worktreeRoot, "add", "."); git(worktreeRoot, "commit", "-m", "candidate"); };
  const binding = async (): Promise<DeliveryBinding> => {
    const p = await previewDelivery(c);
    return { tier: "L2", runId: c.runId, workspaceId: c.workspaceId, sourceRoot, targetRef: c.targetRef,
      expectedTargetSha: p.targetHeadSha, candidateDigest: p.candidateDigest, verificationFingerprint: p.verificationFingerprint };
  };
  return { root, c, commit, binding };
}

test("rejects missing L2 and every binding drift without changing target", async t => {
  const { c, commit, binding } = fixture(t); commit(); const b = await binding();
  await assert.rejects(mergeDelivery({ ...c, approved: false }, b), /L2/);
  for (const key of ["tier", "runId", "workspaceId", "sourceRoot", "targetRef", "expectedTargetSha", "candidateDigest", "verificationFingerprint"]) {
    await assert.rejects(mergeDelivery(c, { ...b, [key]: "drift" }), /L2|mismatch|drift/);
  }
  assert.equal(git(c.sourceRoot, "rev-parse", "HEAD"), b.expectedTargetSha);
});

for (const dirt of ["tracked", "index", "untracked", "ignored"]) test(`rejects dirty target: ${dirt}`, async t => {
  const { c, commit, binding } = fixture(t); commit();
  if (dirt === "ignored") {
    writeFileSync(join(c.worktreeRoot, "ignored"), "candidate"); git(c.worktreeRoot, "add", "."); git(c.worktreeRoot, "commit", "-m", "new candidate file");
  }
  const b = await binding();
  if (dirt === "tracked" || dirt === "index") writeFileSync(join(c.sourceRoot, "a"), "local");
  if (dirt === "index") git(c.sourceRoot, "add", "a");
  if (dirt === "untracked") writeFileSync(join(c.sourceRoot, "new"), "local");
  if (dirt === "ignored") {
    writeFileSync(join(c.sourceRoot, ".git/info/exclude"), "ignored\n"); writeFileSync(join(c.sourceRoot, "ignored"), "local");
  }
  await assert.rejects(mergeDelivery(c, b), /Target/);
  assert.equal(git(c.sourceRoot, "rev-parse", "HEAD"), b.expectedTargetSha);
});

test("unrelated ignored dependencies do not block merge", async t => {
  const { c, commit, binding } = fixture(t); commit();
  writeFileSync(join(c.sourceRoot, ".git/info/exclude"), "dependencies\n");
  writeFileSync(join(c.sourceRoot, "dependencies"), "local cache");
  assert.equal((await mergeDelivery(c, await binding())).status, "completed");
  assert.equal(readFileSync(join(c.sourceRoot, "dependencies"), "utf8"), "local cache");
});

test("diverged history rejects fast-forward", async t => {
  const { c, commit, binding } = fixture(t); commit();
  writeFileSync(join(c.sourceRoot, "other"), "branch"); git(c.sourceRoot, "add", "."); git(c.sourceRoot, "commit", "-m", "diverge");
  await assert.rejects(mergeDelivery(c, await binding()), /Diverged/);
});

test("fast-forward succeeds, repeat/restart reconcile without another merge, cleanup single tree", async t => {
  const { c, commit, binding } = fixture(t); commit(); const b = await binding();
  const first = await mergeDelivery(c, b);
  assert.equal(first.status, "completed"); assert.equal(readFileSync(join(c.sourceRoot, "a"), "utf8"), "new\n");
  assert.deepEqual(await mergeDelivery({ ...c }, b), first);
  const file = join(c.stateDir, "delivery/ops.json");
  writeFileSync(file, JSON.stringify([{ ...first, status: "pending" }]));
  assert.equal((await mergeDelivery(c, b)).status, "completed");
  assert.equal((await cleanupDeliveryWorktree(c)).cleaned, true);
  assert.equal(existsSync(c.worktreeRoot), false); assert.equal(existsSync(c.sourceRoot), true);
});

test("temporary-index patch reconstructs committed and untracked binary/new/delete/mode changes", async t => {
  const { root, c, commit } = fixture(t); commit();
  const before = git(c.worktreeRoot, "status", "--porcelain"); assert.equal(before, "");
  writeFileSync(join(c.worktreeRoot, "new"), Buffer.from([0, 1, 255, 2]));
  chmodSync(join(c.worktreeRoot, "a"), 0o755); unlinkSync(join(c.worktreeRoot, "delete"));
  const status = git(c.worktreeRoot, "status", "--porcelain");
  const exported = await exportDeliveryPatch(c);
  assert.match(exported.digest, /^[a-f0-9]{64}$/);
  const restored = join(root, "restored"); git(c.sourceRoot, "worktree", "add", "--detach", restored, exported.baseSha);
  git(restored, "apply", "--index", exported.artifact);
  assert.deepEqual(readFileSync(join(restored, "new")), Buffer.from([0, 1, 255, 2]));
  assert.equal(readFileSync(join(restored, "a"), "utf8"), "new\n");
  assert.equal(existsSync(join(restored, "delete")), false);
  assert.match(git(restored, "ls-files", "--stage", "a"), /^100755/);
  assert.equal(git(c.worktreeRoot, "status", "--porcelain"), status);
  assert.equal(git(c.sourceRoot, "status", "--porcelain"), "");
});

for (const reason of ["active lease", "active durable task", "active agent", "unknown state"]) test(`cleanup refuses ${reason}`, async t => {
  const { c } = fixture(t);
  c.activityBlockers = async () => [reason];
  await assert.rejects(cleanupDeliveryWorktree(c), new RegExp(reason));
  assert.ok(existsSync(c.worktreeRoot));
});

test("cleanup refuses undelivered commits and dirty files; path alias is rejected", async t => {
  const { c, root, commit } = fixture(t); commit();
  await assert.rejects(cleanupDeliveryWorktree(c), /not delivered/);
  writeFileSync(join(c.worktreeRoot, "untracked"), "keep");
  await assert.rejects(cleanupDeliveryWorktree(c), /undelivered/);
  const alias = join(root, "alias"); symlinkSync(c.sourceRoot, alias);
  await assert.rejects(previewDelivery({ ...c, sourceRoot: alias }), /canonical|outside allowed roots/);
});
