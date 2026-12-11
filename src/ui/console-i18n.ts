export type ConsoleLocale = "en" | "zh";

const STORAGE_KEY = "synrex.console.locale";

export function loadConsoleLocale(): ConsoleLocale {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === "en" || saved === "zh") return saved;
    if (typeof navigator !== "undefined" && /^zh\b/i.test(navigator.language || "")) {
      return "zh";
    }
  } catch {
    // Ignore restricted storage environments.
  }
  return "en";
}

export function saveConsoleLocale(locale: ConsoleLocale): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, locale);
  } catch {
    // Ignore restricted storage environments.
  }
}

export interface MenuCopy {
  title: string;
  caption: string;
}

export interface ConsoleStrings {
  booting: string;
  brandSubtitle: string;
  workspaceSection: string;
  ownerTitle: string;
  ownerSubtitle: string;
  logout: string;
  snapshotHealthy: string;
  snapshotUnconfirmed: string;
  refreshing: string;
  refresh: string;
  retry: string;
  overviewHeading: string;
  overviewSubtitle: string;
  realDataSuffix: string;
  updatedAt: string;
  secondsAgo: (seconds: number) => string;
  timeUnknown: string;
  staleBanner: string;
  sourceHealthBanner: (items: string[]) => string;
  timeoutError: string;
  unavailableError: string;
  noData: string;
  offlineRelease: string;
  footerTagline: string;
  loginEyebrow: string;
  loginTitleLine1: string;
  loginTitleLine2: string;
  loginSubtitle: string;
  loginLabel: string;
  loginPlaceholder: string;
  loginSubmit: string;
  loginVerifying: string;
  loginFailed: string;
  loginFooter: string;
  menus: Record<string, MenuCopy>;
  statuses: Record<string, string>;
  enrollmentTitle: string;
  enrollmentHint: string;
  enrollmentUnknown: string;
  enrollmentPasswordOnly: string;
  enrollmentWindowOpen: string;
  enrollmentLocked: string;
  enrollmentPasswordRequired: string;
  enrollmentRefresh: string;
  enrollmentDuration: string;
  enrollmentMinutes: (m: number) => string;
  enrollmentCloseOnce: string;
  enrollmentOpenBtn: string;
  enrollmentLockBtn: string;
  enrollmentFootnote: string;
  enrollmentFetchErr: string;
  enrollmentActionErr: string;
}

