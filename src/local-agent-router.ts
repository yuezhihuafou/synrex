import type { LocalAgentCatalog } from "./local-agent-catalog.js";

export interface AutoAgentRoute {
  target: string;
  reason: string;
}

export function routeAutoAgent(
  prompt: string,
  catalog: LocalAgentCatalog,
): AutoAgentRoute {
  const localProfile = catalog.profiles.find((profile) => profile.name === "local-operator");
  const codex = catalog.providers.find((provider) => provider.id === "codex" && provider.usable);

  if (localProfile && isBoundedReadOnlyTask(prompt)) {
    return {
      target: localProfile.name,
      reason: "bounded-read-only",
    };
  }
  if (codex) {
    return {
      target: "codex",
      reason: localProfile ? "complex-or-mutating" : "local-operator-unavailable",
    };
  }
  if (localProfile) {
    return {
      target: localProfile.name,
      reason: "codex-unavailable",
    };
  }
  const profile = catalog.profiles[0];
  if (profile) return { target: profile.name, reason: "fallback-profile" };
  const provider = catalog.providers.find((candidate) => candidate.usable);
  if (provider) return { target: provider.id, reason: "fallback-provider" };
  throw new Error("No usable subagent target is available for automatic routing.");
}

export function isBoundedReadOnlyTask(prompt: string): boolean {
  const normalized = prompt.trim().toLowerCase();
  if (!normalized || normalized.length > 1_800) return false;

  // The optional local-operator heuristic is conservative, not a permission
  // boundary. Recognize common Chinese read-only briefs as well as English;
  // remove only explicit no-write phrases before testing mutation intent.
  const explicitNoWrite = /\b(do not edit|don't edit|no edits?|read[- ]only|without changing|without modifying)\b|(?:不要|无需|禁止|不)(?:修改|编辑|改动|更改|写入)|只读/g;
  const intentText = normalized.replace(explicitNoWrite, " ");
  const mutating = /\b(edit|modify|fix|implement|refactor|rewrite|patch|write|create|add|remove|delete|rename|move|install|upgrade|deploy|commit|merge|rebase|push|change|update)\b|修改|编辑|改动|更改|修复|实现|重构|重写|写入|创建|新增|删除|移除|重命名|移动|安装|升级|部署|提交|合并|推送|更新|替换|改写|运行|执行/;
  const complex = /\b(architecture|architect|design|research|benchmark|migration|multi[- ]?module|cross[- ]?module|root cause|debug|performance|security|production)\b|架构|设计|研究|基准|迁移|多模块|跨模块|根因|调试|排查|性能|安全|生产|线上/;
  if (mutating.test(intentText) || complex.test(normalized)) return false;

  const readOnlySignal = /\b(read|inspect|report|summarize|summary|find|locate|list|show|explain|check|identify|compare|what|which|where|how many)\b|读取|查看|检查|列出|显示|查找|定位|解释|统计|汇总|总结|对比|多少/;
  return readOnlySignal.test(normalized) || explicitNoWrite.test(normalized);
}
