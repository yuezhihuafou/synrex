import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import { createReviewCheckpointManager, deleteWorkspaceReviewRefs, readReviewRef } from "./review-checkpoints.js";

const execFileAsync = promisify(execFile);

test("unmarked review refs survive restart and later reviews without advancing the baseline", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  const workspaceId = "ws_unmarked";
  await manager.initializeWorkspace({ workspaceId, root });
  await manager.initializeWorkspace({ workspaceId: "ws_other", root });
  const baseline = await gitOutput(root, ["rev-parse", `refs/devspace/review/${workspaceId}/baseline`]);
  await writeFile(join(root, "README.md"), `first unmarked\n${"large patch\n".repeat(12000)}`);
  const first = await manager.reviewChanges({ workspaceId, root, markReviewed: false });
  assert.ok(Buffer.byteLength(first.patch) > 96 * 1024);
  assert.equal(await gitOutput(root, ["rev-parse", `refs/devspace/review/${workspaceId}/baseline`]), baseline);
  assert.equal((await manager.reviewByRef({ workspaceId, root, reviewRef: first.reviewRef })).patch, first.patch);
  await writeFile(join(root, "README.md"), "later accepted\n");
  await manager.reviewChanges({ workspaceId, root });
  const restarted = createReviewCheckpointManager();
  assert.equal((await restarted.reviewByRef({ workspaceId, root, reviewRef: first.reviewRef })).patch, first.patch);
  assert.equal((await readReviewRef(root, first.reviewRef)).patch, first.patch);
  await assert.rejects(restarted.reviewByRef({ workspaceId: "ws_other", root, reviewRef: first.reviewRef }), /Unknown review reference/);
  await deleteWorkspaceReviewRefs(root, workspaceId);
  assert.equal(await gitOutput(root, ["for-each-ref", "--format=%(refname)", `refs/devspace/review/${workspaceId}/`]), "");
  assert.ok(await gitOutput(root, ["rev-parse", "refs/devspace/review/ws_other/open"]));
  await assert.rejects(readReviewRef(root, first.reviewRef), /Unknown Synrex review reference/);
});

test("a clean workspace reports no changes from the last-shown checkpoint", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  await manager.initializeWorkspace({ workspaceId: "ws_clean", root });
  const clean = await manager.reviewChanges({ workspaceId: "ws_clean", root });

  assert.equal(clean.summary.files, 0);
  assert.equal(clean.patch, "");
});

test("initialization reports whether aggregate review is available", async (t) => {
  const gitRoot = await committedRepository(t);
  const plainRoot = await mkdtemp(join(tmpdir(), "devspace-review-plain-test-"));
  t.after(() => rm(plainRoot, { recursive: true, force: true }));
  const manager = createReviewCheckpointManager();

  assert.deepEqual(
    await manager.initializeWorkspace({ workspaceId: "ws_git", root: gitRoot }),
    { available: true },
  );
  const unavailable = await manager.initializeWorkspace({
    workspaceId: "ws_plain",
    root: plainRoot,
  });
  assert.equal(unavailable.available, false);
  if (!unavailable.available) assert.match(unavailable.reason, /git repository/i);
});

test("review excludes unborn nested repositories without changing the user's index", async (t) => {
  const root = await committedRepository(t);
  const nestedPath = "experiments/[empty]\nrepo";
  const nested = join(root, nestedPath);
  await mkdir(nested, { recursive: true });
  await git(nested, ["init"]);
  await writeFile(join(nested, "private-to-nested.txt"), "nested work\n");
  await writeFile(join(root, "README.md"), "staged\n");
  await git(root, ["add", "README.md"]);
  await writeFile(join(root, "README.md"), "unstaged\n");
  const indexBefore = await readFile(join(root, ".git", "index"));

  const manager = createReviewCheckpointManager();
  const opened = await manager.initializeWorkspace({ workspaceId: "ws_nested", root });
  assert.equal(opened.available, true, JSON.stringify(opened));
  assert.deepEqual(await readFile(join(root, ".git", "index")), indexBefore);

  await writeFile(join(root, "README.md"), "reviewed change\n");
  await writeFile(join(root, "experiments", "ordinary.txt"), "ordinary untracked work\n");
  const review = await manager.reviewChanges({ workspaceId: "ws_nested", root });
  assert.deepEqual(review.files.map((file) => file.path).sort(), ["README.md", "experiments/ordinary.txt"]);
  assert.match(review.patch, /reviewed change/);
  assert.doesNotMatch(review.patch, /nested work/);
  assert.match(review.result, /nested.*without.*HEAD/i);
  assert.deepEqual(await readFile(join(root, ".git", "index")), indexBefore);
  assert.equal(await gitOutput(root, ["show", ":README.md"]), "staged");
  assert.equal(await readFile(join(nested, "private-to-nested.txt"), "utf8"), "nested work\n");

  const restored = await createReviewCheckpointManager().reviewByRef({
    workspaceId: "ws_nested", root, reviewRef: review.reviewRef,
  });
  assert.equal(restored.result, review.result, "historical reviews retain their scope warning");
});

