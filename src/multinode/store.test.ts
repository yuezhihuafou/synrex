import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteControlPlaneStore } from "./store.js";
import { openDatabase } from "../db/client.js";

function registration(alias?: string) {
  return {
    alias,
    platform: { os: "linux", arch: "x64" },
    capabilities: { toolMode: "codex" as const, features: ["workspace.checkout"], labels: {} },
  };
}

test("local node identity is stable across store reopen", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-node-store-"));
  const firstStore = new SqliteControlPlaneStore(stateDir);
  const first = firstStore.ensureLocalNode(registration("primary"));
  firstStore.close();

  const secondStore = new SqliteControlPlaneStore(stateDir);
  t.after(async () => {
    secondStore.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const second = secondStore.ensureLocalNode(registration("renamed"));
  assert.equal(second.id, first.id);
  assert.equal(second.alias, "renamed");
});

test("workspace and task routes retain node affinity", async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), "devspace-route-store-"));
  const store = new SqliteControlPlaneStore(stateDir);
  t.after(async () => {
    store.close();
    await rm(stateDir, { recursive: true, force: true });
  });
  const node = store.ensureLocalNode(registration());
  store.bindWorkspace({ workspaceId: "ws_global", nodeId: node.id, localWorkspaceId: "ws_local" });
  assert.deepEqual(store.resolveWorkspace("ws_global")?.nodeId, node.id);
  store.bindTask({
    taskId: "task_global",
    nodeId: node.id,
    workspaceId: "ws_global",
    localTaskId: "task_local",
    runId: "run_local",
  });
  assert.equal(store.resolveTask("task_global")?.localTaskId, "task_local");
});

test("recovery grants preserve original routes and cannot survive rebinding to a different local owner", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "synrex-recovery-grant-"));
  const store = new SqliteControlPlaneStore(dir);
  t.after(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  const node = store.ensureLocalNode(registration());
  const remote = store.registerRemoteNode({ ...registration(), id: "node_other" });
  for (const workspaceId of ["ws_a", "ws_b"]) store.bindWorkspace({ workspaceId, nodeId: node.id, localWorkspaceId: `${workspaceId}_local` });
  store.bindWorkspace({ workspaceId: "ws_wrong", nodeId: remote.id, localWorkspaceId: "ws_wrong_local" });
  store.bindTask({ taskId: "task_global", nodeId: node.id, workspaceId: "ws_a", localTaskId: "task_original" });
  assert.equal(store.canAccessTask("task_global", "ws_b", node.id), false);
  store.grantTaskWorkspace("task_global", "ws_b", node.id);
  assert.equal(store.canAccessTask("task_global", "ws_b", node.id), true);
  assert.equal(store.resolveTask("task_global")?.workspaceId, "ws_a");
  assert.throws(() => store.grantTaskWorkspace("task_global", "ws_wrong", remote.id), /node mismatch/);
  store.bindWorkspace({ workspaceId: "ws_b", nodeId: node.id, localWorkspaceId: "different_local_workspace" });
  assert.equal(store.canAccessTask("task_global", "ws_b", node.id), false);
  const db = openDatabase(dir);
  try {
    assert.equal((db.sqlite.prepare("select max(version) as v from devspace_schema_migrations").get() as { v: number }).v, 11,
      "additive recovery grants must not prevent older pinned builds from opening the database");
    assert.deepEqual(db.sqlite.pragma("foreign_key_check"), []);
  } finally { db.close(); }
});
