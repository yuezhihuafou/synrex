import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ServerConfig } from "./config.js";
import type { DesignCouncilRunner } from "./design-council.js";
import { isManagedIsolatedWorktree, type WorkflowRuntime } from "./workflow-runtime.js";
import { assertCanonicalAllowedPath } from "./roots.js";
import { workflowConsoleUrl } from "./workflow-console-links.js";
import type { ExecutionContract, WorkflowStepSpec, WorkflowRunBudget, WorkflowRunGuardrails } from "./coding-workflow-types.js";
import { composePresetRun, resolveWorkflowPreset, type WorkflowPreset, type WorkflowPresetName } from "./workflow-presets.js";

interface FrozenRunOptions {
  steps?: WorkflowStepSpec[];
  budget?: Partial<WorkflowRunBudget>;
  guardrails?: Partial<WorkflowRunGuardrails>;
}
export function freezeCouncilPreset(stateDir: string, councilId: string, preset: WorkflowPreset, runOptions?: FrozenRunOptions) {
  if (!/^cnc_[a-f0-9]{24}$/.test(councilId)) throw Error("Invalid council ID");
  const dir = join(stateDir, "council-presets");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, councilId + ".json"), JSON.stringify({ ...preset, runOptions }), { flag: "wx", mode: 0o600 });
}

