import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DesignCouncilRunner, anonymizeProposals, parseRound1Proposal } from "./design-council.js";
import { CodingWorkflowStore } from "./coding-workflows.js";
import Database from "better-sqlite3";
import type { AgentExecutionRequest, AgentExecutorPort } from "./workflow-runtime.js";

test("Fisher-Yates shuffles copies and exposes only anonymous proposal fields", () => {
  const proposals = ["codex", "claude", "antigravity"].map((target) => parseRound1Proposal(target, '{"rootCause":"cause","minimalPlan":"plan"}', 987));
  const bounds: number[] = [];
  const { anonymous, labelMap } = anonymizeProposals(proposals, (max) => { bounds.push(max); return 0; });
  assert.deepEqual(bounds, [3, 2]);
  assert.deepEqual(Object.values(labelMap), ["claude", "antigravity", "codex"]);
  assert.deepEqual(proposals.map((p) => p.target), ["codex", "claude", "antigravity"]);
  assert.doesNotMatch(JSON.stringify(anonymous), /codex|claude|antigravity|durationMs|rawText|target/);
});

test("debate persists live progress, keeps critique blind, and follows up atomically in isolated brainstorm cwd", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "council-debate-"));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "--allow-empty", "-m", "baseline"], { stdio: "ignore" });
  t.after(() => rm(dir, { recursive: true, force: true }));
  let release!: () => void;
  const slow = new Promise<void>((resolve) => { release = resolve; });
  const calls: AgentExecutionRequest[] = [];
  const runner = new DesignCouncilRunner({ stateDir: dir, randomInt: () => 0, agentExecutor: { async run(req) {
    calls.push(req);
    assert.equal(req.workspaceRoot, path.join(dir, "brainstorm-cwd"));
    assert.notEqual(req.workspaceRoot, process.cwd());
    assert.deepEqual(await readdir(req.workspaceRoot), []);
    assert.match(req.prompt, /ALL prose fields in Chinese/);
    assert.match(req.prompt, /no codebase to edit or inspect/);
    assert.match(req.prompt, /3-5 directly relevant files/);
    if (req.prompt.includes("Round 1 (BLIND")) {
      if (req.target === "claude") await slow;
      return { status: "completed", responseText: JSON.stringify({ rootCause: `原因 ${req.target}`, minimalPlan: "最小方案", planSteps: ["一", "二", "三"], risks: [] }) };
    }
    assert.doesNotMatch(req.prompt, /codex|claude|antigravity|durationMs|reviewerTarget|rawText/i);
    const saved = runner.listCouncils()[0]!;
    assert.equal(Object.keys(saved.labelMap).length, 2, "labels must be durable before critique/chair calls");
    assert.match(req.prompt, /Proposal A/);
    if (req.prompt.includes("Peer Critique")) return { status: "completed", responseText: '{"strongest":"优点","fatalFlaw":"缺点","ranking":["Proposal B","Proposal A"]}' };
    return { status: "completed", responseText: '{"summary":"简洁总结","recommendedWorker":"Proposal A","recommendedCritic":"Proposal B","unanimous":["共识"],"disagreements":["分歧"]}' };
  } } });
  t.after(() => runner.close());
  const record = runner.startCouncil({ workspaceRoot: "", scopeMode: "brainstorm", prompt: "讨论设计", participants: ["codex", "claude"], mode: "debate" });
  for (let i = 0; i < 100 && !runner.getCouncil(record.councilId)?.proposals.length; i++) await new Promise((r) => setTimeout(r, 5));
  const live = runner.getCouncil(record.councilId)!;
  assert.equal(live.status, "running");
  assert.equal(live.proposals.length, 1);
  assert.equal(live.proposals[0]?.target, "codex");
  assert.equal(live.workspaceRoot, "");
  release();
  await runner.waitForIdle();
  const ready = runner.getCouncil(record.councilId)!;
  assert.equal(ready.phase, "ready");
  assert.equal(ready.peerCritiques.length, 2);
  assert.equal(ready.contract?.recommendedWorker, "claude");
  assert.equal(ready.contract?.recommendedCritic, "codex");
  assert.deepEqual(ready.contract?.unanimous, ["共识"]);
  assert.throws(() => runner.followupCouncil(record.councilId, { steeringPrompt: "进一步", expectedRound: 2 }), /CONFLICT:/);
  const followup = runner.followupCouncil(record.councilId, { steeringPrompt: "进一步简化", expectedRound: 1 });
  assert.equal(followup.currentRound, 2);
  assert.equal(followup.rounds[0]?.contract?.summary, "简洁总结");
  assert.deepEqual(followup.proposals, []);
  assert.deepEqual(followup.labelMap, {});
  assert.throws(() => runner.followupCouncil(record.councilId, { steeringPrompt: "并发" }), /CONFLICT:/);
  await runner.waitForIdle();
  assert.equal(runner.getCouncil(record.councilId)?.currentRound, 2);
  assert.ok(calls.some((c) => c.prompt.includes("Prior contract summary: 简洁总结") && c.prompt.includes("进一步简化")));
});

