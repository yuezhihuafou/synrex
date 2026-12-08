import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { ConsoleLocale } from "./console-i18n.js";
import type { CouncilRecord, CouncilMode, CouncilStatus } from "../coding-workflows.js";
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

interface ResourceLease {
  leaseId: string;
  resourceKey: string;
  holderId: string;
  nodeId?: string;
  capacity: number;
  expiresAt: string;
}

interface WorkflowRunStatusView {
  run: WorkflowRunRecord;
  workflow: { workflowId: string; title: string; goal: string; acceptanceCriteria: string[] };
  deliveryCard: DeliveryCard;
  activeLeases: ResourceLease[];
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

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, { credentials: "same-origin", cache: "no-store", ...init });
  const data = await res.json().catch(() => ({})) as { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data as T;
}

function shortTime(iso?: string, locale: ConsoleLocale = "en"): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toLocaleString(locale === "zh" ? "zh-CN" : "en-US", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

const COPY = {
  en: {
    allRoots: "All Roots", up: "↑ Up", searchWorkspace: "Search repositories / subdirectories…",
    enter: "Enter →", loading: "Loading…", noDirectories: "No directories found.", truncated: "More directories available. Narrow your search or enter a folder.",
    scopeLabel: "Council scope", workspaceScope: "Local project (workspace)", brainstormScope: "Brainstorm only (brainstorm)",
    brainstormHelp: "Read-only brainstorming with no repository bound. Select a real workspace before dispatching execution.",
    rootCause: "Core Assessment", minimalPlan: "Minimal Plan", paths: "Affected Paths", risks: "Key Risks", verify: "Verification Command", fullDetails: "Full details",
    consensus: "Unanimous Consensus", peerCritiques: "Peer Critiques", strongest: "Strongest Point", fatalFlaw: "Fatal Flaw", ranking: "Ranking",
    history: "Round History", steering: "Follow-up Steering", steeringPlaceholder: "Add constraints, resolve disagreements, or ask for a different approach…",
    nextRound: (n: number) => `Start Round ${n} →`, round: (n: number) => `Round ${n}`,
    blindPhase: "Independent Blind Review", critiquePhase: "Anonymous Peer Critique", chairPhase: "Anonymous Chair Synthesis",
    thinking: "Thinking…", failed: "Failed", completed: "Completed", readOnly: "Read-only", chair: "Chair", keepMode: "Keep current mode",
    allowedPaths: "Allowed Paths (comma-separated)", maxFiles: "Max Diff Files", maxLines: "Max Diff Lines", budgetRoles: "Budget & Roles", unrestricted: "(unrestricted)", worker: "Worker", critic: "Critic", close: "Close",
    title: "Execution & Approval Cockpit",
    subtitle: "Supervise persistent V2.3 workflow runs, Read-Only Multi-CLI Design Councils, DeliveryCards, heterogeneous reviews, and L2 approvals.",
    dispatchBtn: "+ Dispatch Run",
    councilBtn: "+ Design Council",
    councilsTab: "Councils",
    runsTab: "Runs",
    councilModalTitle: "Start Read-Only Multi-CLI Design Council",
    councilModalSub: "Phase 0 runs blind parallel read-only proposals (zero file edits), surfaces disagreements, and freezes a tight Execution Contract before any worker writes code.",
    councilPromptLabel: "Design Question / Problem Statement",
    councilPromptPlaceholder: "e.g., How should we fix timeout retry storms in src/multinode/router.ts without breaking backward compatibility?",
    councilParticipantsLabel: "Participating CLIs (Blind Parallel Round 1 · Read-Only)",
    councilModeLabel: "Deliberation Mode",
    councilModeFull: "Full (Blind Review + Anonymous Chair)",
    councilModeDebate: "Debate (Blind Review + Peer Critique + Chair)",
    councilModeFast: "Fast (Blind R1 Side-by-Side)",
    councilChairLabel: "Round 2 Chair CLI",
    councilStartBtn: "Start Read-Only Council →",
    councilEmpty: "No design councils yet. Run a read-only multi-CLI review before touching code.",
    councilProposalsTitle: "Independent Blind Proposals (Read-Only)",
    councilDisagreementsTitle: "Explicit Model Disagreements",
    councilContractTitle: "Frozen Execution Contract (Editable Before Dispatch)",
    councilFreezeBtn: "Freeze Contract & Start Governed Run →",
    councilOpenRunBtn: "Open Dispatched Run →",
    councilStatusMap: {
      running: "Deliberating",
      ready: "Contract Ready",
      dispatched: "Dispatched",
      failed: "Failed",
      cancelled: "Cancelled",
    } as Record<CouncilStatus, string>,
    nodesOnline: "Nodes",
    activeRuns: "Active",
    approvalsNeeded: "Approvals",
    leasesHeld: "Leases",
    pendingApprovalsTitle: "Action Required · L2 Owner Approval",
    approve: "Approve",
    reject: "Reject",
    cancel: "Cancel Run",
    notePlaceholder: "Optional approval or rejection note…",
    runsTitle: "Workflow Runs",
    filterAll: "All",
    filterActive: "Active",
    emptyTitle: "No governed workflow runs yet",
    emptyBody: "Connect ChatGPT, Claude, or Gemini over MCP (Chat → Synrex → Agent), or dispatch a governed V2.1 run directly below using your host's logged-in CLI workers with isolated Git worktrees.",
    selectRun: "Select a run to inspect its DeliveryCard, steps, and verification evidence.",
    stepsTitle: "Execution Steps",
    deliveryTitle: "Delivery Card",
    diffTitle: "Code Changes",
    noDiff: "No file changes observed in workspace.",
    verifyTitle: "Verification Evidence",
    criticTitle: "Heterogeneous Critic",
    nextAction: "Next Action",
    leasesTitle: "Active Resource Leases",
    noLeases: "No active resource leases.",
    modalTitle: "Dispatch Governed V2.1 Run",
    modalSub: "Runs persistently inside Synrex WorkflowRuntime using your host's subscription CLI worker — isolated worktree, scope guardrails, verification, and DeliveryCard.",
    goalLabel: "Goal / Task Instruction",
    goalPlaceholder: "e.g., Fix the failing timeout retry in src/multinode/router.ts and verify with unit tests",
    workspaceLabel: "Workspace Root",
    policyLabel: "Governance Policy",
    policyGuarded: "Guarded Coding",
    policyDirect: "Direct",
    policyResearch: "Research Loop",
    workerLabel: "Worker CLI (Subscription · No API Key)",
    noWorkers: "No enabled local CLI worker on this host (you can still run a verify command, or enable subagents in config.jsonc).",
    criticLabel: "Heterogeneous Critic (Worker ≠ Critic)",
    criticAuto: "Auto / None",
    verifyLabel: "Verification Command (optional)",
    verifyPlaceholder: "Single command (no && / |), e.g., pnpm test",
    isolateLabel: "Isolate edits in a managed Git worktree (recommended)",
    readOnlyLabel: "Read-only inspection (no file edits)",
    approvalGateLabel: "Pause for L2 Owner Approval before completion",
    startBtn: "Start Governed Run →",
    starting: "Starting…",
    statusMap: {
      working: "Running",
      waiting: "Waiting",
      input_required: "Approval Needed",
      completed: "Completed",
      failed: "Failed",
      cancelled: "Cancelled",
    } as Record<WorkflowStatus, string>,
  },
  zh: {
    allRoots: "全部目录", up: "↑ 上级", searchWorkspace: "搜索仓库 / 子目录…",
    enter: "进入 →", loading: "加载中…", noDirectories: "未找到目录。", truncated: "还有更多目录，请缩小搜索范围或进入子目录。",
    scopeLabel: "会审范围", workspaceScope: "关联本地项目 (workspace)", brainstormScope: "纯脑暴模式 (brainstorm)",
    brainstormHelp: "以只读方式进行脑暴，不绑定仓库。启动执行前需选择真实的目标目录。",
    rootCause: "核心判断", minimalPlan: "最小方案", paths: "涉及路径", risks: "关键风险", verify: "验证命令", fullDetails: "展开完整详情",
    consensus: "核心共识", peerCritiques: "匿名交叉互评", strongest: "最强论点", fatalFlaw: "致命缺陷", ranking: "排名",
    history: "历史轮次", steering: "补充意见 / 再辩一轮", steeringPlaceholder: "补充约束、澄清分歧，或提出新的方案方向…",
    nextRound: (n: number) => `发起第 ${n} 轮会审 →`, round: (n: number) => `Round ${n}`,
    blindPhase: "独立盲审", critiquePhase: "匿名互评", chairPhase: "匿名主席综合",
    thinking: "思考中…", failed: "失败", completed: "已完成", readOnly: "只读", chair: "主席", keepMode: "沿用当前模式",
    allowedPaths: "允许修改路径白名单（逗号分隔）", maxFiles: "最多修改文件数", maxLines: "最多修改行数", budgetRoles: "变更预算与分工", unrestricted: "（未限制）", worker: "工兵", critic: "审查", close: "关闭",
    title: "执行与审批驾驶舱",
    subtitle: "统一监看 Synrex V2.3 持久工作流、只读多 CLI 会审（Design Council）、交付审查卡（DeliveryCard）、异构 Critic 审查与 L2 审批。",
    dispatchBtn: "+ 发起受控任务",
    councilBtn: "+ 多 CLI 会审",
    councilsTab: "会审",
    runsTab: "任务",
    councilModalTitle: "发起只读多 CLI 会审（Design Council）",
    councilModalSub: "Phase 0 强制严格只读（禁止改代码）：多个 CLI 并行盲审出方案、暴露分歧并冻结最小执行契约，确认后再一键派给单一工兵在隔离 Worktree 执行。",
    councilPromptLabel: "要会审的设计问题 / 改造需求",
    councilPromptPlaceholder: "例如：如何最小改动修复 src/multinode/router.ts 的超时重试风暴，且不破坏旧协议？",
    councilParticipantsLabel: "参与盲审的 CLI（Round 1 并行只读）",
    councilModeLabel: "会审模式",
    councilModeFull: "完整模式（盲审+匿名主席）",
    councilModeDebate: "对抗互评（盲审+匿名互评+主席）",
    councilModeFast: "极速模式（仅盲审并排）",
    councilChairLabel: "Round 2 主席（Chair）CLI",
    councilStartBtn: "启动只读会审 →",
    councilEmpty: "暂无多 CLI 会审记录。大改代码前先开一轮只读会审，可避免越改越大。",
    councilProposalsTitle: "独立盲审方案（严格只读）",
    councilDisagreementsTitle: "暴露出的核心分歧",
    councilContractTitle: "待冻结执行契约（派发前可微调）",
    councilFreezeBtn: "冻结契约并启动受控执行 →",
    councilOpenRunBtn: "查看已派发的受控任务 →",
    councilStatusMap: {
      running: "会审中",
      ready: "契约待确认",
      dispatched: "已派发执行",
      failed: "失败",
      cancelled: "已取消",
    } as Record<CouncilStatus, string>,
    nodesOnline: "在线节点",
    activeRuns: "运行中",
    approvalsNeeded: "待审批",
    leasesHeld: "活跃租约",
    pendingApprovalsTitle: "待确认 · L2 Owner 门禁审批",
    approve: "批准通过",
    reject: "驳回",
    cancel: "中止任务",
    notePlaceholder: "可选审批意见或驳回原因…",
    runsTitle: "工作流运行记录",
    filterAll: "全部",
    filterActive: "仅活跃",
    emptyTitle: "还没有 V2.1 持久工作流记录",
    emptyBody: "在 ChatGPT / Claude / Gemini 里通过 MCP 发起任务（Chat → Synrex → Agent），或直接点下方按钮，免 API Key 调用本机订阅 CLI 启动受控工作流（自动隔离 Worktree + 验证 + 审查卡）。",
    selectRun: "选择一条运行记录查看交付审查卡（DeliveryCard）、步骤时间线与验证证据。",
    stepsTitle: "执行步骤",
    deliveryTitle: "交付审查卡（DeliveryCard）",
    diffTitle: "代码变更范围",
    noDiff: "当前工作区未检测到文件变更。",
    verifyTitle: "验证证据",
    criticTitle: "异构 Critic 审查",
    nextAction: "建议下一步",
    leasesTitle: "活跃资源租约",
    noLeases: "当前无活跃资源租约。",
    modalTitle: "发起受控 V2.1 工作流",
    modalSub: "全程由 Synrex WorkflowRuntime 托管执行：隔离 Git Worktree、风险作用域守卫、验证命令、异构 Critic 与交付卡，无需 API Key。",
    goalLabel: "任务目标",
    goalPlaceholder: "例如：排查并修复 router 超时重试问题，跑通核心单测并输出变更审查卡",
    workspaceLabel: "项目根目录（allowedRoots）",
    policyLabel: "治理策略",
    policyGuarded: "门禁编码",
    policyDirect: "直接执行",
    policyResearch: "科研循环",
    workerLabel: "底层工兵 CLI（订阅免 Key）",
    noWorkers: "当前主机未启用本地 CLI 子代理（仍可执行验证命令，或在 config.jsonc 启用 subagents）。",
    criticLabel: "异构审查 Critic（Worker ≠ Critic）",
    criticAuto: "不额外指定",
    verifyLabel: "验证命令（可选）",
    verifyPlaceholder: "单条命令（不要含 && 或管道），如：pnpm test",
    isolateLabel: "在隔离 Git Worktree 中修改（强烈推荐，不污染主分支）",
    readOnlyLabel: "仅只读巡检（禁止修改文件）",
    approvalGateLabel: "完成后暂停等待手机端 L2 人工审批",
    startBtn: "启动受控工作流 →",
    starting: "启动中…",
    statusMap: {
      working: "运行中",
      waiting: "等待中",
      input_required: "待审批",
      completed: "已完成",
      failed: "失败",
      cancelled: "已取消",
    } as Record<WorkflowStatus, string>,
  },
} as const;

function WorkspacePicker({ locale, allowedRoots, value, onChange }: {
  locale: ConsoleLocale; allowedRoots: string[]; value: string; onChange: (path: string) => void;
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
    setResult(null);
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ depth: "2" });
      if (root) params.set("root", root);
      if (query.trim()) params.set("q", query.trim());
      void apiJson<WorkspaceBrowseResult>(`/console/api/workflows/browse?${params}`, { signal: controller.signal })
        .then((data) => { if (!controller.signal.aborted) setResult(data); })
        .catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 200);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [root, query]);
  const navigate = (path: string) => { setRoot(path); setQuery(""); };
  return <div className="ck-workspace-picker cw-field-full">
    <div className="ck-policy-pills" role="group" aria-label={t.workspaceLabel}>
      {["", ...allowedRoots].map((path) => <button key={path} type="button" title={path || t.allRoots}
        className={`cw-chip ${root === path ? "selected" : ""}`} aria-pressed={root === path} onClick={() => navigate(path)}>
        {path ? path.split(/[\\/]/).filter(Boolean).pop() || path : t.allRoots}
      </button>)}
      {result?.parentPath && <button type="button" className="cw-chip" onClick={() => navigate(result.parentPath!)}>{t.up}</button>}
    </div>
    <label className="cw-field"><span>{t.searchWorkspace}</span><input type="search" value={query} onChange={(e) => setQuery(e.target.value)} placeholder={t.searchWorkspace} /></label>
    <div className="ck-directory-list" aria-busy={loading}>
      {loading && <p role="status">{t.loading}</p>}
      {error && <p className="form-error" role="alert">{error}</p>}
      {!loading && !error && result?.entries.length === 0 && <p>{t.noDirectories}</p>}
      {result?.entries.map((entry) => <div key={entry.path} className={`ck-directory-row ${value === entry.path ? "selected" : ""}`}>
        <button type="button" className="ck-directory-select" aria-pressed={value === entry.path} onClick={() => onChange(entry.path)} title={entry.path}>
          <strong>{entry.name} {entry.isGitRepo && <span className="ck-policy-tag">Git</span>} {entry.isRos2Pkg && <span className="ck-policy-tag">ROS2</span>}</strong>
          <small>{entry.relativePath || entry.path}</small>
        </button>
        {entry.hasChildren && <button type="button" className="cw-chip" aria-label={`${t.enter} ${entry.name}`} onClick={() => navigate(entry.path)}>{t.enter}</button>}
      </div>)}
    </div>
    {result?.truncated && <small>{t.truncated}</small>}
    <label className="cw-field"><span>{t.workspaceLabel}</span><input required value={value} onChange={(e) => onChange(e.target.value)} placeholder={allowedRoots[0]} /></label>
  </div>;
}

