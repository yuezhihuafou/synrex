import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { ConsoleLocale } from "./console-i18n.js";
import type { CouncilMode, CouncilProposal, CouncilRecord, CouncilStatus } from "../coding-workflows.js";
import type { WorkspaceBrowseResult } from "../roots.js";

type WorkflowPolicy = "guarded-coding" | "direct" | "research-iteration" | "custom";
type WorkflowStatus = "working" | "waiting" | "input_required" | "completed" | "failed" | "cancelled";

interface WorkflowStepSpec {
  id: string;
  kind: "command" | "agent" | "verify" | "review" | "approval";
  title?: string;
  target?: string;
  command?: string;
  criticTarget?: string;
  governanceTier?: string;
}

interface WorkflowStepOutcome {
  stepId: string;
  kind: string;
  status: string;
  attempts: number;
  exitCode?: number;
  summary?: string;
  error?: string;
  criticDecision?: "PASS" | "BLOCK";
  criticTarget?: string;
  criticBlocks?: number;
  criticNits?: number;
  startedAt: string;
  finishedAt?: string;
}

interface WorkflowRunRecord {
  runId: string;
  workflowId: string;
  workspaceRoot: string;
  workspaceId?: string;
  nodeAlias?: string;
  policy: WorkflowPolicy;
  status: WorkflowStatus;
  currentStepIndex: number;
  steps: WorkflowStepSpec[];
  stepOutcomes: WorkflowStepOutcome[];
  reworkRounds: number;
  budget: { maxReworkRounds: number; maxWallMs: number };
  pendingApproval?: {
    stepId: string;
    reason: string;
    tier: string;
    requestedAt: string;
  };
  summary?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

interface DeliveryCard {
  runId: string;
  workflowId: string;
  policy: WorkflowPolicy;
  status: WorkflowStatus;
  goal: string;
  summary: string;
  riskLevel: "low" | "medium" | "high";
  diff: {
    changedFiles: string[];
    addedLines: number;
    deletedLines: number;
    outsideAllowlist: string[];
    touchedTests: string[];
    diffPreview?: string;
  };
  verification: {
    goalStatus: string;
    verifiedCriteriaCount: number;
    totalCriteriaCount: number;
    remainingCriteria: string[];
    checksRun: Array<{ stepId: string; command?: string; exitCode?: number; status: string }>;
  };
  critic: {
    status: "passed" | "blocked" | "skipped";
    target?: string;
    blockingCount: number;
    nitCount: number;
    summary?: string;
  };
  reworkRounds: number;
  nextAction: string;
}

interface WorkflowRunStatusView {
  run: WorkflowRunRecord;
  workflow: { workflowId: string; title: string; goal: string; acceptanceCriteria: string[] };
  deliveryCard: DeliveryCard;
}

interface WorkflowConfig {
  available: boolean;
  councilAvailable?: boolean;
  nodeAlias: string | null;
  allowedRoots: string[];
  subagentsEnabled: boolean;
  workers: Array<{ id: string; enabled: boolean; available: boolean; model?: string; reason?: string }>;
  nodes: Array<{ id: string; alias?: string; kind: string; health: string; os?: string }>;
}

type ThreadItem =
  | { kind: "council"; id: string; updatedAt: string; council: CouncilRecord }
  | { kind: "run"; id: string; updatedAt: string; run: WorkflowRunRecord };

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const data = await res.json().catch(() => ({})) as { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as T;
}

function shortTime(iso?: string, locale: ConsoleLocale = "zh"): string {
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

function folderLabel(path?: string): string {
  if (!path) return "";
  return path.split(/[\\/]/).filter(Boolean).pop() || path;
}

function statusTone(status: string): "ok" | "bad" | "pending" {
  if (["completed", "passed", "PASS", "ready", "dispatched"].includes(status)) return "ok";
  if (["failed", "blocked", "BLOCK", "cancelled"].includes(status)) return "bad";
  return "pending";
}

function localizeStepTitle(step: WorkflowStepSpec, locale: ConsoleLocale): string {
  if (locale !== "zh") return step.title ?? `${step.kind} (${step.id})`;
  if (step.kind === "agent") return `${step.target ?? "AI"} 执行编码`;
  if (step.kind === "verify") return "自动验证";
  if (step.kind === "review") return `异构审查（${step.criticTarget ?? "Critic"}）`;
  if (step.kind === "approval") return "人工审批门禁";
  if (step.kind === "command") return "命令执行";
  return step.title ?? step.id;
}

function localizeStepStatus(status: string, locale: ConsoleLocale): string {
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

function localizeRisk(level: "low" | "medium" | "high", locale: ConsoleLocale): string {
  if (locale !== "zh") return `risk: ${level}`;
  return level === "low" ? "低风险" : level === "medium" ? "中风险" : "高风险";
}

const COPY = {
  zh: {
    newChat: "+ 新对话",
    history: "对话记录",
    showAll: "全部",
    onlyChats: "仅对话",
    heroTitle: "今天想聊什么，或要改哪块代码？",
    heroSub: "免 API Key，直接调用本机订阅 CLI。先让多 AI 匿名讨论定方案，聊满意了再一键交进隔离 Worktree 动手改代码。",
    starters: [
      "帮我讨论一下这个项目最稳的改造方案，列出分歧和最小改动点",
      "帮我排查当前仓库里最容易出 bug 的边界问题",
      "随便聊聊：设计一个简洁可靠的本地任务调度方案",
    ],
    brainstorm: "随便聊聊（不绑仓库）",
    pickDir: "选择项目目录",
    dirTitle: "选择要关联的项目目录",
    dirSub: "只读浏览允许范围内的项目与子目录，也可以切换为「随便聊聊」不绑定任何代码仓。",
    allRoots: "全部目录",
    up: "↑ 上级",
    enter: "进入 →",
    searchDir: "搜索项目或子目录…",
    customPath: "当前路径（可手输允许范围内的子目录）",
    loading: "加载中…",
    noDirs: "没有匹配的子目录",
    truncated: "目录较多，已截断；可用搜索缩小范围。",
    confirmDir: "确定",
    composerPlaceholder: "输入你的问题或想法（Enter 发送，Shift+Enter 换行）…",
    followupPlaceholder: "继续追问、调整方向或补充要求…",
    send: "发送",
    sending: "发送中…",
    thinking: "思考中…",
    stop: "中止",
    advanced: "高级",
    modeLabel: "讨论深度",
    modeFull: "标准（盲审+综合）",
    modeDebate: "深度（含匿名互评）",
    modeFast: "极速（各说各话）",
    directCodeMode: "跳过讨论，直接隔离改代码",
    directCodePlaceholder: "直接描述要改什么代码（自动开隔离 Worktree + 异构审查 + 等待你批准）…",
    directCodeBtn: "隔离执行",
    consensus: "核心共识",
    disagreements: "分歧提醒",
    summaryTitle: "综合结论",
    executeBtn: "🚀 就按这个方案，隔离改代码",
    executing: "正在派发…",
    pickDirFirst: "先选一个目标项目目录再开始改代码：",
    tweakOptions: "调整执行参数",
    goalLabel: "执行目标",
    pathsLabel: "限制改动路径（逗号分隔，可留空）",
    maxFiles: "最多文件数",
    maxLines: "最多行数",
    verifyLabel: "验证命令（可选，单条命令）",
    workerLabel: "编码 AI",
    criticLabel: "审查 AI",
    criticNone: "不额外指定",
    requireApproval: "改完后等我点批准",
    details: "展开详情",
    peerCritiques: "查看匿名互评",
    strongest: "最强点",
    fatalFlaw: "隐患",
    execTitle: "受控代码执行",
    diffFiles: (n: number) => `${n} 个文件`,
    noDiff: "尚未产生代码改动",
    viewDiff: "查看代码改动 Diff",
    criticTitle: "异构审查",
    approvalBanner: (n: number) => `有 ${n} 个代码改动等待你批准`,
    approve: "批准通过",
    reject: "驳回",
    approvalNote: "可选批注或打回原因…",
    phaseLabels: {
      round1: "并行独立思考中",
      critique: "匿名交叉挑刺中",
      round2: "匿名综合结论中",
    },
    councilStatus: {
      running: "讨论中",
      ready: "待确认",
      dispatched: "已派发执行",
      failed: "失败",
      cancelled: "已取消",
    } as Record<CouncilStatus, string>,
    runStatus: {
      working: "执行中",
      waiting: "等待中",
      input_required: "待你批准",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
    } as Record<WorkflowStatus, string>,
    roundTag: (n: number) => `第 ${n} 轮`,
    pathsTag: "涉及路径",
    risksTag: "注意风险",
    verifyTag: "验证",
    noWorkers: "当前主机暂无可用 CLI，请先在服务端启用 codex / antigravity。",
    nodesOnline: "节点",
  },
  en: {
    newChat: "+ New Chat",
    history: "Conversations",
    showAll: "All",
    onlyChats: "Chats",
    heroTitle: "What should we discuss or build?",
    heroSub: "Zero API keys — uses your host's logged-in CLIs. Discuss blindly with multiple AIs first, then 1-click execute in an isolated Git worktree.",
    starters: [
      "Discuss the safest minimal design for this repo and highlight disagreements",
      "Inspect edge cases and failure modes in this project",
      "Brainstorm a lightweight local task queue architecture",
    ],
    brainstorm: "Brainstorm (No Repo)",
    pickDir: "Pick Folder",
    dirTitle: "Choose Workspace Folder",
    dirSub: "Read-only browse inside allowedRoots, or switch to Brainstorm mode without binding a repo.",
    allRoots: "All Roots",
    up: "↑ Up",
    enter: "Open →",
    searchDir: "Search repos or subfolders…",
    customPath: "Selected path (editable inside allowedRoots)",
    loading: "Loading…",
    noDirs: "No matching folders",
    truncated: "Results truncated; narrow with search.",
    confirmDir: "Done",
    composerPlaceholder: "Ask a question or describe an idea (Enter to send, Shift+Enter for newline)…",
    followupPlaceholder: "Follow up, steer the direction, or refine requirements…",
    send: "Send",
    sending: "Sending…",
    thinking: "Thinking…",
    stop: "Stop",
    advanced: "Options",
    modeLabel: "Depth",
    modeFull: "Standard (Blind + Chair)",
    modeDebate: "Deep (Peer Critique)",
    modeFast: "Fast (Side-by-Side)",
    directCodeMode: "Skip chat, code directly in isolated worktree",
    directCodePlaceholder: "Describe the exact code change (isolated worktree + critic + approval)…",
    directCodeBtn: "Run",
    consensus: "Consensus",
    disagreements: "Disagreements",
    summaryTitle: "Synthesis",
    executeBtn: "🚀 Implement This in Isolated Worktree",
    executing: "Dispatching…",
    pickDirFirst: "Pick a target repo folder before coding:",
    tweakOptions: "Customize execution options",
    goalLabel: "Execution Goal",
    pathsLabel: "Allowed paths (comma-separated, optional)",
    maxFiles: "Max files",
    maxLines: "Max lines",
    verifyLabel: "Verify command (optional, single command)",
    workerLabel: "Worker AI",
    criticLabel: "Critic AI",
    criticNone: "None",
    requireApproval: "Pause for my approval before completion",
    details: "Details",
    peerCritiques: "Peer Critiques",
    strongest: "Strongest",
    fatalFlaw: "Flaw",
    execTitle: "Governed Execution",
    diffFiles: (n: number) => `${n} file(s)`,
    noDiff: "No file changes yet",
    viewDiff: "View Code Diff",
    criticTitle: "Heterogeneous Critic",
    approvalBanner: (n: number) => `${n} code change(s) waiting for your approval`,
    approve: "Approve",
    reject: "Reject",
    approvalNote: "Optional approval or rejection note…",
    phaseLabels: {
      round1: "Independent blind thinking",
      critique: "Anonymous peer critique",
      round2: "Anonymous synthesis",
    },
    councilStatus: {
      running: "Discussing",
      ready: "Ready",
      dispatched: "Executing",
      failed: "Failed",
      cancelled: "Cancelled",
    } as Record<CouncilStatus, string>,
    runStatus: {
      working: "Running",
      waiting: "Waiting",
      input_required: "Approval Needed",
      completed: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
    } as Record<WorkflowStatus, string>,
    roundTag: (n: number) => `Round ${n}`,
    pathsTag: "Paths",
    risksTag: "Risks",
    verifyTag: "Verify",
    noWorkers: "No enabled CLI workers on this host.",
    nodesOnline: "Nodes",
  },
} as const;

function WorkspacePicker({
  locale,
  allowedRoots,
  value,
  onChange,
}: {
  locale: ConsoleLocale;
  allowedRoots: string[];
  value: string;
  onChange: (path: string) => void;
}) {
  const t = COPY[locale];
  const [root, setRoot] = useState("");
  const [query, setQuery] = useState("");
  const [result, setResult] = useState<WorkspaceBrowseResult | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ depth: "2" });
      if (root) params.set("root", root);
      if (query.trim()) params.set("q", query.trim());
      void apiJson<WorkspaceBrowseResult>(`/console/api/workflows/browse?${params}`, { signal: controller.signal })
        .then((data) => { if (!controller.signal.aborted) setResult(data); })
        .catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [root, query]);

