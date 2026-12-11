import { councilFingerprint } from "./workspace-integrity.js";
import { randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  withCodingWorkflowStore,
  type CouncilMode,
  type CodingWorkflowStore,
  type CouncilScopeMode,
  type CouncilPeerCritique,
  type CouncilProposal,
  type CouncilRecord,
  type ExecutionContract,
} from "./coding-workflows.js";
import type { ExecutionEventBus } from "./execution-events.js";
import type { AgentExecutorPort } from "./workflow-runtime.js";

export interface StartCouncilInput {
  locale?: "zh" | "en";
  scopeMode?: CouncilScopeMode;
  workspaceRoot: string;
  nodeAlias?: string;
  prompt: string;
  participants: string[];
  mode?: CouncilMode;
  chairTarget?: string;
}

export interface DesignCouncilRunnerOptions {
  eventBus?: ExecutionEventBus;
  randomInt?: (max: number) => number;
  roundTimeoutMs?: number;
  stateDir: string;
  agentExecutor?: AgentExecutorPort;
}

function workspaceSnapshot(workspaceRoot: string): string | null {
  try {
    return councilFingerprint(workspaceRoot);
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

function outputRules(locale: "zh" | "en", scopeMode: CouncilScopeMode): string {
  return `Output ALL prose fields in ${locale === "zh" ? "Chinese" : "English"}; keep file paths and commands verbatim. rootCause: at most 2 concise sentences. planSteps: 3-5 short bullet strings, at most one sentence each. minimalPlan: concise summary. risks: at most 3 short bullets. Inspect at most 3-5 directly relevant files, never crawl the repository exhaustively. ${scopeMode === "brainstorm" ? "There is no codebase to edit or inspect. Work only from the supplied ideas in this empty isolated directory." : "Use read-only inspection only."}`;
}

export function anonymizeProposals(proposals: CouncilProposal[], randomIntFn: (max: number) => number = randomInt) {
  const shuffled = proposals.filter((p) => p.status === "completed").slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = randomIntFn(i + 1);
    if (!Number.isInteger(j) || j < 0 || j > i) throw new Error("Invalid shuffle index");
    [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
  }
  const labelMap: Record<string, string> = {};
  const anonymous = shuffled.map((p, i) => {
    const label = `Proposal ${String.fromCharCode(65 + i)}`;
    labelMap[label] = p.target;
    return { label, rootCause: p.rootCause, minimalPlan: p.minimalPlan, planSteps: p.planSteps ?? [], allowedPaths: p.allowedPaths, risks: p.risks, ...(p.verifyCommand ? { verifyCommand: p.verifyCommand } : {}) };
  });
  return { anonymous, labelMap };
}

// Also remove self-identification in model prose and in prior-round summaries.
function blindText(text: string, targets: string[]): string {
  // Artifact paths and commands are task data, not participant attribution.
  const verbatim: string[] = [];
  text = text.replace(/`[^`]*`|"allowedPaths"\s*:\s*\[[^\]]*\]|"verifyCommand"\s*:\s*"(?:\\.|[^"\\])*"/g, (value) => {
    verbatim.push(value);
    return `\uE000${verbatim.length - 1}\uE001`;
  });
  for (const target of [...new Set([...targets, "codex", "claude", "antigravity", "gemini", "openai", "anthropic", "google"])].sort((a, b) => b.length - a.length)) {
    if (target) text = text.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{N}_])`, "giu"), "participant");
  }
  return text.replace(/\uE000(\d+)\uE001/g, (_, index: string) => verbatim[Number(index)]!);
}

