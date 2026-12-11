import type { WorkflowRunPolicy, WorkflowRunBudget, WorkflowRunGuardrails, WorkflowStepSpec } from "./coding-workflow-types.js";

export type WorkflowPresetName = "vibe-fast" | "vibe-pro" | "vibe-strict";
export interface WorkflowPreset {
  name: WorkflowPresetName;
  policy: WorkflowRunPolicy;
  councilMode: "skip" | "fast" | "full";
  participants: string[];
  workerTarget: string;
  criticTarget?: string;
  sandboxProfile: "none" | "bwrap-workspace-write";
  maxAutoRework: number;
  requireApproval: true;
  isolatedWorktree: true;
}
export interface WorkflowPresetsConfig {
  defaultPreset?: WorkflowPresetName;
  presets?: Partial<Record<WorkflowPresetName, Partial<WorkflowPreset>>>;
}
const builtins: Record<WorkflowPresetName, WorkflowPreset> = {
  "vibe-fast": { name: "vibe-fast", policy: "direct", councilMode: "skip", participants: ["codex", "claude"], workerTarget: "codex", sandboxProfile: "none", maxAutoRework: 1, requireApproval: true, isolatedWorktree: true },
  "vibe-pro": { name: "vibe-pro", policy: "guarded-coding", councilMode: "fast", participants: ["codex", "claude"], workerTarget: "codex", criticTarget: "claude", sandboxProfile: "none", maxAutoRework: 1, requireApproval: true, isolatedWorktree: true },
  "vibe-strict": { name: "vibe-strict", policy: "guarded-coding", councilMode: "full", participants: ["codex", "claude"], workerTarget: "codex", criticTarget: "claude", sandboxProfile: "bwrap-workspace-write", maxAutoRework: 2, requireApproval: true, isolatedWorktree: true },
};
export function resolveWorkflowPreset(name?: WorkflowPresetName, config?: WorkflowPresetsConfig, overrides?: Partial<WorkflowPreset>): WorkflowPreset | undefined {
  const selected = name ?? config?.defaultPreset;
  if (!selected) return undefined;
  if (!builtins[selected]) throw Error("Unknown workflow preset");
  const preset = { ...builtins[selected], ...config?.presets?.[selected], ...overrides, name: selected };
  if (!["direct", "guarded-coding", "research-iteration", "custom"].includes(preset.policy)
    || !["skip", "fast", "full"].includes(preset.councilMode)
    || !["none", "bwrap-workspace-write"].includes(preset.sandboxProfile)) throw Error("Invalid preset settings");
  if (preset.requireApproval !== true || preset.isolatedWorktree !== true) throw Error("Protected approval and isolation cannot be disabled");
  if (preset.workerTarget !== "codex") throw Error("Vibe presets require a single Codex worker");
  if (preset.criticTarget === preset.workerTarget) throw Error("Worker and Critic must differ");
  if (selected !== "vibe-fast" && !preset.criticTarget?.trim()) throw Error("Pro and strict require a heterogeneous Critic");
  if (preset.councilMode !== "skip" && (!Array.isArray(preset.participants) || preset.participants.length !== 2
    || preset.participants.some(p => typeof p !== "string" || !p.trim()) || new Set(preset.participants).size !== 2)) throw Error("Vibe Council requires two heterogeneous participants");
  if (!Number.isInteger(preset.maxAutoRework) || preset.maxAutoRework < 0 || preset.maxAutoRework > 20) throw Error("Invalid maxAutoRework");
  if (selected === "vibe-strict" && preset.sandboxProfile !== "bwrap-workspace-write") throw Error("Strict sandbox cannot be disabled");
  return structuredClone(preset);
}

/** Resolve once at creation; Runtime persists these ordinary steps and settings. */
export function composePresetRun(preset: WorkflowPreset, input: {
  goal?: string; steps?: WorkflowStepSpec[]; budget?: Partial<WorkflowRunBudget>; guardrails?: Partial<WorkflowRunGuardrails>;
}) {
  if (!input.goal?.trim()) throw Error("Preset requires an explicit goal");
  const supplied = input.steps ?? [];
  if (supplied.filter(s => s.kind === "agent").length > 1) throw Error("Only one Worker is allowed");
  if (supplied.some(s => s.kind === "agent" && s.target && s.target !== "codex")) throw Error("Preset Worker must be Codex");
  if (supplied.some(s => s.kind === "approval" && !["L2", "L3"].includes(s.governanceTier ?? "L2"))) throw Error("Protected gate cannot be downgraded");
  const work = supplied.find(s => s.kind === "agent");
  const steps: WorkflowStepSpec[] = [
    { ...work, id: work?.id ?? "work", kind: "agent", target: "codex", prompt: work?.prompt ?? input.goal, writeMode: "workspace_write" },
    ...supplied.filter(s => s.kind === "verify" || s.kind === "command").map(s => ({
      ...s, sandboxProfile: preset.sandboxProfile === "bwrap-workspace-write" ? preset.sandboxProfile : s.sandboxProfile ?? preset.sandboxProfile,
    })),
    ...(preset.criticTarget ? [{ id: "review", kind: "review" as const, workerTarget: "codex", criticTarget: preset.criticTarget }] : []),
    ...supplied.filter(s => s.kind === "approval").map(s => ({ ...s, governanceTier: s.governanceTier ?? "L2" as const })),
  ];
  if (!steps.some(s => s.kind === "approval" && s.governanceTier === "L2")) {
    let id = "approval";
    while (steps.some(s => s.id === id)) id = "delivery_" + id;
    steps.push({ id, kind: "approval", governanceTier: "L2", approvalReason: "Owner approval of delivery" });
  }
  return {
    policy: preset.policy, steps,
    budget: { maxReworkRounds: preset.maxAutoRework, ...input.budget },
    guardrails: { riskAdaptiveReview: false, criticTarget: preset.criticTarget, ...input.guardrails,
      sandboxProfile: preset.sandboxProfile === "bwrap-workspace-write" ? preset.sandboxProfile : input.guardrails?.sandboxProfile ?? preset.sandboxProfile,
      requireIsolatedWorktree: true },
  };
}