  const navigate = (nextRoot: string) => { setRoot(nextRoot); setQuery(""); };

  return (
    <div className="ck-workspace-picker">
      <div className="ck-policy-pills" role="group">
        {["", ...allowedRoots].map((p) => (
          <button
            key={p}
            type="button"
            title={p || t.allRoots}
            className={`cw-chip ${root === p ? "selected" : ""}`}
            onClick={() => navigate(p)}
          >
            {p ? folderLabel(p) : t.allRoots}
          </button>
        ))}
        {result?.parentPath && (
          <button type="button" className="cw-chip" onClick={() => navigate(result.parentPath!)}>
            {t.up}
          </button>
        )}
      </div>
      <input
        className="chat-search-input"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t.searchDir}
      />
      <div className="ck-directory-list" aria-busy={loading}>
        {loading && <p>{t.loading}</p>}
        {error && <p className="form-error">{error}</p>}
        {!loading && !error && result?.entries.length === 0 && <p>{t.noDirs}</p>}
        {result?.entries.map((entry) => (
          <div key={entry.path} className={`ck-directory-row ${value === entry.path ? "selected" : ""}`}>
            <button type="button" className="ck-directory-select" onClick={() => onChange(entry.path)} title={entry.path}>
              <strong>
                {entry.name}
                {entry.isGitRepo && <span className="ck-policy-tag" style={{ marginLeft: 6 }}>Git</span>}
                {entry.isRos2Pkg && <span className="ck-policy-tag" style={{ marginLeft: 6 }}>ROS2</span>}
              </strong>
              <small>{entry.relativePath || entry.path}</small>
            </button>
            {entry.hasChildren && (
              <button type="button" className="cw-chip" onClick={() => navigate(entry.path)}>
                {t.enter}
              </button>
            )}
          </div>
        ))}
      </div>
      {result?.truncated && <small style={{ color: "var(--ink-3)" }}>{t.truncated}</small>}
      <label className="cw-field">
        <span>{t.customPath}</span>
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={allowedRoots[0] || ""} />
      </label>
    </div>
  );
}

