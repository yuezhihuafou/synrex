import assert from "node:assert/strict";
import test from "node:test";
import { resolveWorkflowPreset, composePresetRun } from "./workflow-presets.js";

test("preset priority and legacy opt-out; resolved settings freeze without config drift", () => {
  assert.equal(resolveWorkflowPreset(), undefined);
  const config = { defaultPreset: "vibe-pro" as const, presets: { "vibe-pro": { maxAutoRework: 3 } } };
  const preset = resolveWorkflowPreset(undefined, config, { maxAutoRework: 4 })!;
  assert.equal(preset.maxAutoRework, 4);
  assert.equal(preset.councilMode, "fast");
  const run = composePresetRun(preset, { goal: "Fix tests" });
  config.presets["vibe-pro"].maxAutoRework = 10;
  assert.equal(run.budget.maxReworkRounds, 4);
  assert.equal(run.steps.filter(s => s.kind === "agent").length, 1);
  assert.equal(run.steps.find(s => s.kind === "review")?.criticTarget, "claude");
  assert.equal(run.steps.at(-1)?.governanceTier, "L2");
  assert.equal(run.guardrails.requireIsolatedWorktree, true);
});

test("fast and strict compose ordinary policies without weakening protected gates", () => {
  const fast = composePresetRun(resolveWorkflowPreset("vibe-fast")!, { goal: "Clear task" });
  assert.equal(fast.policy, "direct");
  assert.equal(fast.steps.filter(s => s.kind === "review").length, 0);
  const strict = composePresetRun(resolveWorkflowPreset("vibe-strict")!, { goal: "Critical change", steps: [{ id: "check", kind: "verify", command: "true", sandboxProfile: "none" }] });
  assert.equal(strict.budget.maxReworkRounds, 2);
  assert.equal(strict.steps.find(s => s.kind === "verify")?.sandboxProfile, "bwrap-workspace-write");
  assert.throws(() => resolveWorkflowPreset("vibe-pro", undefined, { requireApproval: false as never }), /cannot be disabled/);
  assert.throws(() => resolveWorkflowPreset("vibe-pro", undefined, { isolatedWorktree: false as never }), /cannot be disabled/);
  assert.throws(() => resolveWorkflowPreset("vibe-strict", undefined, { sandboxProfile: "none" }), /cannot be disabled/);
  assert.throws(() => composePresetRun(resolveWorkflowPreset("vibe-pro")!, { goal: "x", steps: [{ id: "approval", kind: "approval", governanceTier: "L1" }] }), /downgraded/);
});
