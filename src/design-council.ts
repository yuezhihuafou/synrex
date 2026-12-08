import { execFileSync } from "node:child_process";
import {
  withCodingWorkflowStore,
  type CouncilMode,
  type CouncilProposal,
  type CouncilRecord,
  type ExecutionContract,
} from "./coding-workflows.js";
import type { AgentExecutorPort } from "./workflow-runtime.js";

export interface StartCouncilInput {
  workspaceRoot: string;
  nodeAlias?: string;
  prompt: string;
  participants: string[];
  mode?: CouncilMode;
  chairTarget?: string;
}

export interface DesignCouncilRunnerOptions {
  stateDir: string;
  agentExecutor?: AgentExecutorPort;
}

function gitStatusSnapshot(workspaceRoot: string): string | null {
  try {
    return execFileSync("git", ["-C", workspaceRoot, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: 3_000,
      maxBuffer: 512 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return null;
  }
}

function extractJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidates = [fenced?.[1]?.trim(), trimmed].filter((v): v is string => Boolean(v));
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      const start = candidate.indexOf("{");
      const end = candidate.lastIndexOf("}");
      if (start !== -1 && end > start) {
        try {
          const parsed = JSON.parse(candidate.slice(start, end + 1)) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // continue
        }
      }
    }
  }
  return undefined;
}

function asStringList(value: unknown, maxItems = 16, maxLen = 240): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    .map((item) => item.trim().slice(0, maxLen))
    .slice(0, maxItems);
}

export function buildRound1Prompt(userPrompt: string): string {
  return [
    "You are participating in Round 1 (BLIND, INDEPENDENT, STRICTLY READ-ONLY) of a Synrex Design Council.",
    "Inspect the repository as needed using read-only inspection ONLY. Do NOT edit, create, or delete any files.",
    "Return ONLY a valid JSON object (no surrounding commentary) with this exact shape:",
    "{",
    '  "rootCause": "Concise diagnosis of the problem or key architectural constraint",',
    '  "minimalPlan": "Smallest, cleanest implementation plan without scope creep",',
    '  "allowedPaths": ["relative/path/or/dir"],',
    '  "risks": ["Concrete edge case or regression risk"],',
    '  "verifyCommand": "Single deterministic verification command without && or pipes (optional)"',
    "}",
    "",
    `User Request:\n${userPrompt}`,
  ].join("\n");
}

export function buildRound2ChairPrompt(
  userPrompt: string,
  proposals: CouncilProposal[],
  participants: string[],
): string {
  const summaries = proposals.map((p) => [
    `=== Proposal from ${p.target} (${p.status}) ===`,
    p.status === "completed"
      ? JSON.stringify({
          rootCause: p.rootCause,
          minimalPlan: p.minimalPlan,
          allowedPaths: p.allowedPaths,
          risks: p.risks,
          verifyCommand: p.verifyCommand,
        }, null, 2)
      : `ERROR: ${p.error ?? "failed"}`,
  ].join("\n")).join("\n\n");

  return [
    "You are the Chair in Round 2 (STRICTLY READ-ONLY) of a Synrex Design Council.",
    "Do NOT edit any files. Critically compare the blind Round 1 proposals below, expose REAL disagreements (never gloss over conflicts with polite consensus), and converge into a tight, minimal Execution Contract.",
    "Return ONLY a valid JSON object with this exact shape:",
    "{",
    '  "title": "Short title (<= 80 chars)",',
    '  "goal": "Exact frozen implementation goal for the single worker",',
    '  "summary": "2-3 sentence synthesis of the chosen approach and why",',
    '  "allowedPaths": ["tight/list/of/paths"],',
    '  "maxDiffFiles": 6,',
    '  "maxDiffLines": 240,',
    '  "verifyCommand": "Single verification command without && or pipes (or empty string)",',
    '  "acceptanceCriteria": ["Observable criterion 1"],',
    '  "disagreements": ["Explicit disagreement between models and how it was resolved"],',
    `  "recommendedWorker": "${participants[0] ?? "codex"}",`,
    `  "recommendedCritic": "${participants[1] ?? ""}"`,
    "}",
    "",
    `Original Request:\n${userPrompt}`,
    "",
    summaries,
  ].join("\n");
}