test("review preserves committed nested repository gitlinks alongside unborn repositories", async (t) => {
  const root = await committedRepository(t);
  const nested = join(root, "committed-nested");
  await mkdir(nested);
  await git(nested, ["init"]);
  await git(nested, ["config", "user.email", "devspace@example.com"]);
  await git(nested, ["config", "user.name", "DevSpace Test"]);
  await writeFile(join(nested, "file.txt"), "first\n");
  await git(nested, ["add", "."]);
  await git(nested, ["commit", "-m", "Nested initial commit"]);
  const unborn = join(root, "unborn");
  await mkdir(unborn);
  await git(unborn, ["init"]);
  const manager = createReviewCheckpointManager();
  assert.equal((await manager.initializeWorkspace({ workspaceId: "ws_gitlinks", root })).available, true);

  await writeFile(join(nested, "file.txt"), "second\n");
  await git(nested, ["commit", "-am", "Nested second commit"]);
  const head = await gitOutput(nested, ["rev-parse", "HEAD"]);
  const review = await manager.reviewChanges({ workspaceId: "ws_gitlinks", root });
  assert.deepEqual(review.files.map((file) => file.path), ["committed-nested"]);
  assert.match(review.patch, new RegExp(`Subproject commit ${head}`));
});

test("show_changes reports and advances the last-shown checkpoint", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_incremental", root });

  await writeFile(join(root, "README.md"), "hello\nworld\n");
  await writeFile(join(root, "new.txt"), "new\n");

  const unreviewed = await manager.reviewChanges({
    workspaceId: "ws_incremental",
    root,
    markReviewed: false,
  });
  assert.deepEqual(unreviewed.files.map((file) => file.path).sort(), ["README.md", "new.txt"]);
  assert.equal(unreviewed.summary.additions, 2);
  assert.match(unreviewed.patch, /world/);

  const markedReviewed = await manager.reviewChanges({
    workspaceId: "ws_incremental",
    root,
    markReviewed: true,
  });
  assert.equal(markedReviewed.summary.files, 2);
  assert.match(markedReviewed.reviewRef, /^[0-9a-f]{40,64}$/);

  const restored = await manager.reviewByRef({
    workspaceId: "ws_incremental",
    root,
    reviewRef: markedReviewed.reviewRef,
  });
  assert.deepEqual(restored.summary, markedReviewed.summary);
  assert.deepEqual(restored.files, markedReviewed.files);
  assert.equal(restored.patch, markedReviewed.patch);

  const afterReviewed = await manager.reviewChanges({ workspaceId: "ws_incremental", root });
  assert.equal(afterReviewed.summary.files, 0);
  assert.equal(afterReviewed.patch, "");
});

test("subdirectory reviews snapshot only their workspace and keep paths relative to it", async (t) => {
  const repository = await committedRepository(t);
  const root = join(repository, "approved[1]");
  await mkdir(root);
  await writeFile(join(root, "owned.txt"), "owned\n");
  await git(repository, ["add", "."]);
  await git(repository, ["commit", "-m", "Add subproject"]);
  const manager = createReviewCheckpointManager();
  assert.equal((await manager.initializeWorkspace({ workspaceId: "ws_subdir", root })).available, true);
  await writeFile(join(root, "owned.txt"), "authorized edit\n");
  await writeFile(join(repository, "outside.txt"), "OUTSIDE_NEW_CONTENT\n");
  await writeFile(join(repository, "README.md"), "OUTSIDE_COMMITTED_CONTENT\n");
  await git(repository, ["add", "README.md"]);
  await git(repository, ["commit", "-m", "Independent parent work"]);
  const indexBefore = await readFile(join(repository, ".git", "index"));
  const review = await manager.reviewChanges({ workspaceId: "ws_subdir", root });
  assert.deepEqual(review.files.map((file) => file.path), ["owned.txt"]);
  assert.match(review.patch, /authorized edit/);
  assert.doesNotMatch(review.patch, /OUTSIDE|outside\.txt|README\.md/);
  assert.equal(await gitOutput(repository, ["show", `${review.reviewRef}:README.md`]), "hello",
    "a new parent commit must not import sibling content into the review snapshot");
  await assert.rejects(() => gitOutput(repository, ["show", `${review.reviewRef}:outside.txt`]));
  assert.deepEqual(await readFile(join(repository, ".git", "index")), indexBefore);
  const restored = await createReviewCheckpointManager().reviewByRef({ workspaceId: "ws_subdir", root, reviewRef: review.reviewRef });
  assert.equal(restored.patch, review.patch);
});

