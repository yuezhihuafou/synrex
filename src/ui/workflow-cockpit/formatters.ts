import type { ConsoleLocale } from "../console-i18n.js";
import type { WorkflowStepSpec } from "./types.js";
export function shortTime(iso?: string, locale: ConsoleLocale = "zh"): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return "";
  return d.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

export function folderLabel(path?: string): string {
  if (!path) return "";
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

export function statusTone(status: string): "ok" | "bad" | "pending" {
  if (["completed", "passed", "PASS", "ready", "dispatched"].includes(status)) return "ok";
  if (["failed", "blocked", "BLOCK", "cancelled"].includes(status)) return "bad";
  return "pending";
}

export function localizeStepTitle(step: WorkflowStepSpec, locale: ConsoleLocale): string {
  if (locale !== "zh") return step.title ?? `${step.kind} (${step.id})`;
  if (step.kind === "agent") return `${step.target ?? "AI"} 执行编码`;
  if (step.kind === "verify") return "自动验证";
  if (step.kind === "review") return `异构审查（${step.criticTarget ?? "Critic"}）`;
  if (step.kind === "approval") return "人工审批门禁";
  if (step.kind === "command") return "命令执行";
  return step.title ?? step.id;
}

export function localizeStepStatus(status: string, locale: ConsoleLocale): string {
  if (locale !== "zh") return status;
  const map: Record<string, string> = {
    completed: "已完成",
    working: "执行中",
    pending: "等待中",
    waiting: "等待中",
    input_required: "待审批",
    failed: "失败",
    cancelled: "已取消",
    skipped: "已跳过",
    passed: "通过",
    blocked: "已拦截",
    PASS: "通过",
    BLOCK: "拦截",
  };
  return map[status] ?? status;
}

export function localizeRisk(level: "low" | "medium" | "high", locale: ConsoleLocale): string {
  if (locale !== "zh") return `risk: ${level}`;
  return level === "low" ? "低风险" : level === "medium" ? "中风险" : "高风险";
}