export function buildRound1Prompt(userPrompt: string, locale: "zh" | "en" = /[一-鿿]/.test(userPrompt) ? "zh" : "en", scopeMode: CouncilScopeMode = "workspace"): string {
  return [
    "You are participating in Round 1 (BLIND, INDEPENDENT, STRICTLY READ-ONLY) of a Synrex Design Council.",
    outputRules(locale, scopeMode),
    "Do NOT edit, create, or delete any files.",
    "Return ONLY a valid JSON object (no surrounding commentary) with this exact shape:",
    "{",
    '  "rootCause": "Concise diagnosis of the problem or key architectural constraint",',
    '  "minimalPlan": "Smallest, cleanest implementation plan without scope creep",',
    '  "planSteps": ["Step 1", "Step 2", "Step 3"],',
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
  locale: "zh" | "en" = /[一-鿿]/.test(userPrompt) ? "zh" : "en",
  scopeMode: CouncilScopeMode = "workspace",
  critiques: CouncilPeerCritique[] = [],
): string {
  const summaries = JSON.stringify(proposals.filter((p) => p.status === "completed").map((p, i) => ({ label: p.anonLabel ?? `Proposal ${String.fromCharCode(65 + i)}`, rootCause: p.rootCause, minimalPlan: p.minimalPlan, planSteps: p.planSteps ?? [], allowedPaths: p.allowedPaths, risks: p.risks, verifyCommand: p.verifyCommand })));

  return blindText([
    "You are the Chair in Round 2 (STRICTLY READ-ONLY) of a Synrex Design Council.",
    outputRules(locale, scopeMode),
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
    '  "unanimous": ["Shared conclusions"],',
    '  "recommendedWorker": "Proposal A",',
    '  "recommendedCritic": "Proposal B"',
    "}",
    "",
    `Original Request:\n${userPrompt}`,
    "",
    summaries,
    JSON.stringify(critiques.map(({ reviewerLabel, targetLabel, strongest, fatalFlaw, ranking }) => ({ reviewerLabel, targetLabel, strongest, fatalFlaw, ranking }))),
  ].join("\n"), participants);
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
      risks: asStringList(json.risks, 3, 300),
      planSteps: asStringList(json.planSteps, 5, 300),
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
      ? primary.rootCause.slice(0, 260)
      : `Comparison across ${ok.length}/${proposals.length} participants.`,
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
    unanimous: asStringList(json.unanimous, 5, 300),
    ...(recommendedWorker ? { recommendedWorker } : {}),
    ...(recommendedCritic ? { recommendedCritic } : {}),
  };
}

export class DesignCouncilRunner {
  private readonly eventBus?: ExecutionEventBus;
  private readonly stateDir: string;
  private readonly agentExecutor?: AgentExecutorPort;
  private readonly active = new Map<string, { controller: AbortController; promise: Promise<void> }>();
  private closed = false;
  private readonly randomIntFn: (max: number) => number;
  private readonly roundTimeoutMs: number;

  constructor(options: DesignCouncilRunnerOptions) {
    this.eventBus = options.eventBus;
    this.stateDir = options.stateDir;
    this.agentExecutor = options.agentExecutor;
    this.randomIntFn = options.randomInt ?? randomInt;
    this.roundTimeoutMs = options.roundTimeoutMs ?? 300_000;
  }

  listCouncils(limit = 30): CouncilRecord[] {
    return withCodingWorkflowStore(this.stateDir, (store) => store.listCouncils(limit));
  }

  getCouncil(councilId: string): CouncilRecord | undefined {
    return withCodingWorkflowStore(this.stateDir, (store) => store.getCouncilById(councilId));
  }