test("historical review retrieval filters legacy whole-repository snapshots to the requested subdirectory", async (t) => {
  const repository = await committedRepository(t);
  const root = join(repository, "approved");
  await mkdir(root);
  await writeFile(join(root, "owned.txt"), "owned\n");
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_legacy", root: repository });
  await writeFile(join(root, "owned.txt"), "inside\n");
  await writeFile(join(repository, "outside.txt"), "OUTSIDE_LEGACY_CONTENT\n");
  const review = await manager.reviewChanges({ workspaceId: "ws_legacy", root: repository });
  assert.match(review.patch, /OUTSIDE_LEGACY_CONTENT/);
  const restored = await readReviewRef(root, review.reviewRef);
  assert.deepEqual(restored.files.map((file) => file.path), ["owned.txt"]);
  assert.match(restored.patch, /inside/);
  assert.doesNotMatch(restored.patch, /OUTSIDE|outside\.txt/);
});

test("review snapshots honor new ignore rules without treating earlier untracked files as user-tracked", async (t) => {
  for (const subdirectory of ["", "approved"]) {
    const repository = await committedRepository(t);
    const root = subdirectory ? join(repository, subdirectory) : repository;
    await mkdir(root, { recursive: true });
    await writeFile(join(root, "temporary.txt"), "initial untracked\n");
    const manager = createReviewCheckpointManager();
    await manager.initializeWorkspace({ workspaceId: "ws_ignored", root });
    await writeFile(join(root, ".gitignore"), "temporary.txt\n");
    await writeFile(join(root, "temporary.txt"), "NEW_IGNORED_CONTENT\n");
    const review = await manager.reviewChanges({ workspaceId: "ws_ignored", root });
    assert.doesNotMatch(review.patch, /NEW_IGNORED_CONTENT/);
    await assert.rejects(() => gitOutput(repository, ["show", `${review.reviewRef}:${subdirectory ? `${subdirectory}/` : ""}temporary.txt`]));
  }
});

test("historical review refs survive later reviews and manager restarts", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_history", root });

  await writeFile(join(root, "README.md"), "hello\nfirst\n");
  const first = await manager.reviewChanges({ workspaceId: "ws_history", root });

  await writeFile(join(root, "README.md"), "hello\nfirst\nsecond\n");
  const second = await manager.reviewChanges({ workspaceId: "ws_history", root });
  assert.notEqual(first.reviewRef, second.reviewRef);

  const restarted = createReviewCheckpointManager();
  const restoredFirst = await restarted.reviewByRef({
    workspaceId: "ws_history",
    root,
    reviewRef: first.reviewRef,
  });
  assert.deepEqual(restoredFirst.summary, first.summary);
  assert.equal(restoredFirst.patch, first.patch);
  assert.match(restoredFirst.patch, /\+first/);
  assert.doesNotMatch(restoredFirst.patch, /\+second/);
});

test("review refs are scoped to the workspace review history", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_scoped", root });

  const head = await gitOutput(root, ["rev-parse", "HEAD"]);
  await assert.rejects(
    () => manager.reviewByRef({ workspaceId: "ws_scoped", root, reviewRef: head }),
    /Unknown review reference/,
  );
  await assert.rejects(
    () => readReviewRef(root, head),
    /Unknown Synrex review reference/,
  );
});

test("review checkpoints survive a manager restart", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_restart", root });

  await writeFile(join(root, "README.md"), "hello\nworld\n");
  await manager.reviewChanges({ workspaceId: "ws_restart", root, markReviewed: true });

  const restartedManager = createReviewCheckpointManager();
  await restartedManager.initializeWorkspace({ workspaceId: "ws_restart", root });
  await writeFile(join(root, "later.txt"), "after restart\n");

  const afterRestart = await restartedManager.reviewChanges({
    workspaceId: "ws_restart",
    root,
    markReviewed: false,
  });
  assert.deepEqual(afterRestart.files.map((file) => file.path), ["later.txt"]);
  assert.match(afterRestart.patch, /after restart/);
  assert.doesNotMatch(afterRestart.patch, /world/);
});