test("single survivor skips chair; failed chair falls back; timeouts preserve partial results", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "council-partial-"));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "--allow-empty", "-m", "baseline"], { stdio: "ignore" });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls: AgentExecutionRequest[] = [];
  const runner = new DesignCouncilRunner({ stateDir: dir, roundTimeoutMs: 25, agentExecutor: { async run(req) {
    calls.push(req);
    if (req.target === "failed") throw new Error("offline");
    if (req.target === "hung") return new Promise(() => {});
    return { status: "completed", responseText: '{"rootCause":"cause","minimalPlan":"plan"}' };
  } } });
  t.after(() => runner.close());
  const single = runner.startCouncil({ workspaceRoot: path.join(dir, "repo"), prompt: "Fix", participants: ["ok", "hung"], chairTarget: "hung", mode: "debate" });
  await runner.waitForIdle();
  assert.equal(calls.length, 2);
  assert.match(runner.getCouncil(single.councilId)?.contract?.summary ?? "", /Only one participant.*skipped/);
  const multiple = runner.startCouncil({ workspaceRoot: path.join(dir, "repo"), prompt: "Fix", participants: ["ok", "other", "failed"], chairTarget: "failed" });
  await runner.waitForIdle();
  assert.equal(calls.at(-1)?.target, "ok");
  assert.equal(runner.getCouncil(multiple.councilId)?.status, "ready");
  const allFailed = runner.startCouncil({ workspaceRoot: path.join(dir, "repo"), prompt: "Fix", participants: ["failed", "hung"] });
  await runner.waitForIdle();
  assert.equal(runner.getCouncil(allFailed.councilId)?.phase, "failed");
  const cancelled = runner.startCouncil({ workspaceRoot: path.join(dir, "repo"), prompt: "Fix", participants: ["hung"] });
  runner.cancelCouncil(cancelled.councilId);
  await runner.waitForIdle();
  assert.equal(runner.getCouncil(cancelled.councilId)?.phase, "cancelled");
  assert.deepEqual(runner.getCouncil(cancelled.councilId)?.proposals, []);
});

test("additive council migration preserves V2.2 rows and atomic updates reject stale rounds", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "council-migrate-"));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "--allow-empty", "-m", "baseline"], { stdio: "ignore" });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const db = new Database(path.join(dir, "coding-workflows.sqlite"));
  db.exec(`CREATE TABLE coding_councils (council_id TEXT PRIMARY KEY, workspace_root TEXT, node_alias TEXT, prompt TEXT, mode TEXT, participants_json TEXT, chair_target TEXT, status TEXT, proposals_json TEXT, contract_json TEXT, dispatched_run_id TEXT, summary TEXT, error TEXT, created_at TEXT, updated_at TEXT, finished_at TEXT);
    INSERT INTO coding_councils (council_id, workspace_root, prompt, mode, status, created_at, updated_at) VALUES ('old', '/tmp', 'Old', 'full', 'ready', 'then', 'then');`);
  db.close();
  for (let i = 0; i < 2; i++) {
    const store = new CodingWorkflowStore(dir);
    try {
      const old = store.getCouncilById("old")!;
      assert.equal(old.scopeMode, "workspace");
      assert.equal(old.phase, "ready");
      assert.equal(old.currentRound, 1);
      assert.deepEqual(old.rounds, []);
      assert.deepEqual(old.peerCritiques, []);
      assert.equal(store.upsertCouncilProposal("old", 1, parseRound1Proposal("a", "a", 0)), undefined);
    } finally { store.close(); }
  }
  const store = new CodingWorkflowStore(dir);
  try {
    const next = store.beginCouncilFollowup("old", { steeringPrompt: "New", expectedRound: 1 });
    assert.equal(next.rounds.length, 1);
    assert.equal(store.upsertCouncilProposal("old", 1, parseRound1Proposal("stale", "stale", 0)), undefined);
    store.upsertCouncilProposal("old", 2, parseRound1Proposal("a", "a", 0));
    store.upsertCouncilProposal("old", 2, parseRound1Proposal("b", "b", 0));
    store.upsertCouncilProposal("old", 2, parseRound1Proposal("a", "updated", 0));
    assert.equal(store.getCouncilById("old")?.proposals.length, 2);
    assert.equal(store.getCouncilById("old")?.proposals.find((p) => p.target === "a")?.rootCause, "updated");
  } finally { store.close(); }
});

