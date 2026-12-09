import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dispatchCouncil, contractDigest, freezeCouncilPreset } from "./workflow-dispatch.js";
import { resolveWorkflowPreset } from "./workflow-presets.js";
import type { ServerConfig } from "./config.js";
import type { CouncilRecord, WorkflowRunRecord } from "./coding-workflow-types.js";
import type { DesignCouncilRunner } from "./design-council.js";
import type { WorkflowRuntime, StartWorkflowRunInput } from "./workflow-runtime.js";

function fixture(t: { after(fn: () => void): void }) {
  const dir = mkdtempSync(join(tmpdir(), "wave1-dispatch-")), source = join(dir, "repo"), managed = join(dir, "worktrees");
  mkdirSync(source); mkdirSync(managed);
  const git = (...args: string[]) => execFileSync("git", ["-C", source, ...args], { stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q"); git("-c", "user.name=Test", "-c", "user.email=t@example.test", "commit", "--allow-empty", "-qm", "fixture");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const council: CouncilRecord = {
    councilId: "cnc_" + "a".repeat(24), workspaceRoot: source, scopeMode: "workspace", phase: "ready", currentRound: 1,
    locale: "en", labelMap: {}, peerCritiques: [], rounds: [], prompt: "Fix", mode: "fast", participants: ["codex", "claude"],
    status: "ready", proposals: [], createdAt: "", updatedAt: "",
    contract: { title: "Fix", goal: "Fix", summary: "Frozen", allowedPaths: ["a.ts"], maxDiffFiles: 2, maxDiffLines: 50, acceptanceCriteria: ["Check"], disagreements: [], verifyCommand: "true" },
  };
  let starts = 0, opens = 0, started: StartWorkflowRunInput | undefined;
  let run: WorkflowRunRecord;
  const config = { stateDir: join(dir, "state"), publicBaseUrl: "https://owner.test", allowedRoots: [source], worktreeRoot: managed } as ServerConfig;
  const runner = { getCouncil: () => council, markDispatched: (_: string, id: string) => { council.status = "dispatched"; council.dispatchedRunId = id; return council; } } as unknown as DesignCouncilRunner;
  const runtime = { startRun: (input: StartWorkflowRunInput) => { starts++; started = input; run = { ...input, runId: "wfr_" + "b".repeat(24) } as WorkflowRunRecord; return run; }, getRunStatus: () => ({ run }) } as unknown as WorkflowRuntime;
  const openWorkspace = async () => { opens++; const root = join(managed, "worker"); git("worktree", "add", "--detach", root, "HEAD"); return { id: "ws_worker", root }; };
  return { config, councilRunner: runner, runtime, councilId: council.councilId, openWorkspace, council,
    counts: () => ({ starts, opens }), started: () => started };
}

test("shared dispatch creates one isolated worker and returns the same receipt on repeats", async t => {
  const f = fixture(t);
  const first = await dispatchCouncil({ ...f, options: { expectedRound: 1, contractDigest: contractDigest(f.council.contract!) } });
  const second = await dispatchCouncil(f);
  assert.equal(first.runId, second.runId);
  assert.equal(first.workspaceId, "ws_worker");
  assert.equal(first.consoleUrl, "https://owner.test/console?run=" + first.runId);
  assert.deepEqual(f.counts(), { starts: 1, opens: 1 });
  assert.equal(f.started()?.steps.at(-1)?.governanceTier, "L2");
});

test("dispatch rejects stale contracts, brainstorm without binding, and weakened gates before writes", async t => {
  const f = fixture(t);
  for (const options of [{ expectedRound: 9 }, { contractDigest: "0".repeat(64) }, { requireApproval: false }, { isolatedWorktree: false }]) await assert.rejects(dispatchCouncil({ ...f, options }));
  f.council.workspaceRoot = ""; f.council.scopeMode = "brainstorm";
  await assert.rejects(dispatchCouncil(f), /workspaceRoot/);
  await assert.rejects(dispatchCouncil({ ...f, options: { workspaceRoot: "/etc" } }));
  assert.deepEqual(f.counts(), { starts: 0, opens: 0 });
});

test("worktree failure never falls back and interrupted intents cannot replay", async t => {
  const f = fixture(t);
  await assert.rejects(dispatchCouncil({ ...f, openWorkspace: async () => { throw Error("Git failed"); } }), /Git failed/);
  await assert.rejects(dispatchCouncil(f), /DISPATCH_OUTCOME_UNKNOWN/);
  assert.deepEqual(f.counts(), { starts: 0, opens: 0 });
});

test("concurrent dispatch refuses an uncertain launch and frozen strict preset survives config drift", async t => {
  const f = fixture(t);
  freezeCouncilPreset(f.config.stateDir, f.councilId, resolveWorkflowPreset("vibe-strict")!);
  f.config.workflows = { defaultPreset: "vibe-fast" };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = dispatchCouncil({ ...f, openWorkspace: async () => { await gate; return f.openWorkspace(); } });
  await assert.rejects(dispatchCouncil(f), /DISPATCH_OUTCOME_UNKNOWN/);
  release(); await first;
  assert.equal(f.started()?.guardrails?.sandboxProfile, "bwrap-workspace-write");
  assert.equal(f.started()?.budget?.maxReworkRounds, 2);
  assert.deepEqual(f.counts(), { starts: 1, opens: 1 });
});