const EN: ConsoleStrings = {
  booting: "Connecting to Synrex…",
  brandSubtitle: "EXECUTION MESH",
  workspaceSection: "CONTROL PLANE",
  ownerTitle: "Owner Access",
  ownerSubtitle: "Single-Owner Auth",
  logout: "Sign out ↗",
  snapshotHealthy: "Snapshot live",
  snapshotUnconfirmed: "Snapshot unconfirmed",
  refreshing: "↻ Refreshing",
  refresh: "↻ Refresh",
  retry: "Retry",
  overviewHeading: "All your machines, one execution plane.",
  overviewSubtitle: "Supervise nodes, durable tasks, worktrees, diagnostics, and BYO-API sessions in one place.",
  realDataSuffix: "Showing verified local records",
  updatedAt: "Updated",
  secondsAgo: (s) => `${s}s ago`,
  timeUnknown: "time unknown",
  staleBanner: "Console snapshot is stale or collector unavailable; displayed metrics do not prove live process state. Command Workbench and Enrollment remain operational.",
  sourceHealthBanner: (items) => `Unavailable data sources (empty lists or zeros do not prove zero activity): ${items.join(", ")}.`,
  timeoutError: "Snapshot request timed out (8s); keeping last loaded data.",
  unavailableError: "Snapshot collector unavailable; Command Workbench & Enrollment remain ready.",
  noData: "No snapshot data available yet. Switch to Command Workbench or start the snapshot collector.",
  offlineRelease: "local",
  footerTagline: "OWNER CONTROL · CLIENT-AGNOSTIC EXECUTION MESH",
  loginEyebrow: "SYNREX / CONTROL PLANE",
  loginTitleLine1: "Your machines,",
  loginTitleLine2: "one governed mesh.",
  loginSubtitle: "Supervise multi-host nodes, durable systemd tasks, isolated worktrees, and BYO-API or MCP sessions from one owner-controlled console.",
  loginLabel: "Owner Password",
  loginPlaceholder: "Enter your Synrex owner password",
  loginSubmit: "Open Console →",
  loginVerifying: "Verifying…",
  loginFailed: "Authentication failed. Check your owner password or try again shortly.",
  loginFooter: "Private Access · Isolated Session · Single-Owner Auth",
  menus: {
    command: { title: "Command", caption: "BYO-API multi-session supervisory workbench" },
    overview: { title: "Overview", caption: "Mesh health & execution summary" },
    usage: { title: "Usage", caption: "MCP traffic & Git review deltas" },
    workflows: { title: "Workflows", caption: "Checkpoints & acceptance criteria" },
    workspaces: { title: "Worktrees", caption: "Managed Git worktrees & retention" },
    tasks: { title: "Tasks", caption: "Durable task receipts & run logs" },
    nodes: { title: "Nodes", caption: "Multi-host peers & contracts" },
    diagnostics: { title: "Diagnostics", caption: "MCP request & OTel timeline" },
    correlation: { title: "Correlation", caption: "Browser HAR & causal traces" },
    resources: { title: "Resources", caption: "Host runtime & network telemetry" },
    memory: { title: "Governance", caption: "Architecture & learning evidence" },
    enrollment: { title: "Enrollment", caption: "OAuth 2.1 client registration" },
  },
  statuses: {
    online: "Online",
    offline: "Offline",
    suspect: "Suspect",
    draining: "Draining",
    active: "Active",
    blocked: "Blocked",
    completed: "Completed",
    cancelled: "Cancelled",
    rev_http_completed: "HTTP completed",
    connection_closed_early: "Closed early",
    tool_completed_connection_closed: "Tool done / closed early",
    tool_finished_http_not_observed: "Tool done / HTTP unobserved",
    rev_handler_error: "Handler error",
    rev_incomplete_or_log_window_truncated: "Unconfirmed",
  },
  enrollmentTitle: "OAuth Client Enrollment",
  enrollmentHint: "Controls new MCP client registration on this coordinator without affecting existing tokens.",
  enrollmentUnknown: "Status unknown",
  enrollmentPasswordOnly: "Password-only (always open)",
  enrollmentWindowOpen: "Temporary window open",
  enrollmentLocked: "Locked",
  enrollmentPasswordRequired: "Clients still require your owner password during OAuth sign-in",
  enrollmentRefresh: "Refresh",
  enrollmentDuration: "Window duration",
  enrollmentMinutes: (m) => `${m} min`,
  enrollmentCloseOnce: "Auto-close immediately after first approved client",
  enrollmentOpenBtn: "Open Temporary Window",
  enrollmentLockBtn: "Lock Now",
  enrollmentFootnote: "Automatically closes when expired. Already-authorized clients stay connected.",
  enrollmentFetchErr: "Could not read enrollment status. Refresh or sign in again.",
  enrollmentActionErr: "Outcome unconfirmed; refresh status before retrying.",
};