function ProposalBubble({
  proposal,
  label,
  locale,
}: {
  proposal: CouncilProposal;
  label?: string;
  locale: ConsoleLocale;
}) {
  const t = COPY[locale];
  const steps = proposal.planSteps?.length
    ? proposal.planSteps.slice(0, 5)
    : [];
  const compactPlan = proposal.minimalPlan.length > 220
    ? `${proposal.minimalPlan.slice(0, 219)}…`
    : proposal.minimalPlan;

  return (
    <div className="chat-ai-card">
      <div className="chat-ai-head">
        <span className="chat-avatar">{proposal.target.slice(0, 1).toUpperCase()}</span>
        <strong>{proposal.target}</strong>
        {label && <span className="ck-policy-tag">{label}</span>}
        <span className={`badge badge-${statusTone(proposal.status)}`}>
          <i />{localizeStepStatus(proposal.status, locale)}
        </span>
        <span className="ck-run-time">{Math.round(proposal.durationMs / 1000)}s</span>
      </div>
      {proposal.error ? (
        <p className="form-error" style={{ margin: "6px 0 0" }}>{proposal.error}</p>
      ) : (
        <div className="chat-ai-body">
          <p className="chat-lead">{proposal.rootCause}</p>
          {steps.length > 0 ? (
            <ol className="ck-scan-list">
              {steps.map((s, idx) => <li key={idx}>{s}</li>)}
            </ol>
          ) : (
            <p className="ck-step-note">{compactPlan}</p>
          )}
          {proposal.allowedPaths.length > 0 && (
            <div className="ck-policy-pills" style={{ marginTop: 8 }}>
              {proposal.allowedPaths.slice(0, 6).map((fp) => (
                <code key={fp} className="ck-policy-tag">{fp}</code>
              ))}
            </div>
          )}
          {(proposal.risks.length > 0 || proposal.verifyCommand || proposal.minimalPlan.length > 220) && (
            <details className="ck-full-details">
              <summary>{t.details}</summary>
              {proposal.risks.length > 0 && (
                <div style={{ marginBottom: 8 }}>
                  <strong>{t.risksTag}</strong>
                  <ul className="ck-scan-list">
                    {proposal.risks.slice(0, 3).map((r, i) => <li key={i}>{r}</li>)}
                  </ul>
                </div>
              )}
              {proposal.verifyCommand && (
                <p style={{ margin: "4px 0" }}>
                  <strong>{t.verifyTag}: </strong><code>{proposal.verifyCommand}</code>
                </p>
              )}
              {proposal.minimalPlan && <p className="ck-step-note">{proposal.minimalPlan}</p>}
            </details>
          )}
        </div>
      )}
    </div>
  );
}