function ModePicker({ locale, value, onChange }: { locale: ConsoleLocale; value: CouncilMode; onChange: (mode: CouncilMode) => void }) {
  const t = COPY[locale];
  return <div className="ck-policy-pills" role="group" aria-label={t.councilModeLabel}>
    {([ ["full", t.councilModeFull], ["debate", t.councilModeDebate], ["fast", t.councilModeFast] ] as const).map(([mode, label]) =>
      <button type="button" key={mode} className={`cw-chip ${mode === value ? "selected" : ""}`} aria-pressed={mode === value} onClick={() => onChange(mode)}>{label}</button>)}
  </div>;
}

function statusTone(status: string): string {
  if (status === "completed" || status === "passed" || status === "PASS" || status === "ready" || status === "dispatched") return "ok";
  if (status === "failed" || status === "blocked" || status === "BLOCK" || status === "cancelled") return "bad";
  return "pending";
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
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [councils, setCouncils] = useState<CouncilRecord[]>([]);
  const [leases, setLeases] = useState<ResourceLease[]>([]);
  const [listView, setListView] = useState<"runs" | "councils">("runs");
  const [selectedId, setSelectedId] = useState<string>("");
  const [selectedCouncilId, setSelectedCouncilId] = useState<string>("");
  const [detail, setDetail] = useState<WorkflowRunStatusView | null>(null);
  const [onlyActive, setOnlyActive] = useState(false);
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState(false);
  const [approvalNote, setApprovalNote] = useState("");
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [councilModalOpen, setCouncilModalOpen] = useState(false);

  // Council creation modal state
  const [councilPrompt, setCouncilPrompt] = useState("");
  const [councilParticipants, setCouncilParticipants] = useState<string[]>([]);
  const [councilMode, setCouncilMode] = useState<CouncilMode>("full");
  const [councilChair, setCouncilChair] = useState("");
  const [scopeMode, setScopeMode] = useState<"workspace" | "brainstorm">("workspace");
  const [steeringPrompt, setSteeringPrompt] = useState("");
  const [followupMode, setFollowupMode] = useState<CouncilMode | "">("");
  const [contractWorkspace, setContractWorkspace] = useState("");
  const [liveCouncil, setLiveCouncil] = useState<CouncilRecord | null>(null);

  // Editable frozen contract fields when inspecting a ready council
  const [contractGoal, setContractGoal] = useState("");
  const [contractPaths, setContractPaths] = useState("");
  const [contractMaxFiles, setContractMaxFiles] = useState("6");
  const [contractMaxLines, setContractMaxLines] = useState("240");
  const [contractVerify, setContractVerify] = useState("");
  const [contractWorker, setContractWorker] = useState("");
  const [contractCritic, setContractCritic] = useState("");
  const [contractIsolate, setContractIsolate] = useState(true);
  const [contractApproval, setContractApproval] = useState(true);
  const [hydratedCouncilKey, setHydratedCouncilKey] = useState("");

  // Dispatch modal form state
  const [goal, setGoal] = useState("");
  const [workspaceRoot, setWorkspaceRoot] = useState("");
  const [policy, setPolicy] = useState<WorkflowPolicy>("guarded-coding");
  const [workerTarget, setWorkerTarget] = useState("");
  const [criticTarget, setCriticTarget] = useState("");
  const [verifyCommand, setVerifyCommand] = useState("");
  const [isolatedWorktree, setIsolatedWorktree] = useState(true);
  const [readOnly, setReadOnly] = useState(false);
  const [requireApproval, setRequireApproval] = useState(false);
  const [allowedPathsText, setAllowedPathsText] = useState("");
  const [maxDiffFiles, setMaxDiffFiles] = useState("8");
  const [maxDiffLines, setMaxDiffLines] = useState("300");

  const loadAll = useCallback(async () => {
    try {
      const [cfg, runList, leaseList, councilList] = await Promise.all([
        apiJson<WorkflowConfig>("/console/api/workflows/config"),
        apiJson<{ runs: WorkflowRunRecord[] }>("/console/api/workflows/runs?includeTerminal=1"),
        apiJson<{ leases: ResourceLease[] }>("/console/api/workflows/leases"),
        apiJson<{ councils: CouncilRecord[] }>("/console/api/workflows/councils").catch(() => ({ councils: [] })),
      ]);
      setConfig(cfg);
      setRuns(runList.runs);
      setLeases(leaseList.leases);
      setCouncils(councilList.councils);
      setError("");

      setWorkspaceRoot((prev) => prev || cfg.allowedRoots[0] || "");
      const readyWorkers = cfg.workers.filter((w) => w.enabled && w.available);
      setWorkerTarget((prev) => prev || readyWorkers[0]?.id || "");
      if (readyWorkers.length >= 2) {
        setCriticTarget((prev) => prev || readyWorkers[1]!.id);
      }
      setCouncilParticipants((prev) => prev.length > 0 ? prev : readyWorkers.slice(0, 3).map((w) => w.id));
      setCouncilChair((prev) => prev || readyWorkers[0]?.id || "");
      setSelectedId((prev) => {
        if (prev && runList.runs.some((r) => r.runId === prev)) return prev;
        return runList.runs[0]?.runId ?? "";
      });
      setSelectedCouncilId((prev) => {
        if (prev && councilList.councils.some((c) => c.councilId === prev)) return prev;
        return councilList.councils[0]?.councilId ?? "";
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load workflow cockpit");
    }
  }, []);

  const loadDetail = useCallback(async (runId: string) => {
    if (!runId) { setDetail(null); return; }
    try {
      const view = await apiJson<WorkflowRunStatusView>(`/console/api/workflows/runs/${encodeURIComponent(runId)}`);
      setDetail(view);
    } catch {
      setDetail(null);
    }
  }, []);

  useEffect(() => {
    void loadAll();
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadAll();
    }, 5000);
    return () => window.clearInterval(timer);
  }, [loadAll]);

  useEffect(() => {
    if (!selectedId) { setDetail(null); return; }
    void loadDetail(selectedId);
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadDetail(selectedId);
    }, 4000);
    return () => window.clearInterval(timer);
  }, [selectedId, loadDetail]);

  async function handleApproval(runId: string, decision: "approve" | "reject") {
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
      if (selectedId === runId) await loadDetail(runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Approval action failed");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleCancel(runId: string) {
    setBusyAction(true);
    setError("");
    try {
      await apiJson(`/console/api/workflows/runs/${encodeURIComponent(runId)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Cancelled from Synrex Cockpit." }),
      });
      await loadAll();
      if (selectedId === runId) await loadDetail(runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Cancel failed");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleDispatch(e: FormEvent) {
    e.preventDefault();
    if (!goal.trim() || busyAction) return;
    setBusyAction(true);
    setError("");
    try {
      const created = await apiJson<{ run: WorkflowRunRecord }>("/console/api/workflows/runs", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          goal: goal.trim(),
          workspaceRoot,
          policy,
          workerTarget: workerTarget || undefined,
          criticTarget: policy === "guarded-coding" && criticTarget && criticTarget !== workerTarget ? criticTarget : undefined,
          verifyCommand: verifyCommand.trim() || undefined,
          isolatedWorktree: !readOnly && isolatedWorktree,
          writeMode: readOnly ? "read_only" : "workspace_write",
          requireApproval,
          guardrails: {
            ...(allowedPathsText.trim()
              ? { allowedPaths: allowedPathsText.split(/[,\n]/).map((s) => s.trim()).filter(Boolean) }
              : {}),
            ...(Number(maxDiffFiles) > 0 ? { maxDiffFiles: Number(maxDiffFiles) } : {}),
            ...(Number(maxDiffLines) > 0 ? { maxDiffLines: Number(maxDiffLines) } : {}),
          },
        }),
      });
      setGoal("");
      setVerifyCommand("");
      setDispatchOpen(false);
      await loadAll();
      setSelectedId(created.run.runId);
      await loadDetail(created.run.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to dispatch run");
    } finally {
      setBusyAction(false);
    }
  }

  const listedCouncil = councils.find((c) => c.councilId === selectedCouncilId) ?? null;
  const selectedCouncil = liveCouncil?.councilId === selectedCouncilId &&
    (!listedCouncil || liveCouncil.updatedAt >= listedCouncil.updatedAt) ? liveCouncil : listedCouncil;

  useEffect(() => {
    setSteeringPrompt("");
    setFollowupMode("");
    setContractWorkspace("");
  }, [selectedCouncilId]);

  useEffect(() => {
    if (!selectedCouncilId || selectedCouncil?.status !== "running") return;
    let stopped = false;
    let request = 0;
    let controller: AbortController | undefined;
    const poll = async () => {
      controller?.abort();
      controller = new AbortController();
      const current = ++request;
      try {
        const { council } = await apiJson<{ council: CouncilRecord }>(`/console/api/workflows/councils/${encodeURIComponent(selectedCouncilId)}`, { signal: controller.signal });
        if (!stopped && current === request) {
          setLiveCouncil(council);
          if (council.status !== "running") window.clearInterval(timer);
        }
      } catch (err) {
        if (!stopped && current === request && err instanceof Error && err.name !== "AbortError") setError(err.message);
      }
    };
    const timer = window.setInterval(() => void poll(), 2500);
    void poll();
    return () => { stopped = true; controller?.abort(); window.clearInterval(timer); };
  }, [selectedCouncilId, selectedCouncil?.status]);

  useEffect(() => {
    if (!selectedCouncil?.contract) return;
    const key = `${selectedCouncil.councilId}:${selectedCouncil.currentRound}`;
    if (hydratedCouncilKey === key) return;
    setHydratedCouncilKey(key);
    setContractGoal(selectedCouncil.contract.goal);
    setContractPaths(selectedCouncil.contract.allowedPaths.join(", "));
    setContractMaxFiles(String(selectedCouncil.contract.maxDiffFiles));
    setContractMaxLines(String(selectedCouncil.contract.maxDiffLines));
    setContractVerify(selectedCouncil.contract.verifyCommand ?? "");
    setContractWorker(selectedCouncil.contract.recommendedWorker ?? selectedCouncil.participants[0] ?? "");
    setContractCritic(selectedCouncil.contract.recommendedCritic ?? "");
    setContractIsolate(true);
    setContractApproval(true);
  }, [selectedCouncil, hydratedCouncilKey]);

  async function handleStartCouncil(e: FormEvent) {
    e.preventDefault();
    if (!councilPrompt.trim() || councilParticipants.length === 0 || busyAction || (scopeMode === "workspace" && !workspaceRoot.trim())) return;
    setBusyAction(true);
    setError("");
    try {
      const created = await apiJson<{ council: CouncilRecord }>("/console/api/workflows/councils", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          prompt: councilPrompt.trim(),
          workspaceRoot: scopeMode === "workspace" ? workspaceRoot.trim() : undefined,
          scopeMode,
          locale,
          participants: councilParticipants,
          mode: councilMode,
          chairTarget: councilMode !== "fast" && councilChair ? councilChair : undefined,
        }),
      });
      setCouncilPrompt("");
      setCouncilModalOpen(false);
      setListView("councils");
      setSelectedCouncilId(created.council.councilId);
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to start design council");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleCancelCouncil(councilId: string) {
    setBusyAction(true);
    setError("");
    try {
      await apiJson(`/console/api/workflows/councils/${encodeURIComponent(councilId)}/cancel`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ reason: "Cancelled from Synrex Cockpit." }),
      });
      await loadAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to cancel council");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleDispatchCouncil(councilId: string) {
    if (busyAction || (selectedCouncil?.scopeMode === "brainstorm" && !contractWorkspace.trim())) return;
    setBusyAction(true);
    setError("");
    try {
      const dispatched = await apiJson<{ run: WorkflowRunRecord }>(`/console/api/workflows/councils/${encodeURIComponent(councilId)}/dispatch`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          goal: contractGoal.trim() || undefined,
          workspaceRoot: selectedCouncil?.scopeMode === "brainstorm" ? contractWorkspace.trim() : undefined,
          allowedPaths: contractPaths.split(/[,\n]/).map((s) => s.trim()).filter(Boolean),
          maxDiffFiles: Number(contractMaxFiles) > 0 ? Number(contractMaxFiles) : undefined,
          maxDiffLines: Number(contractMaxLines) > 0 ? Number(contractMaxLines) : undefined,
          verifyCommand: contractVerify.trim(),
          workerTarget: contractWorker || undefined,
          criticTarget: contractCritic && contractCritic !== contractWorker ? contractCritic : "",
          isolatedWorktree: contractIsolate,
          requireApproval: contractApproval,
        }),
      });
      setListView("runs");
      setSelectedId(dispatched.run.runId);
      await loadAll();
      await loadDetail(dispatched.run.runId);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to dispatch frozen contract");
    } finally {
      setBusyAction(false);
    }
  }

  async function handleFollowup(e: FormEvent) {
    e.preventDefault();
    if (!selectedCouncil || selectedCouncil.status !== "ready" || busyAction || !steeringPrompt.trim()) return;
    setBusyAction(true);
    setError("");
    try {
      const { council } = await apiJson<{ council: CouncilRecord }>(`/console/api/workflows/councils/${encodeURIComponent(selectedCouncil.councilId)}/followup`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ steeringPrompt: steeringPrompt.trim(), expectedRound: selectedCouncil.currentRound, mode: followupMode || undefined }),
      });
      setLiveCouncil(council);
      setCouncils((prev) => prev.map((c) => c.councilId === council.councilId ? council : c));
      setSteeringPrompt("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusyAction(false); }
  }

  const nodes = config?.nodes ?? [];
  const onlineNodes = nodes.filter((n) => n.health === "online").length;
  const activeRuns = runs.filter((r) => ["working", "waiting", "input_required"].includes(r.status));
  const pendingApprovals = runs.filter((r) => r.status === "input_required");
  const visibleRuns = onlyActive ? activeRuns : runs;
  const enabledWorkers = (config?.workers ?? []).filter((w) => w.enabled && w.available);

  return (
    <div className="ck-wrap">
      <div className="ck-header">
        <div>
          <h1>{t.title}</h1>
          <p>{t.subtitle}</p>
        </div>
        <div className="ck-header-actions">
          <div className="ck-stats">
            <button type="button" className="ck-stat-pill" onClick={onOpenNodes}>
              <span className={`cw-dot ${onlineNodes > 0 ? "ok" : "warn"}`} />
              <span>{t.nodesOnline}</span>
              <strong>{onlineNodes}/{nodes.length}</strong>
            </button>
            <span className="ck-stat-pill">
              <span>{t.activeRuns}</span>
              <strong>{activeRuns.length}</strong>
            </span>
            {pendingApprovals.length > 0 && (
              <span className="ck-stat-pill warn">
                <span>{t.approvalsNeeded}</span>
                <strong>{pendingApprovals.length}</strong>
              </span>
            )}
            <span className="ck-stat-pill">
              <span>{t.leasesHeld}</span>
              <strong>{leases.length}</strong>
            </span>
          </div>
          <div className="ck-action-btns">
            {config?.councilAvailable !== false && (
              <button type="button" className="ck-secondary-btn" onClick={() => setCouncilModalOpen(true)}>
                {t.councilBtn}
              </button>
            )}
            <button type="button" className="cw-primary-btn" onClick={() => setDispatchOpen(true)}>
              {t.dispatchBtn}
            </button>
          </div>
        </div>
      </div>

      {error && <div className="error-banner" role="alert">{error}</div>}

      {pendingApprovals.length > 0 && (
        <section className="ck-approvals">
          <div className="ck-approvals-head">
            <span className="cw-dot warn" />
            <strong>{t.pendingApprovalsTitle} ({pendingApprovals.length})</strong>
          </div>
          {pendingApprovals.map((run) => (
            <div key={run.runId} className="ck-approval-row">
              <div className="grow">
                <div className="ck-approval-title">
                  <span className="badge badge-pending">{run.pendingApproval?.tier ?? "L2"}</span>
                  <strong>{run.pendingApproval?.reason ?? run.summary ?? run.runId}</strong>
                </div>
                <small>{run.workspaceRoot} · <code>{run.runId}</code></small>
              </div>
              <div className="ck-approval-btns">
                <button type="button" className="ck-btn-ok" disabled={busyAction} onClick={() => void handleApproval(run.runId, "approve")}>
                  ✓ {t.approve}
                </button>
                <button type="button" className="ck-btn-bad" disabled={busyAction} onClick={() => void handleApproval(run.runId, "reject")}>
                  × {t.reject}
                </button>
              </div>
            </div>
          ))}
        </section>
      )}

      {runs.length === 0 && councils.length === 0 ? (
        <section className="ck-empty">
          <div className="cw-hero-logo">S</div>
          <h2>{t.emptyTitle}</h2>
          <p>{t.emptyBody}</p>
          <div className="ck-action-btns">
            {config?.councilAvailable !== false && (
              <button type="button" className="ck-secondary-btn" onClick={() => setCouncilModalOpen(true)}>
                {t.councilBtn}
              </button>
            )}
            <button type="button" className="cw-primary-btn" onClick={() => setDispatchOpen(true)}>
              {t.dispatchBtn}
            </button>
          </div>
        </section>
      ) : (
        <div className="ck-grid">
          <section className="panel ck-list-panel">
            <div className="panel-header">
              <div className="usage-range" role="group">
                <button type="button" className={listView === "runs" ? "selected" : ""} onClick={() => setListView("runs")}>
                  {t.runsTab} ({runs.length})
                </button>
                <button type="button" className={listView === "councils" ? "selected" : ""} onClick={() => setListView("councils")}>
                  {t.councilsTab} ({councils.length})
                </button>
              </div>
              {listView === "runs" && (
                <div className="usage-range" role="group">
                  <button type="button" className={!onlyActive ? "selected" : ""} onClick={() => setOnlyActive(false)}>{t.filterAll}</button>
                  <button type="button" className={onlyActive ? "selected" : ""} onClick={() => setOnlyActive(true)}>{t.filterActive}</button>
                </div>
              )}
            </div>
            <div className="ck-run-list">
              {listView === "runs" ? (
                <>
                  {visibleRuns.map((run) => {
                    const folder = run.workspaceRoot.split("/").filter(Boolean).pop() ?? run.workspaceRoot;
                    return (
                      <button
                        key={run.runId}
                        type="button"
                        className={`ck-run-item ${run.runId === selectedId ? "active" : ""}`}
                        onClick={() => setSelectedId(run.runId)}
                      >
                        <div className="ck-run-top">
                          <span className={`badge badge-${statusTone(run.status)}`}><i />{t.statusMap[run.status] ?? run.status}</span>
                          <span className="ck-policy-tag">{run.policy}</span>
                          <span className="ck-run-time">{shortTime(run.updatedAt, locale)}</span>
                        </div>
                        <strong className="ck-run-title">{run.summary || run.steps[0]?.title || run.runId}</strong>
                        <div className="ck-run-meta">
                          <span>{folder}</span>
                          <span>· {Math.min(run.currentStepIndex + 1, run.steps.length)}/{run.steps.length}</span>
                          {run.nodeAlias && <span>· {run.nodeAlias}</span>}
                        </div>
                      </button>
                    );
                  })}
                  {visibleRuns.length === 0 && <div className="blank"><span>◌</span><p>{t.emptyTitle}</p></div>}
                </>
              ) : (
                <>
                  {councils.map((council) => {
                    const folder = council.scopeMode === "brainstorm" || !council.workspaceRoot
                      ? t.brainstormScope
                      : (council.workspaceRoot.split("/").filter(Boolean).pop() ?? council.workspaceRoot);
                    return (
                      <button
                        key={council.councilId}
                        type="button"
                        className={`ck-run-item ${council.councilId === selectedCouncilId ? "active" : ""}`}
                        onClick={() => setSelectedCouncilId(council.councilId)}
                      >
                        <div className="ck-run-top">
                          <span className={`badge badge-${statusTone(council.status)}`}><i />{t.councilStatusMap[council.status] ?? council.status}</span>
                          <span className="ck-policy-tag">{council.mode}</span>
                          <span className="ck-run-time">{shortTime(council.updatedAt, locale)}</span>
                        </div>
                        <strong className="ck-run-title">{council.contract?.title || council.prompt.slice(0, 80)}</strong>
                        <div className="ck-run-meta">
                          <span>{folder}</span>
                          <span>· {council.participants.join(" + ")}</span>
                        </div>
                      </button>
                    );
                  })}
                  {councils.length === 0 && <div className="blank"><span>◌</span><p>{t.councilEmpty}</p></div>}
                </>
              )}
            </div>
          </section>

          <section className="panel ck-detail-panel">
            {listView === "councils" ? (
              selectedCouncil ? (
                <div className="ck-detail">
                  {selectedCouncil.status === "running" && <div className="ck-live-progress" role="status" aria-live="polite">
                    <span className="ck-policy-tag">{t.round(selectedCouncil.currentRound)} · {selectedCouncil.phase === "critique" ? t.critiquePhase : selectedCouncil.phase === "round2" ? t.chairPhase : t.blindPhase}</span>
                    <div className="ck-policy-pills">
                      {selectedCouncil.participants.map((target) => {
                        const proposal = selectedCouncil.proposals.find((p) => p.target === target);
                        const critique = selectedCouncil.peerCritiques.find((p) => p.reviewerTarget === target);
                        const inCritique = selectedCouncil.phase === "critique" && proposal?.status === "completed";
                        const finished = inCritique ? critique : proposal;
                        const failed = inCritique ? Boolean(critique?.error) : proposal?.status === "failed";
                        return <span key={target} className={`badge badge-${finished ? failed ? "bad" : "ok" : "pending"}`}>
                          {target} {finished ? failed ? `✕ ${t.failed}` : `✓ ${Math.round(finished.durationMs / 1000)}s` : `⏳ ${t.thinking}`}
                        </span>;
                      })}
                      {selectedCouncil.phase === "round2" && <span className="badge badge-pending">{t.chair} · {selectedCouncil.chairTarget || selectedCouncil.participants[0]} ⏳ {t.thinking}</span>}
                    </div>
                  </div>}
                  <div className="ck-detail-head">
                    <div className="grow">
                      <div className="ck-detail-badges">
                        <span className={`badge badge-${statusTone(selectedCouncil.status)}`}><i />{t.councilStatusMap[selectedCouncil.status] ?? selectedCouncil.status}</span>
                        <span className="ck-policy-tag">{t.readOnly}</span>
                        <span className="ck-policy-tag">{selectedCouncil.mode}</span>
                        {selectedCouncil.chairTarget && <span className="ck-policy-tag">{t.chair}: {selectedCouncil.chairTarget}</span>}
                      </div>
                      <h2>{selectedCouncil.contract?.title || selectedCouncil.prompt.slice(0, 80)}</h2>
                      <p className="ck-detail-goal">{selectedCouncil.prompt}</p>
                      <div className="ck-detail-sub">
                        <code>{selectedCouncil.councilId}</code>
                        <span>· {selectedCouncil.scopeMode === "brainstorm" || !selectedCouncil.workspaceRoot ? t.brainstormScope : selectedCouncil.workspaceRoot}</span>
                        <span>· {selectedCouncil.participants.join(", ")}</span>
                      </div>
                    </div>
                    {selectedCouncil.status === "running" && (
                      <button type="button" className="ck-btn-bad" disabled={busyAction} onClick={() => void handleCancelCouncil(selectedCouncil.councilId)}>
                        {t.cancel}
                      </button>
                    )}
                    {selectedCouncil.dispatchedRunId && (
                      <button
                        type="button"
                        className="cw-primary-btn"
                        onClick={() => {
                          setListView("runs");
                          setSelectedId(selectedCouncil.dispatchedRunId!);
                          void loadDetail(selectedCouncil.dispatchedRunId!);
                        }}
                      >
                        {t.councilOpenRunBtn}
                      </button>
                    )}
                  </div>

                  {selectedCouncil.error && <div className="error-banner">{selectedCouncil.error}</div>}

                  {selectedCouncil.proposals.length > 0 && (
                    <div className="ck-section">
                      <h3>{t.councilProposalsTitle}</h3>
                      <div className="ck-proposal-grid">
                        {selectedCouncil.proposals.map((p) => {
                          const label = p.anonLabel || Object.entries(selectedCouncil.labelMap).find(([, target]) => target === p.target)?.[0];
                          return (
                          <div key={p.target} className="ck-mini-card">
                            <div className="ck-run-top">
                              <strong className="ck-reveal">{label ? `${label} · ${p.target}` : p.target}</strong>
                              <span className={`badge badge-${statusTone(p.status)}`}><i />{p.status === "completed" ? t.completed : t.failed}</span>
                              <span className="ck-run-time">{Math.round(p.durationMs / 1000)}s</span>
                            </div>
                            {p.error ? (
                              <p className="form-error">{p.error}</p>
                            ) : (
                              <>
                                <div><strong>{t.rootCause}</strong><p className="ck-clamp-two">{p.rootCause}</p></div>
                                <div><strong>{t.minimalPlan}</strong>
                                  {p.planSteps?.length ? <ol className="ck-scan-list">{p.planSteps.slice(0, 5).map((step, i) => <li key={i}>{step}</li>)}</ol>
                                    : <p className="ck-step-note">{p.minimalPlan.length > 220 ? `${p.minimalPlan.slice(0, 219)}…` : p.minimalPlan}</p>}
                                </div>
                                {p.allowedPaths.length > 0 && (
                                  <div><strong>{t.paths}</strong><div className="ck-policy-pills">
                                    {p.allowedPaths.map((fp) => <code key={fp} className="ck-policy-tag">{fp}</code>)}
                                  </div></div>
                                )}
                                {p.risks.length > 0 && (
                                  <div><strong>{t.risks}</strong><ul className="ck-scan-list">{p.risks.slice(0, 3).map((risk, i) => <li key={i}>{risk}</li>)}</ul></div>
                                )}
                                {p.verifyCommand && <small><strong>{t.verify}:</strong> <code>{p.verifyCommand}</code></small>}
                              </>
                            )}
                            <details className="ck-full-details"><summary>{t.fullDetails}</summary>
                              <p className="ck-step-note">{p.minimalPlan}</p>
                              {p.rawText && <pre>{p.rawText}</pre>}
                            </details>
                          </div>
                        ); })}
                      </div>
                    </div>
                  )}

                  {selectedCouncil.peerCritiques.length > 0 && <details className="ck-section ck-full-details">
                    <summary>{t.peerCritiques} ({selectedCouncil.peerCritiques.length})</summary>
                    <div className="ck-proposal-grid">{selectedCouncil.peerCritiques.map((critique, i) => <div className="ck-mini-card" key={i}>
                      <strong>{critique.reviewerLabel} → {critique.targetLabel}</strong>
                      {critique.error ? <p className="form-error">{critique.error}</p> : <>
                        <p><strong>{t.strongest}:</strong> {critique.strongest}</p>
                        <p><strong>{t.fatalFlaw}:</strong> {critique.fatalFlaw}</p>
                        <p><strong>{t.ranking}:</strong> {critique.ranking.join(" → ")}</p>
                      </>}
                    </div>)}</div>
                  </details>}
                  {selectedCouncil.rounds.length > 0 && <details className="ck-section ck-full-details">
                    <summary>{t.history} ({t.round(1)}–{selectedCouncil.rounds.at(-1)?.roundNo})</summary>
                    {selectedCouncil.rounds.map((round) => <article className="ck-history-round" key={round.roundNo}>
                      <h3>{t.round(round.roundNo)}</h3>
                      <p className="ck-step-note">{round.steeringPrompt || selectedCouncil.prompt}</p>
                      <p>{round.contract?.summary || "—"}</p>
                      {!!round.contract?.disagreements.length && <><strong>{t.councilDisagreementsTitle}</strong><ul className="ck-scan-list">{round.contract.disagreements.map((d, i) => <li key={i}>{d}</li>)}</ul></>}
                    </article>)}
                  </details>}

                  {selectedCouncil.contract && (
                    <>
                      {!!selectedCouncil.contract.unanimous?.length && <div className="ck-mini-card">
                        <strong>{t.consensus}</strong><ul className="ck-scan-list">{selectedCouncil.contract.unanimous.map((point, i) => <li key={i}>{point}</li>)}</ul>
                      </div>}
                      {selectedCouncil.contract.disagreements.length > 0 && (
                        <div className="ck-inline-approve">
                          <p><strong>{t.councilDisagreementsTitle}</strong></p>
                          <ul className="ck-file-list">
                            {selectedCouncil.contract.disagreements.map((d, i) => (
                              <li key={i} style={{ fontSize: 12.5, color: "var(--warn-ink)" }}>• {d}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {selectedCouncil.status === "ready" && <form className="ck-steering" onSubmit={handleFollowup}>
                        <label className="cw-field"><span>{t.steering}</span>
                          <textarea className="ck-textarea" rows={3} maxLength={8000} required value={steeringPrompt} onChange={(e) => setSteeringPrompt(e.target.value)} placeholder={t.steeringPlaceholder} />
                        </label>
                        <label className="cw-field"><span>{t.councilModeLabel}</span>
                          <select value={followupMode} onChange={(e) => setFollowupMode(e.target.value as CouncilMode | "")}>
                            <option value="">{t.keepMode}</option><option value="full">{t.councilModeFull}</option><option value="debate">{t.councilModeDebate}</option><option value="fast">{t.councilModeFast}</option>
                          </select>
                        </label>
                        <button type="submit" className="ck-secondary-btn" disabled={busyAction || !steeringPrompt.trim()}>{busyAction ? t.starting : t.nextRound(selectedCouncil.currentRound + 1)}</button>
                      </form>}

                      <div className="ck-section">
                        <h3>{t.councilContractTitle}</h3>
                        <p className="ck-detail-goal">{selectedCouncil.contract.summary}</p>
                        {selectedCouncil.status === "ready" ? (
                          <div className="cw-form-grid" style={{ marginTop: 12 }}>
                            {selectedCouncil.scopeMode === "brainstorm" && <WorkspacePicker key={selectedCouncil.councilId} locale={locale} allowedRoots={config?.allowedRoots ?? []} value={contractWorkspace} onChange={setContractWorkspace} />}
                            <label className="cw-field cw-field-full">
                              <span>{t.goalLabel}</span>
                              <textarea
                                className="ck-textarea"
                                rows={3}
                                value={contractGoal}
                                onChange={(e) => setContractGoal(e.target.value)}
                              />
                            </label>
                            <label className="cw-field cw-field-full">
                              <span>{t.allowedPaths}</span>
                              <input value={contractPaths} onChange={(e) => setContractPaths(e.target.value)} placeholder="src/multinode/router.ts" />
                            </label>
                            <label className="cw-field">
                              <span>{t.maxFiles}</span>
                              <input type="number" min={1} max={200} value={contractMaxFiles} onChange={(e) => setContractMaxFiles(e.target.value)} />
                            </label>
                            <label className="cw-field">
                              <span>{t.maxLines}</span>
                              <input type="number" min={10} max={20000} value={contractMaxLines} onChange={(e) => setContractMaxLines(e.target.value)} />
                            </label>
                            <label className="cw-field cw-field-full">
                              <span>{t.verifyLabel}</span>
                              <input value={contractVerify} onChange={(e) => setContractVerify(e.target.value)} placeholder={t.verifyPlaceholder} />
                            </label>
                            <label className="cw-field">
                              <span>{t.workerLabel}</span>
                              <select value={contractWorker} onChange={(e) => setContractWorker(e.target.value)}>
                                {enabledWorkers.map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
                              </select>
                            </label>
                            <label className="cw-field">
                              <span>{t.criticLabel}</span>
                              <select value={contractCritic} onChange={(e) => setContractCritic(e.target.value)}>
                                <option value="">{t.criticAuto}</option>
                                {enabledWorkers.filter((w) => w.id !== contractWorker).map((w) => (
                                  <option key={w.id} value={w.id}>{w.id}</option>
                                ))}
                              </select>
                            </label>
                            <label className="cw-check cw-field-full">
                              <input type="checkbox" checked={contractIsolate} onChange={(e) => setContractIsolate(e.target.checked)} />
                              <span>{t.isolateLabel}</span>
                            </label>
                            <label className="cw-check cw-field-full">
                              <input type="checkbox" checked={contractApproval} onChange={(e) => setContractApproval(e.target.checked)} />
                              <span>{t.approvalGateLabel}</span>
                            </label>
                            <div className="cw-field-full" style={{ display: "flex", justifyContent: "flex-end", marginTop: 4 }}>
                              <button
                                type="button"
                                className="cw-primary-btn"
                                disabled={busyAction || !contractGoal.trim() || (selectedCouncil.scopeMode === "brainstorm" && !contractWorkspace.trim())}
                                onClick={() => void handleDispatchCouncil(selectedCouncil.councilId)}
                              >
                                {busyAction ? t.starting : t.councilFreezeBtn}
                              </button>
                            </div>
                          </div>
                        ) : (
                          <div className="ck-card-grid" style={{ marginTop: 10 }}>
                            <div className="ck-mini-card">
                              <span className="ck-mini-lbl">{t.paths}</span>
                              <code>{selectedCouncil.contract.allowedPaths.join(", ") || t.unrestricted}</code>
                            </div>
                            <div className="ck-mini-card">
                              <span className="ck-mini-lbl">{t.budgetRoles}</span>
                              <small>{t.maxFiles}: {selectedCouncil.contract.maxDiffFiles} · {t.maxLines}: {selectedCouncil.contract.maxDiffLines} · {t.worker}: {selectedCouncil.contract.recommendedWorker ?? "—"} · {t.critic}: {selectedCouncil.contract.recommendedCritic ?? "—"}</small>
                            </div>
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </div>
              ) : (
                <div className="blank"><span>◌</span><p>{t.councilEmpty}</p></div>
              )
            ) : detail ? (
              <div className="ck-detail">
                <div className="ck-detail-head">
                  <div className="grow">
                    <div className="ck-detail-badges">
                      <span className={`badge badge-${statusTone(detail.run.status)}`}><i />{t.statusMap[detail.run.status] ?? detail.run.status}</span>
                      <span className="ck-policy-tag">{detail.run.policy}</span>
                      <span className={`ck-risk-tag risk-${detail.deliveryCard.riskLevel}`}>risk: {detail.deliveryCard.riskLevel}</span>
                    </div>
                    <h2>{detail.workflow.title}</h2>
                    <p className="ck-detail-goal">{detail.workflow.goal}</p>
                    <div className="ck-detail-sub">
                      <code>{detail.run.runId}</code>
                      <span>· {detail.run.workspaceRoot}</span>
                    </div>
                  </div>
                  {["working", "waiting", "input_required"].includes(detail.run.status) && (
                    <button type="button" className="ck-btn-bad" disabled={busyAction} onClick={() => void handleCancel(detail.run.runId)}>
                      {t.cancel}
                    </button>
                  )}
                </div>

                {detail.run.status === "input_required" && (
                  <div className="ck-inline-approve">
                    <p><strong>{detail.run.pendingApproval?.tier ?? "L2"}:</strong> {detail.run.pendingApproval?.reason ?? detail.deliveryCard.nextAction}</p>
                    <div className="ck-approve-controls">
                      <input
                        className="filter"
                        style={{ flex: 1 }}
                        value={approvalNote}
                        onChange={(e) => setApprovalNote(e.target.value)}
                        placeholder={t.notePlaceholder}
                      />
                      <button type="button" className="ck-btn-ok" disabled={busyAction} onClick={() => void handleApproval(detail.run.runId, "approve")}>
                        ✓ {t.approve}
                      </button>
                      <button type="button" className="ck-btn-bad" disabled={busyAction} onClick={() => void handleApproval(detail.run.runId, "reject")}>
                        × {t.reject}
                      </button>
                    </div>
                  </div>
                )}

                <div className="ck-section">
                  <h3>{t.stepsTitle}</h3>
                  <div className="ck-steps">
                    {detail.run.steps.map((step, idx) => {
                      const out = detail.run.stepOutcomes.find((o) => o.stepId === step.id);
                      const isCurrent = idx === detail.run.currentStepIndex && detail.run.status === "working";
                      const st = out?.status ?? (isCurrent ? "working" : "pending");
                      return (
                        <div key={step.id} className={`ck-step-row st-${st}`}>
                          <span className={`cw-dot ${st === "completed" ? "ok" : st === "failed" ? "bad" : isCurrent ? "ok" : "warn"}`} />
                          <div className="grow">
                            <strong>{step.title ?? `${step.kind} (${step.id})`}</strong>
                            <small>
                              {step.kind}
                              {step.target ? ` · ${step.target}` : ""}
                              {step.criticTarget ? ` · critic: ${step.criticTarget}` : ""}
                              {step.command ? ` · ${step.command}` : ""}
                              {out?.exitCode !== undefined ? ` · exit ${out.exitCode}` : ""}
                              {out?.criticDecision ? ` · ${out.criticDecision} (block:${out.criticBlocks ?? 0} nit:${out.criticNits ?? 0})` : ""}
                            </small>
                            {out?.summary && <p className="ck-step-note">{out.summary}</p>}
                            {out?.error && <p className="form-error">{out.error}</p>}
                          </div>
                          <span className="ck-step-badge">{st}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>

                <div className="ck-section">
                  <h3>{t.deliveryTitle}</h3>
                  <div className="ck-card-grid">
                    <div className="ck-mini-card">
                      <span className="ck-mini-lbl">{t.diffTitle}</span>
                      <strong>
                        {detail.deliveryCard.diff.changedFiles.length} files
                        {" · "}
                        <span className="ck-add">+{detail.deliveryCard.diff.addedLines}</span>
                        {" / "}
                        <span className="ck-del">-{detail.deliveryCard.diff.deletedLines}</span>
                      </strong>
                      {detail.deliveryCard.diff.changedFiles.length > 0 ? (
                        <ul className="ck-file-list">
                          {detail.deliveryCard.diff.changedFiles.slice(0, 8).map((f) => <li key={f}><code>{f}</code></li>)}
                        </ul>
                      ) : <small>{t.noDiff}</small>}
                    </div>

                    <div className="ck-mini-card">
                      <span className="ck-mini-lbl">{t.criticTitle}</span>
                      <strong>
                        <span className={`badge badge-${statusTone(detail.deliveryCard.critic.status)}`}>
                          <i />{detail.deliveryCard.critic.status}
                        </span>
                        {detail.deliveryCard.critic.target ? ` · ${detail.deliveryCard.critic.target}` : ""}
                      </strong>
                      <small>
                        BLOCK: {detail.deliveryCard.critic.blockingCount} · NIT: {detail.deliveryCard.critic.nitCount}
                        {" · "}rework: {detail.deliveryCard.reworkRounds}
                      </small>
                      {detail.deliveryCard.critic.summary && <p className="ck-step-note">{detail.deliveryCard.critic.summary}</p>}
                    </div>

                    <div className="ck-mini-card ck-mini-full">
                      <span className="ck-mini-lbl">{t.verifyTitle} · {detail.deliveryCard.verification.goalStatus}</span>
                      {detail.deliveryCard.verification.checksRun.length > 0 ? (
                        <div className="ck-checks">
                          {detail.deliveryCard.verification.checksRun.map((chk, idx) => (
                            <div key={idx} className="ck-check-row">
                              <span className={`badge badge-${statusTone(chk.status)}`}><i />{chk.status}</span>
                              <code>{chk.command ?? chk.stepId}</code>
                              {chk.exitCode !== undefined && <small>exit {chk.exitCode}</small>}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <small>{detail.deliveryCard.nextAction}</small>
                      )}
                    </div>

                    {detail.deliveryCard.diff.diffPreview && (
                      <div className="ck-mini-full">
                        <details className="cw-diff" open>
                          <summary>{t.diffTitle} · {detail.deliveryCard.diff.changedFiles.length} files (+{detail.deliveryCard.diff.addedLines}/-{detail.deliveryCard.diff.deletedLines})</summary>
                          <div className="cw-diff-body">
                            {detail.deliveryCard.diff.diffPreview.split("\n").map((line, idx) => {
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
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ) : (
              <div className="blank"><span>◌</span><p>{t.selectRun}</p></div>
            )}
          </section>
        </div>
      )}

      {leases.length > 0 && (
        <section className="panel">
          <div className="panel-header"><div><h3>{t.leasesTitle}</h3></div></div>
          {leases.map((lease) => (
            <div key={lease.leaseId} className="list-row">
              <span className="round-symbol">⌘</span>
              <div className="grow">
                <strong><code>{lease.resourceKey}</code></strong>
                <small>holder: {lease.holderId} · node: {lease.nodeId ?? "local"} · capacity: {lease.capacity}</small>
              </div>
              <time>exp {shortTime(lease.expiresAt, locale)}</time>
            </div>
          ))}
        </section>
      )}

      {dispatchOpen && (
        <div className="cw-modal-bg" onClick={() => setDispatchOpen(false)}>
          <form className="cw-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} onSubmit={handleDispatch}>
            <div className="cw-modal-head">
              <div>
                <h2>{t.modalTitle}</h2>
                <p>{t.modalSub}</p>
              </div>
              <button type="button" className="cw-icon-btn" onClick={() => setDispatchOpen(false)} aria-label={t.close}>×</button>
            </div>

            <div className="cw-form-grid">
              <label className="cw-field cw-field-full">
                <span>{t.goalLabel}</span>
                <textarea
                  className="ck-textarea"
                  rows={3}
                  required
                  value={goal}
                  onChange={(e) => setGoal(e.target.value)}
                  placeholder={t.goalPlaceholder}
                />
              </label>

              <WorkspacePicker locale={locale} allowedRoots={config?.allowedRoots ?? []} value={workspaceRoot} onChange={setWorkspaceRoot} />

              <div className="cw-field cw-field-full">
                <span>{t.policyLabel}</span>
                <div className="ck-policy-pills">
                  {([
                    ["guarded-coding", t.policyGuarded],
                    ["direct", t.policyDirect],
                    ["research-iteration", t.policyResearch],
                  ] as const).map(([val, label]) => (
                    <button
                      key={val}
                      type="button"
                      className={`cw-chip ${policy === val ? "selected" : ""}`}
                      onClick={() => setPolicy(val)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="cw-field cw-field-full">
                <span>{t.workerLabel}</span>
                {enabledWorkers.length > 0 ? (
                  <div className="ck-policy-pills">
                    {enabledWorkers.map((w) => (
                      <button
                        key={w.id}
                        type="button"
                        className={`cw-chip ${workerTarget === w.id ? "selected" : ""}`}
                        onClick={() => {
                          setWorkerTarget(w.id);
                          if (criticTarget === w.id) {
                            const alt = enabledWorkers.find((x) => x.id !== w.id);
                            setCriticTarget(alt?.id ?? "");
                          }
                        }}
                      >
                        <span className="cw-dot ok" />
                        {w.id}
                      </button>
                    ))}
                  </div>
                ) : (
                  <small style={{ color: "var(--ink-3)", fontWeight: 400 }}>{t.noWorkers}</small>
                )}
              </div>

              {policy === "guarded-coding" && enabledWorkers.length >= 2 && (
                <label className="cw-field cw-field-full">
                  <span>{t.criticLabel}</span>
                  <select value={criticTarget} onChange={(e) => setCriticTarget(e.target.value)}>
                    <option value="">{t.criticAuto}</option>
                    {enabledWorkers.filter((w) => w.id !== workerTarget).map((w) => (
                      <option key={w.id} value={w.id}>{w.id}</option>
                    ))}
                  </select>
                </label>
              )}

              <label className="cw-field cw-field-full">
                <span>{t.verifyLabel}</span>
                <input
                  value={verifyCommand}
                  onChange={(e) => setVerifyCommand(e.target.value)}
                  placeholder={t.verifyPlaceholder}
                />
              </label>

              <label className="cw-check cw-field-full">
                <input type="checkbox" checked={isolatedWorktree} disabled={readOnly} onChange={(e) => setIsolatedWorktree(e.target.checked)} />
                <span>{t.isolateLabel}</span>
              </label>

              <label className="cw-check cw-field-full">
                <input type="checkbox" checked={readOnly} onChange={(e) => setReadOnly(e.target.checked)} />
                <span>{t.readOnlyLabel}</span>
              </label>

              <label className="cw-check cw-field-full">
                <input type="checkbox" checked={requireApproval} onChange={(e) => setRequireApproval(e.target.checked)} />
                <span>{t.approvalGateLabel}</span>
              </label>

              <details className="cw-field cw-field-full">
                <summary style={{ cursor: "pointer", fontSize: 12, color: "var(--ink-2)" }}>
                  {locale === "zh" ? "高级防失控护栏（限制改动范围与行数）" : "Scope Guardrails (anti-spiral limits)"}
                </summary>
                <div className="cw-form-grid" style={{ marginTop: 10 }}>
                  <label className="cw-field cw-field-full">
                    <span>{locale === "zh" ? "允许修改路径白名单（逗号分隔，留空不限）" : "Allowed paths (comma-separated)"}</span>
                    <input value={allowedPathsText} onChange={(e) => setAllowedPathsText(e.target.value)} placeholder="src/multinode, src/ui" />
                  </label>
                  <label className="cw-field">
                    <span>{locale === "zh" ? "最多修改文件数" : "Max diff files"}</span>
                    <input type="number" min={1} max={200} value={maxDiffFiles} onChange={(e) => setMaxDiffFiles(e.target.value)} />
                  </label>
                  <label className="cw-field">
                    <span>{locale === "zh" ? "最多修改行数" : "Max diff lines"}</span>
                    <input type="number" min={10} max={20000} value={maxDiffLines} onChange={(e) => setMaxDiffLines(e.target.value)} />
                  </label>
                </div>
              </details>
            </div>

            <div className="cw-modal-foot">
              <button type="submit" className="cw-primary-btn" disabled={busyAction || !goal.trim() || !workspaceRoot.trim()}>
                {busyAction ? t.starting : t.startBtn}
              </button>
            </div>
          </form>
        </div>
      )}

      {councilModalOpen && (
        <div className="cw-modal-bg" onClick={() => setCouncilModalOpen(false)}>
          <form className="cw-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()} onSubmit={handleStartCouncil}>
            <div className="cw-modal-head">
              <div>
                <h2>{t.councilModalTitle}</h2>
                <p>{t.councilModalSub}</p>
              </div>
              <button type="button" className="cw-icon-btn" onClick={() => setCouncilModalOpen(false)} aria-label={t.close}>×</button>
            </div>

            <div className="cw-form-grid">
              <label className="cw-field cw-field-full">
                <span>{t.councilPromptLabel}</span>
                <textarea
                  className="ck-textarea"
                  rows={3}
                  required
                  value={councilPrompt}
                  onChange={(e) => setCouncilPrompt(e.target.value)}
                  placeholder={t.councilPromptPlaceholder}
                />
              </label>

              <div className="cw-field cw-field-full">
                <span>{t.scopeLabel}</span>
                <div className="ck-policy-pills" role="group" aria-label={t.scopeLabel}>
                  {([ ["workspace", t.workspaceScope], ["brainstorm", t.brainstormScope] ] as const).map(([scope, label]) =>
                    <button key={scope} type="button" className={`cw-chip ${scopeMode === scope ? "selected" : ""}`} aria-pressed={scopeMode === scope} onClick={() => setScopeMode(scope)}>{label}</button>)}
                </div>
              </div>
              {scopeMode === "workspace" ? <WorkspacePicker locale={locale} allowedRoots={config?.allowedRoots ?? []} value={workspaceRoot} onChange={setWorkspaceRoot} /> : <p className="ck-detail-goal cw-field-full">{t.brainstormHelp}</p>}

              <div className="cw-field cw-field-full">
                <span>{t.councilParticipantsLabel}</span>
                {enabledWorkers.length > 0 ? (
                  <div className="ck-policy-pills">
                    {enabledWorkers.map((w) => {
                      const active = councilParticipants.includes(w.id);
                      return (
                        <button
                          key={w.id}
                          type="button"
                          className={`cw-chip ${active ? "selected" : ""}`}
                          onClick={() => {
                            setCouncilParticipants((prev) =>
                              prev.includes(w.id)
                                ? prev.filter((id) => id !== w.id)
                                : [...prev, w.id].slice(0, 4),
                            );
                          }}
                        >
                          <span className={`cw-dot ${active ? "ok" : "warn"}`} />
                          {w.id}
                        </button>
                      );
                    })}
                  </div>
                ) : (
                  <small style={{ color: "var(--ink-3)", fontWeight: 400 }}>{t.noWorkers}</small>
                )}
              </div>

              <div className="cw-field cw-field-full">
                <span>{t.councilModeLabel}</span>
                <ModePicker locale={locale} value={councilMode} onChange={setCouncilMode} />
              </div>

              {councilMode !== "fast" && enabledWorkers.length > 0 && (
                <label className="cw-field cw-field-full">
                  <span>{t.councilChairLabel}</span>
                  <select value={councilChair} onChange={(e) => setCouncilChair(e.target.value)}>
                    {enabledWorkers.map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
                  </select>
                </label>
              )}
            </div>

            <div className="cw-modal-foot">
              <button type="submit" className="cw-primary-btn" disabled={busyAction || !councilPrompt.trim() || councilParticipants.length === 0 || (scopeMode === "workspace" && !workspaceRoot.trim())}>
                {busyAction ? t.starting : t.councilStartBtn}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