  startCouncil(input: StartCouncilInput): CouncilRecord {
    if (this.closed) throw new Error("Council runner is closed.");
    if (input.scopeMode !== "brainstorm" && !input.workspaceRoot.trim()) throw new Error("Workspace root is required.");
    const prompt = input.prompt.trim();
    if (!prompt) throw new Error("Council prompt is required.");
    const participants = [...new Set(input.participants.map((p) => p.trim()).filter(Boolean))].slice(0, 4);
    if (participants.length === 0) throw new Error("At least one CLI participant is required.");
    if (!this.agentExecutor) throw new Error("AgentExecutor is unavailable for Design Council.");

    const mode: CouncilMode = input.mode ?? "full";
    const chairTarget = mode !== "fast"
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
        scopeMode: input.scopeMode,
        locale: input.locale,
      }),
    );

    this.publishCouncil(record);
    this.launch(record);
    return record;
  }

  followupCouncil(councilId: string, input: { steeringPrompt: string; expectedRound?: number; mode?: CouncilMode; chairTarget?: string }): CouncilRecord {
    if (this.closed || !this.agentExecutor) throw new Error("Council runner unavailable.");
    const record = withCodingWorkflowStore(this.stateDir, (store) => store.beginCouncilFollowup(councilId, input));
    this.publishCouncil(record);
    this.launch(record);
    return record;
  }

  private launch(record: CouncilRecord): void {
    const controller = new AbortController();
    const promise = this.executeCouncil(record, controller.signal)
      .catch((error) => {
        if (controller.signal.aborted) return;
        const message = error instanceof Error ? error.message : String(error);
        withCodingWorkflowStore(this.stateDir, (store) =>
          this.updateCouncil(store, record.councilId, {
            status: "failed",
            error: message.slice(0, 1200),
            summary: `Council failed: ${message.slice(0, 300)}`,
            finishedAt: new Date().toISOString(),
          }),
        );
      })
      .finally(() => {
        if (this.active.get(record.councilId)?.controller === controller) this.active.delete(record.councilId);
      });
    this.active.set(record.councilId, { controller, promise });
  }

  cancelCouncil(councilId: string): CouncilRecord {
    const running = this.active.get(councilId);
    if (running) running.controller.abort();
    return withCodingWorkflowStore(this.stateDir, (store) =>
      this.updateCouncil(store, councilId, {
        status: "cancelled",
        summary: "Cancelled by operator.",
        finishedAt: new Date().toISOString(),
      }),
    );
  }

  markDispatched(councilId: string, runId: string, contractOverride?: ExecutionContract): CouncilRecord {
    return withCodingWorkflowStore(this.stateDir, (store) =>
      this.updateCouncil(store, councilId, {
        status: "dispatched",
        dispatchedRunId: runId,
        ...(contractOverride ? { contract: contractOverride } : {}),
      }),
    );
  }

  private updateCouncil(store: CodingWorkflowStore, councilId: string, patch: Parameters<CodingWorkflowStore["updateCouncil"]>[1]): CouncilRecord {
    const previous = patch.status ? store.getCouncilById(councilId)?.status : undefined;
    const record = store.updateCouncil(councilId, patch);
    if (patch.status && previous !== record.status) this.publishCouncil(record, previous);
    return record;
  }

  private publishCouncil(record: CouncilRecord, previousStatus?: CouncilRecord["status"]): void {
    this.eventBus?.publish({
      type: "council.lifecycle", correlationId: record.councilId, node: record.nodeAlias,
      councilId: record.councilId, status: record.status, previousStatus,
      round: record.currentRound, runId: record.dispatchedRunId,
    });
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
    const cwd = record.scopeMode === "brainstorm" ? join(this.stateDir, "brainstorm-cwd") : record.workspaceRoot;
    if (record.scopeMode === "brainstorm") mkdirSync(cwd, { recursive: true });
    const gitBefore = record.scopeMode === "workspace" ? workspaceSnapshot(cwd) : null;
    const previous = record.rounds.at(-1)?.contract;
    const userPrompt = blindText([record.prompt, previous ? `Prior contract summary: ${previous.summary}\nPrior goal: ${previous.goal}` : "", record.steeringPrompt ? `Steering: ${record.steeringPrompt}` : ""].filter(Boolean).join("\n\n"), record.participants);
    const update = (patch: Parameters<import("./coding-workflows.js").CodingWorkflowStore["updateCouncil"]>[1]) =>
      withCodingWorkflowStore(this.stateDir, (store) => {
        const current = store.getCouncilById(record.councilId);
        if (!signal.aborted && !this.closed && current?.status === "running" && current.currentRound === record.currentRound) this.updateCouncil(store, record.councilId, patch);
      });
    if (record.scopeMode === "workspace" && gitBefore === null) {
      update({ status: "failed", error: "COUNCIL_INTEGRITY_UNAVAILABLE", finishedAt: new Date().toISOString() });
      return;
    }
    // Bound even executors that fail to honor cancellation; late results cannot mutate this round.
    const run = async (target: string, prompt: string) => {
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal.addEventListener("abort", abort, { once: true });
      if (signal.aborted) controller.abort();
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        return await Promise.race([
          this.agentExecutor!.run({ target, prompt, workspaceRoot: cwd, writeMode: "read_only", signal: controller.signal, timeoutMs: this.roundTimeoutMs }),
          new Promise<never>((_, reject) => {
            onAbort = () => reject(new Error("Council invocation cancelled"));
            controller.signal.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(() => { reject(new Error("Council round timed out")); controller.abort(); }, this.roundTimeoutMs);
            if (controller.signal.aborted) onAbort();
          }),
        ]);
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", abort);
        if (onAbort) controller.signal.removeEventListener("abort", onAbort);
      }
    };
    const proposals = await Promise.all(record.participants.map(async (target): Promise<CouncilProposal> => {
      const started = Date.now();
      let proposal: CouncilProposal;
      try {
        const res = await run(target, buildRound1Prompt(userPrompt, record.locale, record.scopeMode));
        if (res.status !== "completed") throw new Error(res.error || "Participant failed");
        proposal = parseRound1Proposal(target, res.responseText, Date.now() - started);
      } catch (error) {
        proposal = { target, status: "failed", rootCause: "", minimalPlan: "", allowedPaths: [], risks: [], rawText: "", durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
      }
      if (!signal.aborted && !this.closed) withCodingWorkflowStore(this.stateDir, (store) =>
        store.upsertCouncilProposal(record.councilId, record.currentRound, proposal, record.locale === "zh" ? "方案已更新，等待其余参与者。" : "Proposal updated; waiting for remaining participants."));
      return proposal;
    }));
    if (signal.aborted || this.closed) return;
    const succeeded = proposals.filter((p) => p.status === "completed");
    if (!succeeded.length) {
      update({ status: "failed", error: "All council participants failed.", finishedAt: new Date().toISOString() });
      return;
    }
    const { anonymous, labelMap } = anonymizeProposals(succeeded, this.randomIntFn);
    const labeled = anonymous.map((a) => ({ ...succeeded.find((p) => p.target === labelMap[a.label])!, anonLabel: a.label }));
    for (const p of proposals) p.anonLabel = labeled.find((v) => v.target === p.target)?.anonLabel;
    const chair = succeeded.find((p) => p.target === record.chairTarget)?.target ?? succeeded[0]!.target;
    update({ proposals, labelMap, chairTarget: chair });
    let peerCritiques: CouncilPeerCritique[] = [];
    const degraded = succeeded.length === 1 && record.participants.length >= 2;
    const soloChat = succeeded.length === 1 && record.participants.length === 1;
    if (record.mode === "debate" && !degraded && !soloChat) {
      update({ phase: "critique" });
      peerCritiques = await Promise.all(labeled.map(async (p): Promise<CouncilPeerCritique> => {
        const started = Date.now();
        const base = { reviewerLabel: p.anonLabel!, reviewerTarget: p.target, targetLabel: p.anonLabel!, strongest: "", fatalFlaw: "", ranking: [] as string[], durationMs: 0 };
        try {
          const prompt = blindText([
            "Peer Critique (BLIND, STRICTLY READ-ONLY). Do not edit files. Compare every proposal; identify the strongest idea and fatal flaw. Refer to proposals only by their labels.",
            outputRules(record.locale, record.scopeMode),
            'Return ONLY JSON: {"targetLabel":"Proposal A","strongest":"short strength","fatalFlaw":"short flaw","ranking":["Proposal A","Proposal B"]}',
            userPrompt, JSON.stringify(anonymous),
          ].join("\n"), record.participants);
          const res = await run(p.target, prompt);
          if (res.status !== "completed") throw new Error(res.error || "Peer critique failed");
          const json = extractJsonObject(res.responseText);
          if (!json) throw new Error("Invalid peer critique JSON");
          return { ...base, targetLabel: typeof json.targetLabel === "string" && labelMap[json.targetLabel] ? json.targetLabel : base.targetLabel,
            strongest: typeof json.strongest === "string" ? blindText(json.strongest.slice(0, 600), record.participants) : "",
            fatalFlaw: typeof json.fatalFlaw === "string" ? blindText(json.fatalFlaw.slice(0, 600), record.participants) : "",
            ranking: asStringList(json.ranking).filter((label) => Boolean(labelMap[label])), durationMs: Date.now() - started };
        } catch (error) { return { ...base, durationMs: Date.now() - started, error: error instanceof Error ? error.message : String(error) }; }
      }));
      update({ peerCritiques });
    }
    if (signal.aborted || this.closed) return;
    let contract = synthesizeFallbackContract(userPrompt, proposals, succeeded.map((p) => p.target));
    if (record.mode !== "fast" && !degraded && !soloChat) {
      update({ phase: "round2" });
      try {
        const res = await run(chair, buildRound2ChairPrompt(userPrompt, labeled, record.participants, record.locale, record.scopeMode, peerCritiques));
        if (res.status === "completed") contract = parseChairContract(res.responseText, userPrompt, proposals, succeeded.map((p) => p.target));
      } catch { /* Retain the inspectable fallback contract. */ }
    }
    if (signal.aborted || this.closed) return;
    if (degraded) {
      const reason = record.locale === "zh" ? "仅一位参与者成功；已跳过同行评审和第二轮主席综合。" : "Only one participant succeeded; Peer Critique and Round 2 Chair synthesis were skipped.";
      contract.summary = `${reason} ${contract.summary}`;
      contract.disagreements.unshift(reason);
    }
    const targets = succeeded.map((p) => p.target);
    const worker = labelMap[contract.recommendedWorker ?? ""] ?? contract.recommendedWorker;
    contract.recommendedWorker = targets.includes(worker ?? "") ? worker : targets[0];
    const critic = labelMap[contract.recommendedCritic ?? ""] ?? contract.recommendedCritic;
    contract.recommendedCritic = targets.includes(critic ?? "") && critic !== contract.recommendedWorker ? critic : targets.find((p) => p !== contract.recommendedWorker);
    const gitAfter = record.scopeMode === "workspace" ? workspaceSnapshot(cwd) : null;
    if (record.scopeMode === "workspace" && (gitAfter === null || gitBefore !== gitAfter)) {
      const error = "COUNCIL_WORKSPACE_CHANGED: read-only workspace integrity check failed";
      contract.disagreements.unshift(error);
      update({ status: "failed", proposals, contract, error, finishedAt: new Date().toISOString() });
      return;
    }
    update({ status: "ready", proposals, contract, summary: contract.summary, finishedAt: new Date().toISOString() });
  }
}