export function parseRound1Proposal(target: string, rawText: string, durationMs: number): CouncilProposal {
  const json = extractJsonObject(rawText);
  if (json) {
    return {
      target,
      status: "completed",
      rootCause: typeof json.rootCause === "string" && json.rootCause.trim()
        ? json.rootCause.trim().slice(0, 1200)
        : rawText.trim().slice(0, 600),
      minimalPlan: typeof json.minimalPlan === "string" && json.minimalPlan.trim()
        ? json.minimalPlan.trim().slice(0, 2000)
        : rawText.trim().slice(0, 1200),
      allowedPaths: asStringList(json.allowedPaths, 16, 200),
      risks: asStringList(json.risks, 10, 300),
      ...(typeof json.verifyCommand === "string" && json.verifyCommand.trim()
        ? { verifyCommand: json.verifyCommand.trim().slice(0, 300) }
        : {}),
      rawText: rawText.slice(0, 8000),
      durationMs,
    };
  }
  return {
    target,
    status: "completed",
    rootCause: rawText.trim().slice(0, 600) || "(no diagnosis text)",
    minimalPlan: rawText.trim().slice(0, 1600) || "(no plan text)",
    allowedPaths: [],
    risks: [],
    rawText: rawText.slice(0, 8000),
    durationMs,
  };
}

export function synthesizeFallbackContract(
  userPrompt: string,
  proposals: CouncilProposal[],
  participants: string[],
): ExecutionContract {
  const ok = proposals.filter((p) => p.status === "completed");
  const allPaths = [...new Set(ok.flatMap((p) => p.allowedPaths))].slice(0, 16);
  const disagreements: string[] = [];
  if (ok.length >= 2) {
    const sets = ok.map((p) => new Set(p.allowedPaths));
    const differing = allPaths.filter((path) => sets.some((s) => !s.has(path)));
    if (differing.length > 0) {
      disagreements.push(`Scope path differences across participants: ${differing.slice(0, 8).join(", ")}`);
    }
    const cmds = [...new Set(ok.map((p) => p.verifyCommand).filter(Boolean))];
    if (cmds.length > 1) {
      disagreements.push(`Different verify commands proposed: ${cmds.join(" vs ")}`);
    }
  }
  const primary = ok[0];
  const worker = participants[0];
  const critic = participants.find((p) => p !== worker);
  return {
    title: userPrompt.replace(/\s+/g, " ").slice(0, 80),
    goal: primary?.minimalPlan ? `${userPrompt}\n\nFrozen minimal plan:\n${primary.minimalPlan}` : userPrompt,
    summary: primary?.rootCause
      ? `Fast-mode comparison across ${ok.length}/${proposals.length} CLI(s). Lead diagnosis (${primary.target}): ${primary.rootCause.slice(0, 260)}`
      : `Fast-mode comparison across ${ok.length}/${proposals.length} CLI(s).`,
    allowedPaths: allPaths,
    maxDiffFiles: Math.max(2, Math.min(12, allPaths.length ? allPaths.length + 2 : 6)),
    maxDiffLines: 250,
    ...(primary?.verifyCommand ? { verifyCommand: primary.verifyCommand } : {}),
    acceptanceCriteria: [userPrompt.slice(0, 240)],
    disagreements,
    ...(worker ? { recommendedWorker: worker } : {}),
    ...(critic ? { recommendedCritic: critic } : {}),
  };
}

