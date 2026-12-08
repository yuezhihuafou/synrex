import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertCanonicalAllowedPath, isPathInsideRoot } from "../roots.js";
import { withWorkspaceLifecycleLock } from "../workspace-lifecycle-lock.js";

/** Trusted binding supplied by the composition boundary, never from HTTP paths. */
export interface DeliveryContext {
  stateDir: string;
  runId: string;
  workspaceId: string;
  sourceRoot: string;
  worktreeRoot: string;
  managedRoot: string;
  allowedRoots: readonly string[];
  targetRef: string;
  verificationFingerprint: string;
  approved: boolean;
  /** Unknown activity must be returned as a blocker, never as an empty list. */
  activityBlockers: () => Promise<string[]>;
  markCleaned?: () => void;
  claimCleanup?: () => () => void;
}

export interface DeliveryBinding {
  tier: "L2";
  runId: string;
  workspaceId: string;
  sourceRoot: string;
  targetRef: string;
  expectedTargetSha: string;
  candidateDigest: string;
  verificationFingerprint: string;
}

function git(root: string, args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", root, ...args], {
    encoding: "utf8", timeout: 30_000, maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
}
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

function validate(c: DeliveryContext) {
  const source = assertCanonicalAllowedPath(c.sourceRoot, [...c.allowedRoots]);
  const worktree = assertCanonicalAllowedPath(c.worktreeRoot, [c.managedRoot]);
  if (source !== c.sourceRoot || worktree !== c.worktreeRoot || source === worktree
    || realpathSync(c.managedRoot) === worktree || !isPathInsideRoot(worktree, realpathSync(c.managedRoot))) throw Error("Non-isolated or noncanonical delivery paths");
  if (!lstatSync(join(worktree, ".git")).isFile() || lstatSync(join(worktree, ".git")).isSymbolicLink()) throw Error("Not a linked worktree");
  const common = (root: string) => realpathSync(git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim());
  if (common(source) !== common(worktree)) throw Error("Git common directory mismatch");
  const registered = git(source, ["worktree", "list", "--porcelain", "-z"]).split("\0");
  if (!registered.includes(`worktree ${worktree}`) || !registered.includes(`worktree ${source}`)) throw Error("Unregistered worktree/source relationship");
  if (git(source, ["rev-parse", "--show-toplevel"]).trim() !== source || git(worktree, ["rev-parse", "--show-toplevel"]).trim() !== worktree) throw Error("Repository root mismatch");
  if (!c.targetRef.startsWith("refs/heads/") || git(source, ["symbolic-ref", "HEAD"]).trim() !== c.targetRef) throw Error("Target must be the source checkout's current branch");
}