test("DesignCouncilRunner runs blind parallel read-only Round 1 and Chair Round 2 synthesis", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-council-full-"));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "--allow-empty", "-m", "baseline"], { stdio: "ignore" });
  t.after(() => rm(dir, { recursive: true, force: true }));

  const calls: AgentExecutionRequest[] = [];
  const executor: AgentExecutorPort = {
    async run(req) {
      calls.push(req);
      assert.equal(req.writeMode, "read_only", "Council must strictly enforce read_only mode");
      if (req.prompt.includes("Round 1 (BLIND")) {
        if (req.target === "codex") {
          return {
            status: "completed",
            responseText: JSON.stringify({
              rootCause: "Timeout lacks backoff jitter",
              minimalPlan: "Add capped jitter in router retry",
              allowedPaths: ["src/multinode/router.ts"],
              risks: ["May delay failover if cap too high"],
              verifyCommand: "pnpm test",
            }),
          };
        }
        return {
          status: "completed",
          responseText: JSON.stringify({
            rootCause: "Retry storms on transient 502",
            minimalPlan: "Add jitter + circuit breaker in router and store",
            allowedPaths: ["src/multinode/router.ts", "src/multinode/store.ts"],
            risks: ["Store schema churn"],
            verifyCommand: "pnpm test",
          }),
        };
      }
      return {
        status: "completed",
        responseText: JSON.stringify({
          title: "Bounded jitter retry in router",
          goal: "Add bounded jitter to router retry without modifying store schema",
          summary: "Chose Codex minimal router-only change to avoid store churn.",
          allowedPaths: ["src/multinode/router.ts"],
          maxDiffFiles: 2,
          maxDiffLines: 80,
          verifyCommand: "pnpm test",
          acceptanceCriteria: ["Router retries with bounded jitter", "Unit tests pass"],
          disagreements: ["Antigravity suggested touching store.ts; deferred to keep blast radius minimal."],
          recommendedWorker: "codex",
          recommendedCritic: "antigravity",
        }),
      };
    },
  };

  const runner = new DesignCouncilRunner({ stateDir: dir, agentExecutor: executor });
  t.after(() => runner.close());

  const started = runner.startCouncil({
    workspaceRoot: path.join(dir, "repo"),
    prompt: "Fix transient 502 retry storm",
    participants: ["codex", "antigravity"],
    mode: "full",
  });
  assert.match(started.councilId, /^cnc_[a-f0-9]{24}$/);
  await runner.waitForIdle();

  const done = runner.getCouncil(started.councilId)!;
  assert.equal(done.status, "ready");
  assert.equal(done.proposals.length, 2);
  assert.equal(calls.length, 3); // 2 blind R1 + 1 chair R2
  assert.deepEqual(done.contract?.allowedPaths, ["src/multinode/router.ts"]);
  assert.equal(done.contract?.maxDiffLines, 80);
  assert.equal(done.contract?.disagreements.length, 1);
  assert.equal(done.contract?.recommendedWorker, "codex");
  assert.equal(done.contract?.recommendedCritic, "antigravity");
});

test("DesignCouncilRunner fast mode skips Round 2 and surfaces path disagreements directly", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-council-fast-"));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@test", "commit", "--allow-empty", "-m", "baseline"], { stdio: "ignore" });
  t.after(() => rm(dir, { recursive: true, force: true }));

  let callCount = 0;
  const executor: AgentExecutorPort = {
    async run(req) {
      callCount += 1;
      assert.equal(req.writeMode, "read_only");
      return {
        status: "completed",
        responseText: JSON.stringify({
          rootCause: `Diagnosis by ${req.target}`,
          minimalPlan: `Plan by ${req.target}`,
          allowedPaths: req.target === "codex" ? ["src/a.ts"] : ["src/a.ts", "src/b.ts"],
          risks: [],
          verifyCommand: "pnpm test",
        }),
      };
    },
  };

  const runner = new DesignCouncilRunner({ stateDir: dir, agentExecutor: executor });
  t.after(() => runner.close());

  const started = runner.startCouncil({
    workspaceRoot: path.join(dir, "repo"),
    prompt: "Refactor helper",
    participants: ["codex", "claude"],
    mode: "fast",
  });
  await runner.waitForIdle();

  const done = runner.getCouncil(started.councilId)!;
  assert.equal(callCount, 2);
  assert.equal(done.status, "ready");
  assert.ok(done.contract?.disagreements.some((d) => d.includes("src/b.ts")));
  assert.deepEqual(done.contract?.allowedPaths, ["src/a.ts", "src/b.ts"]);
});

for (const initiallyDirty of [false, true]) test(`Council blocks content mutation (already dirty=${initiallyDirty})`, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), "council-integrity-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const repo = path.join(dir, "repo");
  mkdirSync(repo);
  execFileSync("git", ["init", repo], { stdio: "ignore" });
  writeFileSync(path.join(repo, "a.txt"), "baseline");
  execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@t", "commit", "-m", "base"], { stdio: "ignore" });
  if (initiallyDirty) writeFileSync(path.join(repo, "a.txt"), "dirty before");
  const runner = new DesignCouncilRunner({ stateDir: dir, agentExecutor: { async run() {
    writeFileSync(path.join(repo, "a.txt"), "second mutation");
    return { status: "completed", responseText: '{"minimalPlan":"check","rootCause":"cause"}' };
  } } });
  t.after(() => runner.close());
  const record = runner.startCouncil({ workspaceRoot: repo, prompt: "inspect", participants: ["worker"], mode: "fast" });
  await runner.waitForIdle();
  assert.equal(runner.getCouncil(record.councilId)?.status, "failed");
  assert.match(runner.getCouncil(record.councilId)?.error ?? "", /COUNCIL_WORKSPACE_CHANGED/);
});