const ZH: ConsoleStrings = {
  booting: "正在连接 Synrex…",
  brandSubtitle: "执行网格",
  workspaceSection: "控制面导航",
  ownerTitle: "Owner Access",
  ownerSubtitle: "单人授权管理",
  logout: "退出登录 ↗",
  snapshotHealthy: "快照正常",
  snapshotUnconfirmed: "数据不可确认",
  refreshing: "↻ 重新请求",
  refresh: "↻ 刷新",
  retry: "重试",
  overviewHeading: "全部设备，一张受控执行网。",
  overviewSubtitle: "统一掌控多机节点、持久任务、隔离工作树、诊断证据与自带 API 指挥台。",
  realDataSuffix: "显示已有的真实数据",
  updatedAt: "更新于",
  secondsAgo: (s) => `${s} 秒前`,
  timeUnknown: "时间未知",
  staleBanner: "Console 快照数据不可确认或采集器未启动，不代表实时进程状态；指挥台（Command）与连接授权仍可正常使用。",
  sourceHealthBanner: (items) => `以下数据源未能读取，受影响的空列表和 0 不代表实际为零：${items.join("、")}。`,
  timeoutError: "快照请求超时（8 秒），仍显示上次成功的数据。",
  unavailableError: "快照服务暂不可用，指挥台（Command）与连接授权仍可直接使用。",
  noData: "暂无快照数据。你可以直接切换到“指挥台（Command）”开始工作，或启动快照采集器。",
  offlineRelease: "本地",
  footerTagline: "OWNER 控制 · 客户端无关执行网格",
  loginEyebrow: "SYNREX / 控制面",
  loginTitleLine1: "你的全部机器，",
  loginTitleLine2: "一张受控执行网。",
  loginSubtitle: "统一管理多机节点、持久 systemd 任务、隔离工作树，并用自带 API 指挥台或任意 MCP 客户端协同研发。",
  loginLabel: "Owner 密码",
  loginPlaceholder: "请输入 Synrex Owner 密码",
  loginSubmit: "进入控制台 →",
  loginVerifying: "验证中…",
  loginFailed: "验证失败。请确认 Owner 密码，或稍后重试。",
  loginFooter: "私有访问 · 独立会话 · Owner 管理",
  menus: {
    command: { title: "指挥台", caption: "自带 API 多会话督导工作台" },
    overview: { title: "总览", caption: "系统状态" },
    usage: { title: "用量与产出", caption: "MCP 用量与 Git 产出" },
    workflows: { title: "工作流", caption: "任务与检查点" },
    workspaces: { title: "工作树", caption: "占用、保护与回收" },
    tasks: { title: "执行索引", caption: "持久任务位置" },
    nodes: { title: "主机节点", caption: "版本与契约" },
    diagnostics: { title: "诊断中心", caption: "MCP 时间线" },
    correlation: { title: "关联排障", caption: "浏览器与 MCP 因果关系" },
    resources: { title: "资源与网络", caption: "进程 / CPU / 网络" },
    memory: { title: "记忆与治理", caption: "学习证据" },
    enrollment: { title: "连接授权", caption: "OAuth 新客户端注册" },
  },
  statuses: {
    online: "在线",
    offline: "离线",
    suspect: "连接异常",
    draining: "停止调度",
    active: "进行中",
    blocked: "阻塞",
    completed: "已完成",
    cancelled: "已取消",
    rev_http_completed: "Synrex 已返回",
    connection_closed_early: "连接提前断开",
    tool_completed_connection_closed: "工具已结束 / 连接提前断开",
    tool_finished_http_not_observed: "工具完成 / HTTP 未确认",
    rev_handler_error: "执行错误",
    rev_incomplete_or_log_window_truncated: "状态未确认",
  },
  enrollmentTitle: "新客户端注册",
  enrollmentHint: "仅管理当前 OAuth 协调节点的新授权，不影响已有 Token。",
  enrollmentUnknown: "状态未知",
  enrollmentPasswordOnly: "仅密码验证（无时间限制）",
  enrollmentWindowOpen: "临时窗口已开启",
  enrollmentLocked: "已锁定",
  enrollmentPasswordRequired: "客户端仍须通过 Owner 密码验证",
  enrollmentRefresh: "刷新状态",
  enrollmentDuration: "开放时长",
  enrollmentMinutes: (m) => `${m} 分钟`,
  enrollmentCloseOnce: "首次新授权确认后自动关闭",
  enrollmentOpenBtn: "开启临时窗口",
  enrollmentLockBtn: "立即锁定",
  enrollmentFootnote: "到期自动关闭。已授权客户端无需重新连接。仅在准备添加可信客户端时开放。",
  enrollmentFetchErr: "无法确认授权状态，请刷新或重新登录。",
  enrollmentActionErr: "操作结果未确认，请先刷新状态，不要重复提交。",
};

export function consoleStrings(locale: ConsoleLocale): ConsoleStrings {
  return locale === "zh" ? ZH : EN;
}