/** Alternate object storage keeps even temporary blobs out of the source repository. */
function snapshot(c: DeliveryContext, base: string) {
  const temp = mkdtempSync(join(tmpdir(), "synrex-delivery-"));
  try {
    mkdirSync(join(temp, "objects"));
    const objects = resolve(c.worktreeRoot, git(c.worktreeRoot, ["rev-parse", "--git-path", "objects"]).trim());
    const env = { GIT_INDEX_FILE: join(temp, "index"), GIT_OBJECT_DIRECTORY: join(temp, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    git(c.worktreeRoot, ["read-tree", "HEAD"], env);
    git(c.worktreeRoot, ["add", "--all", "--", "."], env);
    const tree = git(c.worktreeRoot, ["write-tree"], env).trim();
    const patch = git(c.worktreeRoot, ["diff", "--binary", "--full-index", "--no-ext-diff", "--no-textconv", base, tree, "--"], env);
    const writes = git(c.worktreeRoot, ["diff", "--name-only", "--no-renames", "--diff-filter=ACMT", "-z", base, tree, "--"], env).split("\0").filter(Boolean);
    return { tree, patch, writes, candidateDigest: sha256(`${git(c.worktreeRoot, ["rev-parse", "HEAD"]).trim()}\n${tree}`) };
  } finally { rmSync(temp, { recursive: true, force: true }); }
}

function targetDirt(c: DeliveryContext, writes: string[]): string[] {
  const reasons: string[] = [];
  if (git(c.sourceRoot, ["status", "--porcelain=v1", "--untracked-files=all"]).trim()) reasons.push("Target has index, tracked or untracked changes");
  const ignored = git(c.sourceRoot, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]).split("\0").filter(Boolean);
  if (ignored.some(file => writes.some(write => file === write || file.startsWith(write + "/") || write.startsWith(file + "/")))) {
    reasons.push("Target ignored files obstruct candidate writes");
  }
  return reasons;
}

export async function previewDelivery(c: DeliveryContext) {
  validate(c);
  const cleanupBlockers = [...await c.activityBlockers()];
  validate(c);
  const targetHeadSha = git(c.sourceRoot, ["rev-parse", c.targetRef]).trim();
  const worktreeHeadSha = git(c.worktreeRoot, ["rev-parse", "HEAD"]).trim();
  const candidate = snapshot(c, targetHeadSha);
  const dirtyReasons = targetDirt(c, candidate.writes);
  let fastForwardPossible = false;
  try { git(c.sourceRoot, ["merge-base", "--is-ancestor", targetHeadSha, worktreeHeadSha]); fastForwardPossible = true; } catch { /* divergence fails closed */ }
  if (git(c.worktreeRoot, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored"]).trim()) cleanupBlockers.push("Worktree contains undelivered or ignored changes");
  try { git(c.sourceRoot, ["merge-base", "--is-ancestor", worktreeHeadSha, targetHeadSha]); } catch { cleanupBlockers.push("Worktree commits are not delivered to target"); }
  return { sourceRoot: c.sourceRoot, worktreeRoot: c.worktreeRoot, targetRef: c.targetRef,
    targetHeadSha, worktreeHeadSha, candidateDigest: candidate.candidateDigest, fastForwardPossible,
    targetDirty: dirtyReasons.length > 0, dirtyReasons, cleanupBlockers,
    verificationFingerprint: c.verificationFingerprint };
}

export async function exportDeliveryPatch(c: DeliveryContext) {
  return withWorkspaceLifecycleLock(c.stateDir, async () => {
    const view = await previewDelivery(c);
    const candidate = snapshot(c, view.targetHeadSha);
    if (candidate.candidateDigest !== view.candidateDigest) throw Error("Candidate changed during export");
    if (!candidate.patch.trim()) throw Error("Delivery patch is empty");
    const digest = sha256(candidate.patch);
    const dir = join(c.stateDir, "delivery-patches");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const artifact = join(dir, `${digest}.patch`);
    writeFileSync(artifact, candidate.patch, { mode: 0o600 });
    return { artifact, digest, baseSha: view.targetHeadSha, candidateDigest: view.candidateDigest };
  });
}

interface DeliveryOp { opId: string; binding: DeliveryBinding; expectedSha: string; resultSha: string; status: "pending" | "completed"; }

export async function mergeDelivery(c: DeliveryContext, binding: DeliveryBinding) {
  return withWorkspaceLifecycleLock(c.stateDir, async () => {
    if (!c.approved || binding?.tier !== "L2") throw Error("Completed, currently verified workflow and explicit L2 approval required");
    for (const key of ["runId", "workspaceId", "sourceRoot", "targetRef", "verificationFingerprint"] as const) {
      if (!c[key] || binding[key] !== c[key]) throw Error(`L2 binding mismatch: ${key}`);
    }
    const view = await previewDelivery(c);
    if (binding.candidateDigest !== view.candidateDigest) throw Error("Candidate digest drift");
    const dir = join(c.stateDir, "delivery");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "ops.json");
    const ops: DeliveryOp[] = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
    if (!Array.isArray(ops)) throw Error("Invalid delivery ledger");
    const opId = sha256(JSON.stringify([binding.runId, binding.workspaceId, binding.sourceRoot, binding.targetRef, binding.expectedTargetSha, binding.candidateDigest, binding.verificationFingerprint]));
    const prior = ops.find(op => op.opId === opId);
    const save = () => {
      const temp = join(dir, `ops.${randomUUID()}.tmp`);
      writeFileSync(temp, JSON.stringify(ops, null, 2), { mode: 0o600 });
      renameSync(temp, file);
    };
    if (prior) {
      if (prior.resultSha !== view.targetHeadSha || view.targetDirty) throw Error("Previous delivery outcome needs reconciliation; refusing replay");
      prior.status = "completed"; save(); return prior;
    }
    if (binding.expectedTargetSha !== view.targetHeadSha) throw Error("Target SHA drift");
    if (view.targetDirty) throw Error(view.dirtyReasons.join("; "));
    if ((await c.activityBlockers()).length) throw Error("Active or unknown execution blocks delivery");
    if (!view.fastForwardPossible) throw Error("Diverged history: only fast-forward delivery is supported");
    if (git(c.worktreeRoot, ["status", "--porcelain=v1", "--untracked-files=all"]).trim()) throw Error("Candidate has uncommitted changes; export a patch instead");
    const final = await previewDelivery(c);
    if (final.targetHeadSha !== view.targetHeadSha || final.candidateDigest !== view.candidateDigest || final.targetDirty) throw Error("Delivery changed during verification");
    if ((await c.activityBlockers()).length) throw Error("Execution became active during verification");
    validate(c);
    const latest = snapshot(c, view.targetHeadSha);
    if (git(c.sourceRoot, ["rev-parse", c.targetRef]).trim() !== view.targetHeadSha
      || latest.candidateDigest !== view.candidateDigest
      || targetDirt(c, latest.writes).length) throw Error("Delivery drift before merge");
    const op: DeliveryOp = { opId, binding, expectedSha: view.targetHeadSha, resultSha: view.worktreeHeadSha, status: "pending" };
    ops.push(op); save(); // A crash may only reconcile, never replay an uncertain merge.
    git(c.sourceRoot, ["-c", "merge.autoStash=false", "merge", "--ff-only", "--no-edit", "--no-overwrite-ignore", view.worktreeHeadSha]);
    if (git(c.sourceRoot, ["rev-parse", "HEAD"]).trim() !== op.resultSha) throw Error("Unexpected merge outcome");
    op.status = "completed"; save(); return op;
  });
}

export async function cleanupDeliveryWorktree(c: DeliveryContext) {
  return withWorkspaceLifecycleLock(c.stateDir, async () => {
    const view = await previewDelivery(c);
    if (view.cleanupBlockers.length) throw Error(view.cleanupBlockers.join("; "));
    const release = c.claimCleanup?.();
    try {
      // No force, reset, stash or bulk deletion. Git independently checks dirt/locks.
      git(c.sourceRoot, ["worktree", "remove", "--", c.worktreeRoot]);
      c.markCleaned?.();
      return { cleaned: true, worktreeRoot: c.worktreeRoot };
    } finally { release?.(); }
  });
}