function frozenCouncilPreset(stateDir: string, councilId: string): (WorkflowPreset & { runOptions?: FrozenRunOptions }) | undefined {
  try { return JSON.parse(readFileSync(join(stateDir, "council-presets", councilId + ".json"), "utf8")) as WorkflowPreset & { runOptions?: FrozenRunOptions }; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}

export const contractDigest = (contract: ExecutionContract) =>
  createHash("sha256").update(JSON.stringify(contract)).digest("hex");

export interface DispatchOptions {
  preset?: WorkflowPresetName;
  presetOverrides?: Partial<WorkflowPreset>;
  title?: string;
  goal?: string;
  allowedPaths?: string[];
  maxDiffFiles?: number;
  maxDiffLines?: number;
  verifyCommand?: string;
  workerTarget?: string;
  criticTarget?: string;
  acceptanceCriteria?: string[];
  allowTestEdits?: boolean;
  workspaceRoot?: string;
  expectedRound?: number;
  contractDigest?: string;
  requireApproval?: boolean;
  isolatedWorktree?: boolean;
}

/** A durable exclusive intent precedes workspace creation and worker launch.
 * An interrupted/uncertain dispatch cannot be replayed, even after restart. */
export async function dispatchCouncil(input: {
  config: ServerConfig;
  councilRunner: DesignCouncilRunner;
  runtime: WorkflowRuntime;
  openWorkspace: (input: { path: string; mode: "worktree" }) => Promise<{ id: string; root: string }>;
  councilId: string;
  options?: DispatchOptions;
}) {
  const { config, councilRunner, runtime, councilId } = input;
  if (!/^cnc_[a-f0-9]{24}$/.test(councilId)) throw Error("Invalid council ID");
  const council = councilRunner.getCouncil(councilId);
  if (!council) throw Error("Design council not found");
  const result = (runId: string) => {
    const run = runtime.getRunStatus(runId).run;
    return { run, runId, council: councilRunner.getCouncil(councilId), workspaceId: run.workspaceId,
      workspaceRoot: run.workspaceRoot, isolatedWorktree: true,
      consoleUrl: workflowConsoleUrl(config.publicBaseUrl, runId) };
  };
  if (council.status === "dispatched") {
    if (!council.dispatchedRunId) throw Error("DISPATCH_OUTCOME_UNKNOWN");
    return result(council.dispatchedRunId);
  }
  if (council.status !== "ready" || !council.contract) throw Error("Council is not ready to dispatch");
  const options = input.options ?? {};
  if (options.requireApproval === false || options.isolatedWorktree === false) throw Error("Protected approval and isolation cannot be disabled");
  if (options.expectedRound !== undefined && options.expectedRound !== council.currentRound) throw Error("Council round changed");
  const digest = contractDigest(council.contract);
  if (options.contractDigest !== undefined && options.contractDigest !== digest) throw Error("Council contract changed");
  if (!council.workspaceRoot && !options.workspaceRoot?.trim()) throw Error("Brainstorm council requires a bound workspaceRoot");
  const source = assertCanonicalAllowedPath(council.workspaceRoot || options.workspaceRoot || "", config.allowedRoots);
  const frozen = frozenCouncilPreset(config.stateDir, councilId);
  const preset = frozen && !options.preset
    ? resolveWorkflowPreset(frozen.name, undefined, { ...frozen, ...options.presetOverrides })
    : resolveWorkflowPreset(options.preset, config.workflows, options.presetOverrides);
  const base = council.contract;
  const contract: ExecutionContract = { ...base };
  for (const key of ["title", "goal", "verifyCommand"] as const) {
    const value = options[key];
    if (value !== undefined) {
      if (typeof value !== "string" || value.length > 4000 || (key !== "verifyCommand" && !value.trim())) throw Error("Invalid contract text override");
      contract[key] = value;
    }
  }
  for (const key of ["allowedPaths", "acceptanceCriteria"] as const) {
    const value = options[key];
    if (value !== undefined) {
      if (!Array.isArray(value) || value.length > 64 || value.some(v => typeof v !== "string" || !v.trim() || v.length > 2000)) throw Error("Invalid contract list override");
      contract[key] = value;
    }
  }
  for (const key of ["maxDiffFiles", "maxDiffLines"] as const) {
    const value = options[key];
    if (value !== undefined) {
      if (!Number.isSafeInteger(value) || value < 1 || value > 50000) throw Error("Invalid contract limit override");
      contract[key] = value;
    }
  }
  // Validate configuration before any writes.
  workflowConsoleUrl(config.publicBaseUrl, councilId);
  const dir = join(config.stateDir, "council-dispatch");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const marker = join(dir, councilId + ".json");
  try {
    writeFileSync(marker, JSON.stringify({ councilId, round: council.currentRound, digest, source }), { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const receipt = JSON.parse(readFileSync(marker, "utf8")) as { runId?: string };
    if (receipt.runId) return result(receipt.runId);
    throw Error("DISPATCH_OUTCOME_UNKNOWN: inspect the existing dispatch; do not replay");
  }
  const opened = await input.openWorkspace({ path: source, mode: "worktree" });
  if (opened.root === source || !isManagedIsolatedWorktree(opened.root, config.worktreeRoot)) throw Error("Verified managed isolated Git worktree required");
  const common = (root: string) => execFileSync("git", ["-C", root, "rev-parse", "--path-format=absolute", "--git-common-dir"],
    { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] }).trim();
  if (common(source) !== common(opened.root)) throw Error("Isolated worktree belongs to a different repository");
  const latest = councilRunner.getCouncil(councilId);
  if (latest?.status !== "ready" || latest.currentRound !== council.currentRound || !latest.contract || contractDigest(latest.contract) !== digest) throw Error("Council changed during dispatch");
  const worker = preset?.workerTarget ?? options.workerTarget ?? contract.recommendedWorker ?? "codex";
  const critic = preset?.criticTarget || options.criticTarget || contract.recommendedCritic || (worker === "claude" ? "codex" : "claude");
  if (worker === critic) throw Error("Worker and Critic must differ");
  const steps: WorkflowStepSpec[] = [
    { id: "work", kind: "agent", target: worker, prompt: contract.goal, writeMode: "workspace_write" },
    ...(contract.verifyCommand ? [{ id: "verify", kind: "verify" as const, command: contract.verifyCommand }] : []),
    { id: "review", kind: "review", workerTarget: worker, criticTarget: critic },
    { id: "approval", kind: "approval", governanceTier: "L2", approvalReason: "Approve frozen-contract delivery" },
  ];
  const run = runtime.startRun({
    workspaceRoot: opened.root, workspaceId: opened.id, nodeAlias: config.node?.alias ?? undefined,
    title: contract.title, goal: contract.goal, acceptanceCriteria: contract.acceptanceCriteria,
    policy: "guarded-coding", steps, guardrails: {
      requireIsolatedWorktree: true,
      allowedPaths: contract.allowedPaths, maxDiffFiles: contract.maxDiffFiles, maxDiffLines: contract.maxDiffLines, criticTarget: critic, allowTestEdits: options.allowTestEdits,
    },
    ...(preset ? composePresetRun(preset, { goal: contract.goal, steps: frozen?.runOptions?.steps ?? steps,
      budget: frozen?.runOptions?.budget, guardrails: {
      allowedPaths: contract.allowedPaths, maxDiffFiles: contract.maxDiffFiles, maxDiffLines: contract.maxDiffLines, allowTestEdits: options.allowTestEdits,
      ...frozen?.runOptions?.guardrails,
    } }) : {}),
  });
  // Retain the run ID before updating the council; a failed update cannot launch a second worker.
  writeFileSync(marker, JSON.stringify({ councilId, round: council.currentRound, digest, source, runId: run.runId }), { mode: 0o600 });
  councilRunner.markDispatched(councilId, run.runId, contract);
  return result(run.runId);
}