export function parseChairContract(
  rawText: string,
  userPrompt: string,
  proposals: CouncilProposal[],
  participants: string[],
): ExecutionContract {
  const fallback = synthesizeFallbackContract(userPrompt, proposals, participants);
  const json = extractJsonObject(rawText);
  if (!json) return fallback;
  const recommendedWorker = typeof json.recommendedWorker === "string" && json.recommendedWorker.trim()
    ? json.recommendedWorker.trim()
    : fallback.recommendedWorker;
  let recommendedCritic = typeof json.recommendedCritic === "string" && json.recommendedCritic.trim()
    ? json.recommendedCritic.trim()
    : fallback.recommendedCritic;
  if (recommendedCritic && recommendedCritic === recommendedWorker) {
    recommendedCritic = participants.find((p) => p !== recommendedWorker);
  }
  const maxDiffFiles = typeof json.maxDiffFiles === "number" && Number.isFinite(json.maxDiffFiles)
    ? Math.max(1, Math.min(50, Math.trunc(json.maxDiffFiles)))
    : fallback.maxDiffFiles;
  const maxDiffLines = typeof json.maxDiffLines === "number" && Number.isFinite(json.maxDiffLines)
    ? Math.max(20, Math.min(5_000, Math.trunc(json.maxDiffLines)))
    : fallback.maxDiffLines;
  const allowedPaths = asStringList(json.allowedPaths, 24, 200);
  const acceptanceCriteria = asStringList(json.acceptanceCriteria, 12, 400);
  const disagreements = asStringList(json.disagreements, 12, 400);
  const verifyCommand = typeof json.verifyCommand === "string" && json.verifyCommand.trim()
    ? json.verifyCommand.trim().slice(0, 300)
    : fallback.verifyCommand;

  return {
    title: typeof json.title === "string" && json.title.trim() ? json.title.trim().slice(0, 100) : fallback.title,
    goal: typeof json.goal === "string" && json.goal.trim() ? json.goal.trim().slice(0, 3000) : fallback.goal,
    summary: typeof json.summary === "string" && json.summary.trim() ? json.summary.trim().slice(0, 1200) : fallback.summary,
    allowedPaths: allowedPaths.length > 0 ? allowedPaths : fallback.allowedPaths,
    maxDiffFiles,
    maxDiffLines,
    ...(verifyCommand ? { verifyCommand } : {}),
    acceptanceCriteria: acceptanceCriteria.length > 0 ? acceptanceCriteria : fallback.acceptanceCriteria,
    disagreements,
    ...(recommendedWorker ? { recommendedWorker } : {}),
    ...(recommendedCritic ? { recommendedCritic } : {}),
  };
}

export class DesignCouncilRunner {
  private readonly stateDir: string;
  private readonly agentExecutor?: AgentExecutorPort;
  private readonly active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private closed = false;

  constructor(options: DesignCouncilRunnerOptions) {
    this.stateDir = options.stateDir;
    this.agentExecutor = options.agentExecutor;
  }

  listCouncils(limit = 30): CouncilRecord[] {
    return withCodingWorkflowStore(this.stateDir, (store) => store.listCouncils(limit));
  }

  getCouncil(councilId: string): CouncilRecord | undefined {
    return withCodingWorkflowStore(this.stateDir, (store) => store.getCouncilById(councilId));
  }