test("concurrent initialization produces one usable checkpoint state", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  const [, concurrentReview] = await Promise.all([
    manager.initializeWorkspace({ workspaceId: "ws_concurrent", root }),
    manager.reviewChanges({ workspaceId: "ws_concurrent", root, markReviewed: false }),
  ]);
  assert.equal(concurrentReview.summary.files, 0);

  await writeFile(join(root, "later.txt"), "visible after initialization\n");
  const afterInitialization = await manager.reviewChanges({
    workspaceId: "ws_concurrent",
    root,
    markReviewed: false,
  });
  assert.deepEqual(afterInitialization.files.map((file) => file.path), ["later.txt"]);
});

test("a missing last-shown checkpoint falls back after restart and can be re-established", async (t) => {
  const root = await committedRepository(t);
  const manager = createReviewCheckpointManager();
  await manager.initializeWorkspace({ workspaceId: "ws_missing_baseline", root });

  await writeFile(join(root, "README.md"), "hello\nchanged\n");
  await deleteReviewRef(root, "ws_missing_baseline", "baseline");

  const restartedManager = createReviewCheckpointManager();
  await restartedManager.initializeWorkspace({ workspaceId: "ws_missing_baseline", root });

  const fallback = await restartedManager.reviewChanges({
    workspaceId: "ws_missing_baseline",
    root,
    markReviewed: false,
  });
  assert.equal(fallback.summary.files, 1);
  assert.match(fallback.patch, /changed/);

  const reestablished = await restartedManager.reviewChanges({
    workspaceId: "ws_missing_baseline",
    root,
    markReviewed: true,
  });
  assert.equal(reestablished.summary.files, 1);

  const afterReestablished = await restartedManager.reviewChanges({
    workspaceId: "ws_missing_baseline",
    root,
    markReviewed: false,
  });
  assert.equal(afterReestablished.summary.files, 0);
});

test("a checkpoint workspace rejects a different root without changing its state", async (t) => {
  const root = await committedRepository(t);
  const otherRoot = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  await manager.initializeWorkspace({ workspaceId: "ws_root_mismatch", root });

  await assert.rejects(
    () => manager.reviewChanges({
      workspaceId: "ws_root_mismatch",
      root: otherRoot,
      markReviewed: false,
    }),
    /workspace root mismatch/,
  );

  await writeFile(join(root, "only-first-root.txt"), "first root\n");
  const review = await manager.reviewChanges({
    workspaceId: "ws_root_mismatch",
    root,
    markReviewed: false,
  });
  assert.deepEqual(review.files.map((file) => file.path), ["only-first-root.txt"]);
});

test("a concurrent review rejects a different root after initialization", async (t) => {
  const root = await committedRepository(t);
  const otherRoot = await committedRepository(t);
  const manager = createReviewCheckpointManager();

  const [initialization, review] = await Promise.allSettled([
    manager.initializeWorkspace({ workspaceId: "ws_concurrent_root_mismatch", root }),
    manager.reviewChanges({
      workspaceId: "ws_concurrent_root_mismatch",
      root: otherRoot,
      markReviewed: false,
    }),
  ]);

  assert.equal(initialization.status, "fulfilled");
  assert.equal(review.status, "rejected");
  if (review.status === "rejected") {
    assert.match(String(review.reason), /workspace root mismatch/);
  }
});

test("an unborn repository becomes reviewable after its first commit", async (t) => {
  const root = await unbornRepository(t);
  const manager = createReviewCheckpointManager();

  await manager.initializeWorkspace({ workspaceId: "ws_unborn", root });
  await assert.rejects(
    () => manager.reviewChanges({ workspaceId: "ws_unborn", root }),
    /repository has no HEAD commit/,
  );

  await writeFile(join(root, "README.md"), "first commit\n");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "Initial commit"]);

  const afterFirstCommit = await manager.reviewChanges({
    workspaceId: "ws_unborn",
    root,
    markReviewed: false,
  });
  assert.equal(afterFirstCommit.summary.files, 0);
  assert.equal(afterFirstCommit.patch, "");
});

async function committedRepository(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "devspace-review-checkpoints-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "devspace@example.com"]);
  await git(root, ["config", "user.name", "DevSpace Test"]);
  await writeFile(join(root, "README.md"), "hello\n");
  await git(root, ["add", "README.md"]);
  await git(root, ["commit", "-m", "Initial commit"]);
  return root;
}

async function unbornRepository(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "devspace-review-unborn-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "devspace@example.com"]);
  await git(root, ["config", "user.name", "DevSpace Test"]);
  return root;
}

async function deleteReviewRef(
  root: string,
  workspaceId: string,
  checkpoint: "open" | "baseline",
): Promise<void> {
  await git(root, ["update-ref", "-d", `refs/devspace/review/${workspaceId}/${checkpoint}`]);
}

async function git(cwd: string, args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

async function gitOutput(cwd: string, args: string[]): Promise<string> {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}
