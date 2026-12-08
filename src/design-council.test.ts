import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DesignCouncilRunner } from "./design-council.js";
import type { AgentExecutionRequest, AgentExecutorPort } from "./workflow-runtime.js";

test("DesignCouncilRunner runs blind parallel read-only Round 1 and Chair Round 2 synthesis", async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "synrex-council-full-"));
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
    workspaceRoot: dir,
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
    workspaceRoot: dir,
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