  startCouncil(input: StartCouncilInput): CouncilRecord {
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("Council prompt is required.");
    const participants = [...new Set(input.participants.map((p) => p.trim()).filter(Boolean))].slice(0, 4);
    if (participants.length === 0) throw new Error("At least one CLI participant is required.");
    if (!this.agentExecutor) throw new Error("AgentExecutor is unavailable for Design Council.");

    const mode: CouncilMode = input.mode === "fast" ? "fast" : "full";
    const chairTarget = mode === "full"
      ? (input.chairTarget?.trim() || participants[participants.length - 1] || participants[0])
      : undefined;

    const record = withCodingWorkflowStore(this.stateDir, (store) =>
      store.createCouncil({
        workspaceRoot: input.workspaceRoot,
        nodeAlias: input.nodeAlias,
        prompt,
        mode,
        participants,
        chairTarget,
      }),
    );

    const controller = new AbortController();
    const promise = this.executeCouncil(record, controller.signal)
      .catch((error) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        withCodingWorkflowStore(this.stateDir, (store) =>
          store.updateCouncil(record.councilId, {
            status: "failed",
            error: message.slice(0, 1200),
            summary: `Council failed: ${message.slice(0, 300)}`,
            finishedAt: new Date().toISOString(),
          }),
        );
      })
      .finally(() => {
        this.active.delete(record.councilId);
      });
    this.active.set(record.councilId, { controller, promise });
    return record;
  }

  cancelCouncil(councilId: string): CouncilRecord {
    const running = this.active.get(councilId);
    if (running) running.controller.abort();
    return withCodingWorkflowStore(this.stateDir, (store) =>
      store.updateCouncil(councilId, {
        status: "cancelled",
        summary: "Cancelled by operator.",
        finishedAt: new Date().toISOString(),
      }),
    );
  }

  markDispatched(councilId: string, runId: string, contractOverride?: ExecutionContract): CouncilRecord {
    return withCodingWorkflowStore(this.stateDir, (store) =>
      store.updateCouncil(councilId, {
        status: "dispatched",
        dispatchedRunId: runId,
        ...(contractOverride ? { contract: contractOverride } : {}),
      }),
    );
  }

  async waitForIdle(): Promise<void> {
    await Promise.allSettled([...this.active.values()].map((item) => item.promise));
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const item of this.active.values()) item.controller.abort();
    await this.waitForIdle();
    this.active.clear();
  }

  private async executeCouncil(record: CouncilRecord, signal: AbortSignal): Promise<void> {
    const executor = this.agentExecutor!;
    const gitBefore = gitStatusSnapshot(record.workspaceRoot);
    const round1Prompt = buildRound1Prompt(record.prompt);

    // Round 1: Blind, parallel, strictly read-only proposals
    const settled = await Promise.allSettled(
      record.participants.map(async (target): Promise<CouncilProposal> => {
        const started = Date.now();
        const res = await executor.run({
          target,
          prompt: round1Prompt,
          workspaceRoot: record.workspaceRoot,
          writeMode: "read_only",
          signal,
          timeoutMs: 180_000,
        });
        const durationMs = Date.now() - started;
        if (res.status !== "completed") {
          return {
            target,
            status: "failed",
            rootCause: "",
            minimalPlan: "",
            allowedPaths: [],
            risks: [],
            rawText: res.responseText.slice(0, 4000),
            durationMs,
            error: res.error || `${target} failed`,
          };
        }
        return parseRound1Proposal(target, res.responseText, durationMs);
      }),
    );
    if (signal.aborted || this.closed) return;

    const proposals: CouncilProposal[] = settled.map((item, idx) => {
      const target = record.participants[idx]!;
      if (item.status === "fulfilled") return item.value;
      return {
        target,
        status: "failed",
        rootCause: "",
        minimalPlan: "",
        allowedPaths: [],
        risks: [],
        rawText: "",
        durationMs: 0,
        error: item.reason instanceof Error ? item.reason.message : String(item.reason),
      };
    });

    const succeeded = proposals.filter((p) => p.status === "completed");
    if (succeeded.length === 0) {
      withCodingWorkflowStore(this.stateDir, (store) =>
        store.updateCouncil(record.councilId, {
          status: "failed",
          proposals,
          error: `All ${proposals.length} council participants failed.`,
          summary: proposals.map((p) => `${p.target}: ${p.error ?? "failed"}`).join(" | ").slice(0, 400),
          finishedAt: new Date().toISOString(),
        }),
      );
      return;
    }

    withCodingWorkflowStore(this.stateDir, (store) =>
      store.updateCouncil(record.councilId, {
        proposals,
        summary: record.mode === "full"
          ? `Round 1 complete (${succeeded.length}/${proposals.length}). Synthesizing via ${record.chairTarget}…`
          : `Round 1 complete (${succeeded.length}/${proposals.length}).`,
      }),
    );

    let contract: ExecutionContract;
    if (record.mode === "full" && record.chairTarget) {
      const chairPrompt = buildRound2ChairPrompt(record.prompt, proposals, record.participants);
      const chairRes = await executor.run({
        target: record.chairTarget,
        prompt: chairPrompt,
        workspaceRoot: record.workspaceRoot,
        writeMode: "read_only",
        signal,
        timeoutMs: 180_000,
      });
      if (signal.aborted || this.closed) return;
      contract = chairRes.status === "completed"
        ? parseChairContract(chairRes.responseText, record.prompt, proposals, record.participants)
        : synthesizeFallbackContract(record.prompt, proposals, record.participants);
    } else {
      contract = synthesizeFallbackContract(record.prompt, proposals, record.participants);
    }

    // Verify strict read-only invariant
    const gitAfter = gitStatusSnapshot(record.workspaceRoot);
    if (gitBefore !== null && gitAfter !== null && gitBefore !== gitAfter) {
      contract.disagreements = [
        "WARNING: Repository working tree changed during read-only Design Council! Inspect git status before dispatching.",
        ...contract.disagreements,
      ];
    }

    withCodingWorkflowStore(this.stateDir, (store) =>
      store.updateCouncil(record.councilId, {
        status: "ready",
        proposals,
        contract,
        summary: contract.summary,
        finishedAt: new Date().toISOString(),
      }),
    );
  }
}