function ExecutionBubble({
  detail,
  locale,
  busyAction,
  approvalNote,
  setApprovalNote,
  onApprove,
  onCancel,
}: {
  detail: WorkflowRunStatusView;
  locale: ConsoleLocale;
  busyAction: boolean;
  approvalNote: string;
  setApprovalNote: (v: string) => void;
  onApprove: (runId: string, decision: "approve" | "reject") => void;
  onCancel: (runId: string) => void;
}) {
  const t = COPY[locale];
  const { run, deliveryCard } = detail;
  const active = ["working", "waiting", "input_required"].includes(run.status);

  return (
    <div className="chat-exec-card">
      <div className="chat-ai-head">
        <span className="chat-avatar exec">⚙</span>
        <strong>{t.execTitle}</strong>
        <span className={`badge badge-${statusTone(run.status)}`}>
          <i />{t.runStatus[run.status] ?? run.status}
        </span>
        <span className={`ck-risk-tag risk-${deliveryCard.riskLevel}`}>{localizeRisk(deliveryCard.riskLevel, locale)}</span>
        <span className="ck-run-time">{folderLabel(run.workspaceRoot)}</span>
        {active && (
          <button type="button" className="ck-btn-bad" style={{ padding: "4px 10px", fontSize: 12 }} disabled={busyAction} onClick={() => onCancel(run.runId)}>
            {t.stop}
          </button>
        )}
      </div>

      <div className="chat-exec-steps">
        {run.steps.map((step, idx) => {
          const out = run.stepOutcomes.find((o) => o.stepId === step.id);
          const isCur = idx === run.currentStepIndex && run.status === "working";
          const st = out?.status ?? (isCur ? "working" : "pending");
          return (
            <div key={step.id} className="chat-exec-step">
              <span className={`cw-dot ${st === "completed" ? "ok" : st === "failed" ? "bad" : isCur ? "ok" : "warn"}`} />
              <div className="grow">
                <strong>{localizeStepTitle(step, locale)}</strong>
                <small>
                  {localizeStepStatus(st, locale)}
                  {out?.exitCode !== undefined ? ` · exit ${out.exitCode}` : ""}
                  {out?.criticDecision ? ` · ${localizeStepStatus(out.criticDecision, locale)} (阻断:${out.criticBlocks ?? 0} 建议:${out.criticNits ?? 0})` : ""}
                </small>
                {out?.error && <p className="form-error" style={{ margin: "4px 0 0" }}>{out.error}</p>}
              </div>
            </div>
          );
        })}
      </div>

      <div className="chat-exec-meta">
        <span>
          <strong>{t.diffFiles(deliveryCard.diff.changedFiles.length)}</strong>
          {" · "}
          <span className="ck-add">+{deliveryCard.diff.addedLines}</span>
          {" / "}
          <span className="ck-del">-{deliveryCard.diff.deletedLines}</span>
        </span>
        {deliveryCard.critic.target && (
          <span>
            {t.criticTitle}（{deliveryCard.critic.target}）：
            <strong>{localizeStepStatus(deliveryCard.critic.status, locale)}</strong>
          </span>
        )}
      </div>

      {deliveryCard.diff.changedFiles.length > 0 && (
        <div className="ck-policy-pills">
          {deliveryCard.diff.changedFiles.slice(0, 8).map((f) => (
            <code key={f} className="ck-policy-tag">{f}</code>
          ))}
        </div>
      )}

      {deliveryCard.diff.diffPreview && (
        <details className="cw-diff">
          <summary>{t.viewDiff}（+{deliveryCard.diff.addedLines} / -{deliveryCard.diff.deletedLines}）</summary>
          <div className="cw-diff-body">
            {deliveryCard.diff.diffPreview.split("\n").map((line, idx) => {
              const cls = line.startsWith("+") && !line.startsWith("+++")
                ? "cw-diff-add"
                : line.startsWith("-") && !line.startsWith("---")
                  ? "cw-diff-del"
                  : line.startsWith("@@")
                    ? "cw-diff-hunk"
                    : "";
              return <div key={idx} className={cls}>{line || " "}</div>;
            })}
          </div>
        </details>
      )}

      {run.status === "input_required" && (
        <div className="ck-inline-approve">
          <p><strong>{run.pendingApproval?.tier ?? "L2"}:</strong> {run.pendingApproval?.reason ?? deliveryCard.nextAction}</p>
          <div className="ck-approve-controls">
            <input
              className="filter"
              style={{ flex: 1 }}
              value={approvalNote}
              onChange={(e) => setApprovalNote(e.target.value)}
              placeholder={t.approvalNote}
            />
            <button type="button" className="ck-btn-ok" disabled={busyAction} onClick={() => onApprove(run.runId, "approve")}>
              ✓ {t.approve}
            </button>
            <button type="button" className="ck-btn-bad" disabled={busyAction} onClick={() => onApprove(run.runId, "reject")}>
              × {t.reject}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function WorkflowCockpit({
  locale,
  onOpenNodes,
}: {
  locale: ConsoleLocale;
  onOpenNodes: () => void;
}) {
  const t = COPY[locale];
  const [config, setConfig] = useState<WorkflowConfig | null>(null);
  const [councils, setCouncils] = useState<CouncilRecord[]>([]);
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  // Navigation: "" means New Chat composer view; otherwise "cnc_..." or "wfr_..."
  const [selectedThreadId, setSelectedThreadId] = useState<string>("");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [onlyChats, setOnlyChats] = useState(false);
  const [liveCouncil, setLiveCouncil] = useState<CouncilRecord | null>(null);
  const [runDetail, setRunDetail] = useState<WorkflowRunStatusView | null>(null);

  // Composer state (simple defaults, zero clutter)
  const [draft, setDraft] = useState("");
  const [scopeMode, setScopeMode] = useState<"workspace" | "brainstorm">("brainstorm");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [participants, setParticipants] = useState<string[]>([]);
  const [councilMode, setCouncilMode] = useState<CouncilMode>("full");
  const [directCode, setDirectCode] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [dirModalOpen, setDirModalOpen] = useState(false);

  // Inline execution / approval state
  const [approvalNote, setApprovalNote] = useState("");
  const [showDispatchOptions, setShowDispatchOptions] = useState(false);
  const [dispatchWorkspace, setDispatchWorkspace] = useState("");
  const [dispatchGoal, setDispatchGoal] = useState("");
  const [dispatchPaths, setDispatchPaths] = useState("");
  const [dispatchMaxFiles, setDispatchMaxFiles] = useState("6");
  const [dispatchMaxLines, setDispatchMaxLines] = useState("240");
  const [dispatchVerify, setDispatchVerify] = useState("");
  const [dispatchWorker, setDispatchWorker] = useState("");
  const [dispatchCritic, setDispatchCritic] = useState("");
  const [dispatchRequireApproval, setDispatchRequireApproval] = useState(true);
  const [hydratedKey, setHydratedKey] = useState("");
  const [needBindDir, setNeedBindDir] = useState(false);

  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [cfg, runList, councilList] = await Promise.all([
        apiJson<WorkflowConfig>("/console/api/workflows/config"),
        apiJson<{ runs: WorkflowRunRecord[] }>("/console/api/workflows/runs?includeTerminal=1"),
        apiJson<{ councils: CouncilRecord[] }>("/console/api/workflows/councils").catch(() => ({ councils: [] })),
      ]);
      setConfig(cfg);
      setRuns(runList.runs);
      setCouncils(councilList.councils);
      setError("");

      const readyWorkers = cfg.workers.filter((w) => w.enabled && w.available);
      setParticipants((prev) => prev.length > 0 ? prev : readyWorkers.slice(0, 2).map((w) => w.id));
      setWorkspaceRoot((prev) => prev || cfg.allowedRoots[0] || "");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load workspace");
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadAll();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [loadAll]);

  // Unified chronological thread list (runs attached to a council live inside that council's chat!)
  const dispatchedRunIds = useMemo(
    () => new Set(councils.map((c) => c.dispatchedRunId).filter((id): id is string => Boolean(id))),
    [councils],
  );
  const threads = useMemo<ThreadItem[]>(() => {
    const items: ThreadItem[] = councils.map((c) => ({
      kind: "council",
      id: c.councilId,
      updatedAt: c.updatedAt,
      council: c,
    }));
    if (!onlyChats) {
      for (const r of runs) {
        if (!dispatchedRunIds.has(r.runId)) {
          items.push({ kind: "run", id: r.runId, updatedAt: r.updatedAt, run: r });
        }
      }
    }
    return items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }, [councils, runs, dispatchedRunIds, onlyChats]);

  const listedCouncil = useMemo(
    () => (selectedThreadId.startsWith("cnc_") ? councils.find((c) => c.councilId === selectedThreadId) ?? null : null),
    [councils, selectedThreadId],
  );
  const selectedCouncil = liveCouncil?.councilId === selectedThreadId &&
    (!listedCouncil || liveCouncil.updatedAt >= listedCouncil.updatedAt)
    ? liveCouncil
    : listedCouncil;

  const activeRunId = selectedThreadId.startsWith("wfr_")
    ? selectedThreadId
    : (selectedCouncil?.dispatchedRunId ?? "");

  // Fast 2.5s polling for running council
  useEffect(() => {
    if (!selectedCouncil || selectedCouncil.status !== "running") return;
    let stopped = false;
    let reqNo = 0;
    let controller: AbortController | undefined;
    const poll = async () => {
      controller?.abort();
      controller = new AbortController();
      const cur = ++reqNo;
      try {
        const { council } = await apiJson<{ council: CouncilRecord }>(
          `/console/api/workflows/councils/${encodeURIComponent(selectedCouncil.councilId)}`,
          { signal: controller.signal },
        );
        if (!stopped && cur === reqNo) {
          setLiveCouncil(council);
          setCouncils((prev) => prev.map((c) => c.councilId === council.councilId ? council : c));
          if (council.status !== "running") window.clearInterval(timer);
        }
      } catch {
        // Ignore abort/transient poll errors
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    void poll();
    return () => { stopped = true; controller?.abort(); window.clearInterval(timer); };
  }, [selectedCouncil?.councilId, selectedCouncil?.status]);

  // Poll linked or standalone workflow run
  const loadRunDetail = useCallback(async (runId: string) => {
    if (!runId) { setRunDetail(null); return; }
    try {
      const view = await apiJson<WorkflowRunStatusView>(`/console/api/workflows/runs/${encodeURIComponent(runId)}`);
      setRunDetail(view);
    } catch {
      setRunDetail(null);
    }
  }, []);

  useEffect(() => {
    if (!activeRunId) { setRunDetail(null); return; }
    void loadRunDetail(activeRunId);
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadRunDetail(activeRunId);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [activeRunId, loadRunDetail]);

  // Hydrate hidden dispatch options whenever a ready council updates
  useEffect(() => {
    if (!selectedCouncil?.contract) return;
    const key = `${selectedCouncil.councilId}:${selectedCouncil.currentRound}`;
    if (hydratedKey === key) return;
    setHydratedKey(key);
    setDispatchGoal(selectedCouncil.contract.goal);
    setDispatchPaths(selectedCouncil.contract.allowedPaths.join(", "));
    setDispatchMaxFiles(String(selectedCouncil.contract.maxDiffFiles));
    setDispatchMaxLines(String(selectedCouncil.contract.maxDiffLines));
    setDispatchVerify(selectedCouncil.contract.verifyCommand ?? "");
    setDispatchWorker(selectedCouncil.contract.recommendedWorker ?? selectedCouncil.participants[0] ?? "");
    setDispatchCritic(selectedCouncil.contract.recommendedCritic ?? "");
    setDispatchWorkspace(selectedCouncil.workspaceRoot || config?.allowedRoots[0] || "");
    setNeedBindDir(false);
    setShowDispatchOptions(false);
  }, [selectedCouncil, hydratedKey, config?.allowedRoots]);

  const enabledWorkers = (config?.workers ?? []).filter((w) => w.enabled && w.available);
  const pendingApprovals = runs.filter((r) => r.status === "input_required");
  const onlineNodes = (config?.nodes ?? []).filter((n) => n.health === "online").length;

  async function handleSend(e?: FormEvent) {
    e?.preventDefault();
    const text = draft.trim();
    if (!text || busyAction) return;

    setBusyAction(true);
    setError("");
    try {
      // Case 1: Inside an existing ready council -> seamless multi-round follow-up!
      if (selectedCouncil && selectedCouncil.status === "ready") {
        const { council } = await apiJson<{ council: CouncilRecord }>(
          `/console/api/workflows/councils/${encodeURIComponent(selectedCouncil.councilId)}/followup`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              steeringPrompt: text,
              expectedRound: selectedCouncil.currentRound,
            }),
          },
        );
        setDraft("");
        setLiveCouncil(council);
        setCouncils((prev) => prev.map((c) => c.councilId === council.councilId ? council : c));
        return;
      }

      // Case 2: Direct isolated coding mode (power user opted in under Advanced)
      if (!selectedCouncil && directCode) {
        const targetRoot = workspaceRoot || config?.allowedRoots[0] || "";
        if (!targetRoot) throw new Error(t.pickDir);
        const worker = participants[0] || enabledWorkers[0]?.id;
        const critic = enabledWorkers.find((w) => w.id !== worker)?.id;
        const created = await apiJson<{ run: WorkflowRunRecord }>("/console/api/workflows/runs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            goal: text,
            workspaceRoot: targetRoot,
            policy: "guarded-coding",
            workerTarget: worker,
            criticTarget: critic,
            isolatedWorktree: true,
            requireApproval: true,
          }),
        });
        setDraft("");
        setSelectedThreadId(created.run.runId);
        await loadAll();
        await loadRunDetail(created.run.runId);
        return;
      }

      // Case 3: Start a new Chat / Multi-AI Discussion!
      const chosen = participants.length > 0 ? participants : enabledWorkers.slice(0, 2).map((w) => w.id);
      if (chosen.length === 0) throw new Error(t.noWorkers);
      const isWorkspace = scopeMode === "workspace" && Boolean(workspaceRoot.trim());
      const created = await apiJson<{ council: CouncilRecord }>("/console/api/workflows/councils", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: text,
          scopeMode: isWorkspace ? "workspace" : "brainstorm",
          workspaceRoot: isWorkspace ? workspaceRoot.trim() : undefined,
          locale,
          participants: chosen,
          mode: chosen.length === 1 ? "fast" : councilMode,
          chairTarget: chosen.length > 1 && councilMode !== "fast" ? chosen[0] : undefined,
        }),
      });
      setDraft("");
      setLiveCouncil(created.council);
      setSelectedThreadId(created.council.councilId);
      setCouncils((prev) => [created.council, ...prev.filter((c) => c.councilId !== created.council.councilId)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Request failed");
    } finally {
      setBusyAction(false);
    }
  }

  function handleComposerKeyDown(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void handleSend();
    }
  }

  async function handleDispatchFromCouncil(council: CouncilRecord) {
    if (busyAction) return;
    const isBrainstorm = council.scopeMode === "brainstorm" || !council.workspaceRoot;
    if (isBrainstorm && !needBindDir) {
      setNeedBindDir(true);
      setDispatchWorkspace((prev) => prev || config?.allowedRoots[0] || "");
      return;
    }
    const targetRoot = isBrainstorm ? dispatchWorkspace.trim() : council.workspaceRoot;
    if (isBrainstorm && !targetRoot) {
      setError(t.pickDir);
      return;
    }

    setBusyAction(true);
    setError("");
    try {
      const dispatched = await apiJson<{ run: WorkflowRunRecord; council: CouncilRecord }>(
        `/console/api/workflows/councils/${encodeURIComponent(council.councilId)}/dispatch`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            goal: dispatchGoal.trim() || undefined,
            workspaceRoot: isBrainstorm ? targetRoot : undefined,
            allowedPaths: dispatchPaths.split(/[,\n]/).map((s) => s.trim()).filter(Boolean),
            maxDiffFiles: Number(dispatchMaxFiles) > 0 ? Number(dispatchMaxFiles) : undefined,
            maxDiffLines: Number(dispatchMaxLines) > 0 ? Number(dispatchMaxLines) : undefined,
            verifyCommand: dispatchVerify.trim(),
            workerTarget: dispatchWorker || undefined,
            criticTarget: dispatchCritic && dispatchCritic !== dispatchWorker ? dispatchCritic : "",
            isolatedWorktree: true,
            requireApproval: dispatchRequireApproval,
          }),
        },
      );
      setNeedBindDir(false);
      setShowDispatchOptions(false);
      setLiveCouncil(dispatched.council);
      setCouncils((prev) => prev.map((c) => c.councilId === dispatched.council.councilId ? dispatched.council : c));
      await loadAll();
      await loadRunDetail(dispatched.run.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Dispatch failed");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleCancelCouncil(councilId: string) {
    setBusyAction(true);
    try {
      const res = await apiJson<{ council: CouncilRecord }>(
        `/console/api/workflows/councils/${encodeURIComponent(councilId)}/cancel`,
        { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({}) },
      );
      setLiveCouncil(res.council);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleApproveRun(runId: string, decision: "approve" | "reject") {
    setBusyAction(true);
    setError("");
    try {
      await apiJson(`/console/api/workflows/runs/${encodeURIComponent(runId)}/approve`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ decision, note: approvalNote.trim() || undefined }),
      });
      setApprovalNote("");
      await loadAll();
      if (activeRunId === runId) await loadRunDetail(runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Approval failed");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleCancelRun(runId: string) {
    setBusyAction(true);
    try {
      await apiJson(`/console/api/workflows/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Cancelled from Console." }),
      });
      await loadAll();
      if (activeRunId === runId) await loadRunDetail(runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed");
    } finally {
      setBusyAction(false);
    }
  }

  const canFollowup = Boolean(selectedCouncil && selectedCouncil.status === "ready");
  const isNewChat = !selectedThreadId;

  return (
    <div className="chat-shell">
      {pendingApprovals.length > 0 && (
        <div className="chat-approval-strip">
          <div className="chat-approval-left">
            <span className="cw-dot warn" />
            <strong>{t.approvalBanner(pendingApprovals.length)}</strong>
          </div>
          <div className="chat-approval-actions">
            {pendingApprovals.slice(0, 2).map((r) => (
              <div key={r.runId} className="chat-approval-item">
                <button
                  type="button"
                  className="cw-chip"
                  onClick={() => {
                    const parent = councils.find((c) => c.dispatchedRunId === r.runId);
                    setSelectedThreadId(parent ? parent.councilId : r.runId);
                  }}
                >
                  {folderLabel(r.workspaceRoot)}
                </button>
                <button type="button" className="ck-btn-ok" style={{ padding: "5px 10px", fontSize: 12 }} disabled={busyAction} onClick={() => void handleApproveRun(r.runId, "approve")}>
                  ✓ {t.approve}
                </button>
                <button type="button" className="ck-btn-bad" style={{ padding: "5px 10px", fontSize: 12 }} disabled={busyAction} onClick={() => void handleApproveRun(r.runId, "reject")}>
                  ×
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {error && <div className="error-banner" role="alert">{error}</div>}

      <div className="chat-layout">
        {/* Left Conversation Sidebar */}
        <aside className={`chat-sidebar ${sidebarOpen ? "open" : ""}`}>
          <div className="chat-sidebar-head">
            <button
              type="button"
              className="cw-primary-btn"
              style={{ flex: 1 }}
              onClick={() => { setSelectedThreadId(""); setLiveCouncil(null); setRunDetail(null); setSidebarOpen(false); }}
            >
              {t.newChat}
            </button>
            <button type="button" className="cw-icon-btn chat-mobile-only" onClick={() => setSidebarOpen(false)} aria-label="Close">×</button>
          </div>

          <div className="chat-sidebar-sub">
            <div className="usage-range" role="group">
              <button type="button" className={!onlyChats ? "selected" : ""} onClick={() => setOnlyChats(false)}>{t.showAll}</button>
              <button type="button" className={onlyChats ? "selected" : ""} onClick={() => setOnlyChats(true)}>{t.onlyChats}</button>
            </div>
            <button type="button" className="ck-stat-pill" style={{ padding: "4px 8px", fontSize: 11 }} onClick={onOpenNodes}>
              <span className={`cw-dot ${onlineNodes > 0 ? "ok" : "warn"}`} />
              {t.nodesOnline} {onlineNodes}
            </button>
          </div>

          <div className="chat-thread-list">
            {threads.map((item) => {
              const active = item.id === selectedThreadId;
              if (item.kind === "council") {
                const c = item.council;
                const loc = c.scopeMode === "brainstorm" || !c.workspaceRoot ? t.brainstorm : folderLabel(c.workspaceRoot);
                return (
                  <button
                    key={item.id}
                    type="button"
                    className={`chat-thread-btn ${active ? "active" : ""}`}
                    onClick={() => { setSelectedThreadId(item.id); setSidebarOpen(false); }}
                  >
                    <div className="chat-thread-top">
                      <span className={`cw-dot ${statusTone(c.status) === "ok" ? "ok" : statusTone(c.status) === "bad" ? "bad" : "warn"}`} />
                      <span className="chat-thread-title">{c.contract?.title || c.prompt.slice(0, 48)}</span>
                    </div>
                    <div className="chat-thread-meta">
                      <span>{loc}</span>
                      <span>· {c.participants.join("+")}</span>
                      <span className="ck-run-time">{shortTime(c.updatedAt, locale)}</span>
                    </div>
                  </button>
                );
              }
              const r = item.run;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`chat-thread-btn ${active ? "active" : ""}`}
                  onClick={() => { setSelectedThreadId(item.id); setSidebarOpen(false); }}
                >
                  <div className="chat-thread-top">
                    <span className={`cw-dot ${statusTone(r.status) === "ok" ? "ok" : statusTone(r.status) === "bad" ? "bad" : "warn"}`} />
                    <span className="chat-thread-title">⚙ {r.summary || folderLabel(r.workspaceRoot)}</span>
                  </div>
                  <div className="chat-thread-meta">
                    <span>{folderLabel(r.workspaceRoot)}</span>
                    <span>· {t.runStatus[r.status] ?? r.status}</span>
                    <span className="ck-run-time">{shortTime(r.updatedAt, locale)}</span>
                  </div>
                </button>
              );
            })}
          </div>
        </aside>

        {/* Main Chat Area */}
        <section className="chat-main">
          <div className="chat-main-bar">
            <button type="button" className="ops-util-btn chat-mobile-only" onClick={() => setSidebarOpen(true)}>
              ☰ {t.history}
            </button>
            <div className="chat-main-title grow">
              {selectedCouncil ? (
                <>
                  <strong>{selectedCouncil.contract?.title || selectedCouncil.prompt.slice(0, 60)}</strong>
                  <small>
                    {selectedCouncil.scopeMode === "brainstorm" || !selectedCouncil.workspaceRoot
                      ? t.brainstorm
                      : selectedCouncil.workspaceRoot}
                    {" · "}
                    {selectedCouncil.participants.join(" + ")}
                  </small>
                </>
              ) : runDetail ? (
                <>
                  <strong>{runDetail.workflow.title}</strong>
                  <small>{runDetail.run.workspaceRoot}</small>
                </>
              ) : (
                <strong>{t.newChat}</strong>
              )}
            </div>
            {selectedCouncil && (
              <span className={`badge badge-${statusTone(selectedCouncil.status)}`}>
                <i />{t.councilStatus[selectedCouncil.status] ?? selectedCouncil.status}
              </span>
            )}
          </div>

          <div className="chat-feed">
            {isNewChat ? (
              <div className="chat-hero">
                <div className="cw-hero-logo">S</div>
                <h2>{t.heroTitle}</h2>
                <p>{t.heroSub}</p>
                <div className="chat-starters">
                  {t.starters.map((s) => (
                    <button key={s} type="button" className="chat-starter-btn" onClick={() => setDraft(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              </div>
            ) : selectedCouncil ? (
              <div className="chat-messages">
                {/* Round 1 User Message */}
                <div className="chat-msg user">
                  <div className="chat-user-bubble">{selectedCouncil.prompt}</div>
                </div>

                {/* Archived Previous Rounds */}
                {selectedCouncil.rounds.map((rd) => (
                  <div key={rd.roundNo} className="chat-round-group">
                    {rd.steeringPrompt && (
                      <div className="chat-msg user">
                        <div className="chat-user-bubble">{rd.steeringPrompt}</div>
                      </div>
                    )}
                    <div className="chat-round-divider"><span>{t.roundTag(rd.roundNo)}</span></div>
                    <div className="chat-ai-row">
                      {rd.proposals.map((p) => (
                        <ProposalBubble
                          key={`${rd.roundNo}-${p.target}`}
                          proposal={p}
                          label={p.anonLabel || Object.entries(rd.labelMap).find(([, target]) => target === p.target)?.[0]}
                          locale={locale}
                        />
                      ))}
                    </div>
                    {rd.contract && rd.proposals.length > 1 && (
                      <div className="chat-summary-card muted">
                        <strong>{t.summaryTitle}（{t.roundTag(rd.roundNo)}）</strong>
                        <p>{rd.contract.summary}</p>
                      </div>
                    )}
                  </div>
                ))}

                {/* Current Round Steering Message if Round > 1 */}
                {selectedCouncil.currentRound > 1 && selectedCouncil.steeringPrompt && (
                  <div className="chat-msg user">
                    <div className="chat-user-bubble">{selectedCouncil.steeringPrompt}</div>
                  </div>
                )}

                {/* Live Progress Strip when running */}
                {selectedCouncil.status === "running" && (
                  <div className="chat-typing-card" role="status" aria-live="polite">
                    <div className="chat-ai-head">
                      <span className="cw-dot ok" />
                      <strong>
                        {selectedCouncil.phase === "critique"
                          ? t.phaseLabels.critique
                          : selectedCouncil.phase === "round2"
                            ? t.phaseLabels.round2
                            : t.phaseLabels.round1}
                      </strong>
                      <button
                        type="button"
                        className="ck-btn-bad"
                        style={{ marginLeft: "auto", padding: "4px 10px", fontSize: 12 }}
                        disabled={busyAction}
                        onClick={() => void handleCancelCouncil(selectedCouncil.councilId)}
                      >
                        {t.stop}
                      </button>
                    </div>
                    <div className="ck-policy-pills">
                      {selectedCouncil.participants.map((target) => {
                        const done = selectedCouncil.proposals.find((p) => p.target === target);
                        return (
                          <span key={target} className={`badge badge-${done ? statusTone(done.status) : "pending"}`}>
                            {target} {done ? (done.status === "failed" ? "✕" : `✓ ${Math.round(done.durationMs / 1000)}s`) : `⏳ ${t.thinking}`}
                          </span>
                        );
                      })}
                    </div>
                  </div>
                )}

                {selectedCouncil.error && <div className="error-banner">{selectedCouncil.error}</div>}

                {/* Current Round AI Replies (rendered incrementally as each CLI finishes!) */}
                {selectedCouncil.proposals.length > 0 && (
                  <div className="chat-ai-row">
                    {selectedCouncil.proposals.map((p) => (
                      <ProposalBubble
                        key={p.target}
                        proposal={p}
                        label={selectedCouncil.participants.length > 1
                          ? (p.anonLabel || Object.entries(selectedCouncil.labelMap).find(([, target]) => target === p.target)?.[0])
                          : undefined}
                        locale={locale}
                      />
                    ))}
                  </div>
                )}

                {/* Optional Peer Critiques (quiet collapsible) */}
                {selectedCouncil.peerCritiques.length > 0 && (
                  <details className="ck-full-details chat-collapsible">
                    <summary>{t.peerCritiques}（{selectedCouncil.peerCritiques.length}）</summary>
                    <div className="chat-ai-row" style={{ marginTop: 8 }}>
                      {selectedCouncil.peerCritiques.map((c, idx) => (
                        <div key={idx} className="chat-ai-card">
                          <strong>{c.reviewerLabel} → {c.targetLabel}</strong>
                          {c.error ? <p className="form-error">{c.error}</p> : (
                            <>
                              <p className="ck-step-note"><strong>{t.strongest}：</strong>{c.strongest}</p>
                              <p className="ck-step-note"><strong>{t.fatalFlaw}：</strong>{c.fatalFlaw}</p>
                            </>
                          )}
                        </div>
                      ))}
                    </div>
                  </details>
                )}

                {/* Unified Synthesis + 1-Click Execute Action Card */}
                {selectedCouncil.contract && (
                  <div className="chat-summary-card">
                    <div className="chat-ai-head">
                      <span className="chat-avatar chair">★</span>
                      <strong>{t.summaryTitle}</strong>
                    </div>
                    <p className="chat-lead">{selectedCouncil.contract.summary}</p>

                    {!!selectedCouncil.contract.unanimous?.length && (
                      <div className="chat-bullets ok">
                        <strong>{t.consensus}</strong>
                        <ul>
                          {selectedCouncil.contract.unanimous.map((item, i) => <li key={i}>{item}</li>)}
                        </ul>
                      </div>
                    )}

                    {selectedCouncil.contract.disagreements.length > 0 && (
                      <div className="chat-bullets warn">
                        <strong>{t.disagreements}</strong>
                        <ul>
                          {selectedCouncil.contract.disagreements.map((item, i) => <li key={i}>{item}</li>)}
                        </ul>
                      </div>
                    )}

                    {selectedCouncil.status === "ready" && (
                      <div className="chat-action-footer">
                        {needBindDir && (
                          <div className="chat-inline-picker">
                            <p style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 600 }}>{t.pickDirFirst}</p>
                            <WorkspacePicker
                              locale={locale}
                              allowedRoots={config?.allowedRoots ?? []}
                              value={dispatchWorkspace}
                              onChange={setDispatchWorkspace}
                            />
                          </div>
                        )}

                        {showDispatchOptions && (
                          <div className="cw-form-grid chat-tweak-box">
                            <label className="cw-field cw-field-full">
                              <span>{t.goalLabel}</span>
                              <textarea className="ck-textarea" rows={2} value={dispatchGoal} onChange={(e) => setDispatchGoal(e.target.value)} />
                            </label>
                            <label className="cw-field cw-field-full">
                              <span>{t.pathsLabel}</span>
                              <input value={dispatchPaths} onChange={(e) => setDispatchPaths(e.target.value)} placeholder="src/..." />
                            </label>
                            <label className="cw-field">
                              <span>{t.maxFiles}</span>
                              <input type="number" min={1} max={200} value={dispatchMaxFiles} onChange={(e) => setDispatchMaxFiles(e.target.value)} />
                            </label>
                            <label className="cw-field">
                              <span>{t.maxLines}</span>
                              <input type="number" min={10} max={20000} value={dispatchMaxLines} onChange={(e) => setDispatchMaxLines(e.target.value)} />
                            </label>
                            <label className="cw-field cw-field-full">
                              <span>{t.verifyLabel}</span>
                              <input value={dispatchVerify} onChange={(e) => setDispatchVerify(e.target.value)} placeholder="pnpm test" />
                            </label>
                            <label className="cw-field">
                              <span>{t.workerLabel}</span>
                              <select value={dispatchWorker} onChange={(e) => setDispatchWorker(e.target.value)}>
                                {enabledWorkers.map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
                              </select>
                            </label>
                            <label className="cw-field">
                              <span>{t.criticLabel}</span>
                              <select value={dispatchCritic} onChange={(e) => setDispatchCritic(e.target.value)}>
                                <option value="">{t.criticNone}</option>
                                {enabledWorkers.filter((w) => w.id !== dispatchWorker).map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
                              </select>
                            </label>
                            <label className="cw-check cw-field-full">
                              <input type="checkbox" checked={dispatchRequireApproval} onChange={(e) => setDispatchRequireApproval(e.target.checked)} />
                              <span>{t.requireApproval}</span>
                            </label>
                          </div>
                        )}

                        <div className="chat-cta-row">
                          <button
                            type="button"
                            className="cw-primary-btn"
                            disabled={busyAction || (needBindDir && !dispatchWorkspace.trim())}
                            onClick={() => void handleDispatchFromCouncil(selectedCouncil)}
                          >
                            {busyAction ? t.executing : t.executeBtn}
                          </button>
                          <button
                            type="button"
                            className="link"
                            onClick={() => setShowDispatchOptions((v) => !v)}
                          >
                            {t.tweakOptions}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                )}

                {/* In-Thread Governed Execution & Approval Card! */}
                {runDetail && (
                  <ExecutionBubble
                    detail={runDetail}
                    locale={locale}
                    busyAction={busyAction}
                    approvalNote={approvalNote}
                    setApprovalNote={setApprovalNote}
                    onApprove={(id, dec) => void handleApproveRun(id, dec)}
                    onCancel={(id) => void handleCancelRun(id)}
                  />
                )}
                <div ref={feedEndRef} />
              </div>
            ) : runDetail ? (
              <div className="chat-messages">
                <div className="chat-msg user">
                  <div className="chat-user-bubble">{runDetail.workflow.goal}</div>
                </div>
                <ExecutionBubble
                  detail={runDetail}
                  locale={locale}
                  busyAction={busyAction}
                  approvalNote={approvalNote}
                  setApprovalNote={setApprovalNote}
                  onApprove={(id, dec) => void handleApproveRun(id, dec)}
                  onCancel={(id) => void handleCancelRun(id)}
                />
              </div>
            ) : null}
          </div>

          {/* Sticky Bottom Chat Composer (shown on New Chat or Ready Council for seamless follow-up!) */}
          {(isNewChat || canFollowup) && (
            <form className="chat-composer" onSubmit={handleSend}>
              {isNewChat && (
                <div className="chat-composer-bar">
                  <button
                    type="button"
                    className={`cw-chip ${scopeMode === "workspace" ? "selected" : ""}`}
                    onClick={() => setDirModalOpen(true)}
                  >
                    📁 {scopeMode === "workspace" && workspaceRoot ? folderLabel(workspaceRoot) : t.brainstorm}
                  </button>

                  {enabledWorkers.map((w) => {
                    const active = participants.includes(w.id);
                    return (
                      <button
                        key={w.id}
                        type="button"
                        className={`cw-chip ${active ? "selected" : ""}`}
                        onClick={() => {
                          setParticipants((prev) =>
                            prev.includes(w.id)
                              ? (prev.length > 1 ? prev.filter((x) => x !== w.id) : prev)
                              : [...prev, w.id].slice(0, 4),
                          );
                        }}
                      >
                        <span className={`cw-dot ${active ? "ok" : "warn"}`} />
                        {w.id}
                      </button>
                    );
                  })}

                  <button
                    type="button"
                    className={`cw-chip ${showAdvanced ? "selected" : ""}`}
                    style={{ marginLeft: "auto" }}
                    onClick={() => setShowAdvanced((v) => !v)}
                  >
                    ⚙ {t.advanced}
                  </button>
                </div>
              )}

              {isNewChat && showAdvanced && (
                <div className="chat-advanced-drawer">
                  {!directCode && participants.length > 1 && (
                    <div className="ck-policy-pills">
                      <span style={{ fontSize: 12, color: "var(--ink-3)", alignSelf: "center" }}>{t.modeLabel}：</span>
                      {([
                        ["full", t.modeFull],
                        ["debate", t.modeDebate],
                        ["fast", t.modeFast],
                      ] as const).map(([m, label]) => (
                        <button key={m} type="button" className={`cw-chip ${councilMode === m ? "selected" : ""}`} onClick={() => setCouncilMode(m)}>
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                  <label className="cw-check">
                    <input
                      type="checkbox"
                      checked={directCode}
                      onChange={(e) => {
                        setDirectCode(e.target.checked);
                        if (e.target.checked) setScopeMode("workspace");
                      }}
                    />
                    <span>{t.directCodeMode}</span>
                  </label>
                </div>
              )}

              <div className="chat-input-row">
                <textarea
                  className="chat-input"
                  rows={2}
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  onKeyDown={handleComposerKeyDown}
                  placeholder={
                    canFollowup
                      ? t.followupPlaceholder
                      : directCode
                        ? t.directCodePlaceholder
                        : t.composerPlaceholder
                  }
                />
                <button
                  type="submit"
                  className="cw-primary-btn chat-send-btn"
                  disabled={busyAction || !draft.trim()}
                >
                  {busyAction ? t.sending : (isNewChat && directCode ? t.directCodeBtn : t.send)}
                </button>
              </div>
            </form>
          )}
        </section>
      </div>

      {/* Clean Folder / Brainstorm Picker Modal */}
      {dirModalOpen && (
        <div className="cw-modal-bg" onClick={() => setDirModalOpen(false)}>
          <div className="cw-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <div>
                <h2>{t.dirTitle}</h2>
                <p>{t.dirSub}</p>
              </div>
              <button type="button" className="cw-icon-btn" onClick={() => setDirModalOpen(false)} aria-label="Close">×</button>
            </div>

            <div className="cw-mode-tabs">
              <button
                type="button"
                className={`cw-mode-tab ${scopeMode === "brainstorm" ? "active" : ""}`}
                onClick={() => { setScopeMode("brainstorm"); setDirectCode(false); }}
              >
                {t.brainstorm}
              </button>
              <button
                type="button"
                className={`cw-mode-tab ${scopeMode === "workspace" ? "active" : ""}`}
                onClick={() => setScopeMode("workspace")}
              >
                📁 {t.pickDir}
              </button>
            </div>

            {scopeMode === "workspace" && (
              <WorkspacePicker
                locale={locale}
                allowedRoots={config?.allowedRoots ?? []}
                value={workspaceRoot}
                onChange={setWorkspaceRoot}
              />
            )}

            <div className="cw-modal-foot">
              <button type="button" className="cw-primary-btn" onClick={() => setDirModalOpen(false)}>
                {t.confirmDir}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
