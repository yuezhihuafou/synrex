import { useCallback, useEffect, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { ConsoleLocale } from "./console-i18n.js";

type Provider = "openai" | "anthropic" | "gemini";

interface CommandSession {
  id: string;
  title: string;
  provider: Provider;
  model: string;
  baseUrl?: string;
  nodeHint?: string;
  workspaceHint?: string;
  createdAt: string;
  updatedAt: string;
}

interface CommandMessage {
  id: number;
  sessionId: string;
  role: "user" | "assistant" | "tool";
  content: string;
  toolName?: string;
  toolCallId?: string;
  toolArgs?: Record<string, unknown>;
  toolIsError?: boolean;
  structured?: Record<string, unknown>;
  createdAt: string;
}

interface CommandConfig {
  available: boolean;
  envKeys: Record<Provider, boolean>;
  defaultModels: Record<Provider, string>;
  tools: Array<{ name: string; description: string }>;
  nodes: Array<{ id: string; alias?: string; kind: string; health: string; os?: string }>;
}

type StreamEvent =
  | { type: "user_saved"; session: CommandSession; message: CommandMessage }
  | { type: "step_started"; step: number; maxSteps: number }
  | { type: "assistant_message"; message: CommandMessage }
  | { type: "tool_started"; step: number; toolCallId: string; toolName: string; arguments: Record<string, unknown> }
  | { type: "tool_finished"; step: number; message: CommandMessage }
  | { type: "done"; result: { session: CommandSession; newMessages: CommandMessage[]; steps: number; stoppedByLimit: boolean } }
  | { type: "error"; error: string };

const KEY_PREFIX = "synrex.wb.key.";
const REMEMBER_FLAG = "synrex.wb.rememberKey";

function loadRememberPref(): boolean {
  try { return window.localStorage.getItem(REMEMBER_FLAG) === "1"; } catch { return false; }
}
function saveRememberPref(remember: boolean): void {
  try {
    if (remember) window.localStorage.setItem(REMEMBER_FLAG, "1");
    else {
      window.localStorage.removeItem(REMEMBER_FLAG);
      for (const p of ["openai", "anthropic", "gemini"] as const) {
        window.localStorage.removeItem(KEY_PREFIX + p);
      }
    }
  } catch { /* ignore */ }
}
function loadStoredKey(provider: Provider): string {
  try {
    if (window.localStorage.getItem(REMEMBER_FLAG) !== "1") return "";
    return window.localStorage.getItem(KEY_PREFIX + provider) ?? "";
  } catch { return ""; }
}
function saveStoredKey(provider: Provider, value: string, remember: boolean): void {
  try {
    if (remember && value.trim()) window.localStorage.setItem(KEY_PREFIX + provider, value.trim());
    else window.localStorage.removeItem(KEY_PREFIX + provider);
  } catch { /* ignore */ }
}

async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, {
    credentials: "same-origin",
    cache: "no-store",
    ...init,
  });
  const payload = await response.json().catch(() => ({})) as { error?: string };
  if (!response.ok) {
    throw new Error(payload.error || `HTTP ${response.status}`);
  }
  return payload as T;
}

const COPY = {
  en: {
    newChat: "New chat",
    sessionsEmpty: "No sessions yet",
    deleteSession: "Delete session",
    opsBtn: "Nodes & Ops",
    logout: "Sign out",
    setKeyPill: "Set API key",
    keyReady: "Ready",
    settingsTitle: "Model & Connection",
    settingsSubtitle: "Keys stay in your browser and are never written to Synrex disk or SQLite.",
    provider: "Provider",
    model: "Model",
    baseUrl: "Base URL (optional)",
    baseUrlPlaceholder: "Default official endpoint, or relay / http://127.0.0.1:11434/v1",
    apiKey: "API Key",
    apiKeyPlaceholderEnv: "Optional — server env key is already set",
    apiKeyPlaceholderReq: "sk-… / API key",
    rememberKey: "Remember key in this browser (localStorage)",
    nodeHint: "Target Node",
    autoNode: "Auto (Synrex routing)",
    done: "Done",
    heroTitle: "What should we work on?",
    heroSubtitle: "Plan, inspect repos, dispatch local CLI agents, and review verified diffs across your machines.",
    keyBanner: "Connect an OpenAI, Anthropic, Gemini, or local Ollama endpoint to start.",
    configureBtn: "Configure model →",
    promptPlaceholder: "Message Synrex…",
    runningStep: (step: number, max: number) => `Step ${step}/${max} · Thinking…`,
    runningTool: (step: number, name: string) => `Step ${step} · Running ${name}…`,
    cancelled: "Stopped.",
    toolError: "Failed",
    toolOk: "Done",
    argsLabel: "Input",
    outputLabel: "Output",
    diffPreview: "Diff",
    inspectLog: "View log",
    refreshLog: "Refresh",
    hideLog: "Hide log",
    logUnavailable: "Run log unavailable on this host.",
    runtimeUnavailable: "Command Workbench runtime is not mounted on this server.",
    toolsCount: (n: number) => `${n} tools`,
    onlineSummary: (on: number, total: number) => `${on}/${total} online`,
    starters: [
      { title: "Check machines & services", desc: "Inspect CPU, memory, disk & health", text: "Open a host session on my node, check disk, memory, and service health, and summarize anything needing attention." },
      { title: "Inspect repo & run tests", desc: "Verify real exit codes and receipts", text: "Open my workspace, inspect the repository structure, and run the focused test suite. Report real exit codes and receipts." },
      { title: "Plan fix in worktree", desc: "Isolated Git branch before editing", text: "Open an isolated Git worktree, inspect the issue, and discuss the minimal fix with me before editing." },
      { title: "Review recent changes", desc: "Inspect diffs and active workflows", text: "List active workspaces or recent changes across my nodes and summarize what is in progress." },
    ],
  },
  zh: {
    newChat: "新对话",
    sessionsEmpty: "还没有会话",
    deleteSession: "删除会话",
    opsBtn: "节点与运维",
    logout: "退出",
    setKeyPill: "配置 Key",
    keyReady: "就绪",
    settingsTitle: "模型与连接设置",
    settingsSubtitle: "API Key 仅保存在当前浏览器，绝不写入 Synrex 磁盘或数据库。",
    provider: "模型协议",
    model: "模型名称",
    baseUrl: "Base URL（可选，支持中转或 Ollama）",
    baseUrlPlaceholder: "留空走官方地址，或填中转 / http://127.0.0.1:11434/v1",
    apiKey: "API Key",
    apiKeyPlaceholderEnv: "可留空（服务端环境变量已配置）",
    apiKeyPlaceholderReq: "输入 sk-… / API Key",
    rememberKey: "在当前浏览器记住 Key（刷新无需重填）",
    nodeHint: "默认执行节点",
    autoNode: "自动（由 Synrex 智能路由）",
    done: "完成",
    heroTitle: "今天想在机器上做什么？",
    heroSubtitle: "跨机排障、审阅代码、派发本地 Codex / Claude 并查看真实执行回执。",
    keyBanner: "先填入 OpenAI / Claude / Gemini 或本机 Ollama 配置即可开始指挥。",
    configureBtn: "去配置模型 →",
    promptPlaceholder: "给 Synrex 发指令…",
    runningStep: (step: number, max: number) => `第 ${step}/${max} 步 · 思考中…`,
    runningTool: (step: number, name: string) => `第 ${step} 步 · 执行 ${name}…`,
    cancelled: "已停止当前回合。",
    toolError: "失败",
    toolOk: "完成",
    argsLabel: "参数",
    outputLabel: "输出",
    diffPreview: "代码差异",
    inspectLog: "查看日志",
    refreshLog: "刷新",
    hideLog: "收起日志",
    logUnavailable: "当前主机暂无该运行日志。",
    runtimeUnavailable: "当前服务端未挂载 Command Workbench 运行时。",
    toolsCount: (n: number) => `${n} 工具`,
    onlineSummary: (on: number, total: number) => `${on}/${total} 在线`,
    starters: [
      { title: "巡检主机与服务", desc: "检查磁盘、内存与在线状态", text: "使用 open_host 打开主机运维会话，检查磁盘、内存与核心服务状态，汇总需要注意的异常项。" },
      { title: "检查仓库并跑测试", desc: "按真实退出码和日志汇报", text: "打开目标工作区，查看仓库结构并运行核心测试，按真实退出码和日志回执向我汇报。" },
      { title: "隔离 worktree 规划修改", desc: "先讨论最小改动方案再动手", text: "创建一个隔离 Git worktree，先定位问题并和我讨论最小修改方案，确认后再派发修改与验证。" },
      { title: "查看跨机工作区进展", desc: "盘点当前节点和进行中任务", text: "帮我检查当前在线节点以及正在进行的工作区或任务状态，整理成简洁清单。" },
    ],
  },
} as const;

const MODEL_PRESETS: Array<{ label: string; provider: Provider; model: string; baseUrl?: string }> = [
  { label: "GPT-4.1", provider: "openai", model: "gpt-4.1" },
  { label: "GPT-5", provider: "openai", model: "gpt-5" },
  { label: "Claude Sonnet", provider: "anthropic", model: "claude-sonnet-4-5" },
  { label: "Gemini 2.5 Pro", provider: "gemini", model: "gemini-2.5-pro" },
  { label: "Ollama", provider: "openai", model: "qwen2.5-coder", baseUrl: "http://127.0.0.1:11434/v1" },
];

function ProseContent({ text }: { text: string }) {
  const parts = text.split(/(```[\s\S]*?```)/g);
  return (
    <div className="cw-prose">
      {parts.map((part, i) => {
        if (part.startsWith("```") && part.endsWith("```")) {
          const inner = part.slice(3, -3);
          const firstNl = inner.indexOf("\n");
          const lang = firstNl > 0 && firstNl < 24 ? inner.slice(0, firstNl).trim() : "";
          const code = firstNl > 0 && firstNl < 24 ? inner.slice(firstNl + 1) : inner.replace(/^\n/, "");
          return (
            <div key={i} className="cw-codeblock">
              {lang && <span className="cw-code-lang">{lang}</span>}
              <pre><code>{code}</code></pre>
            </div>
          );
        }
        return part ? <span key={i} className="cw-text-run">{part}</span> : null;
      })}
    </div>
  );
}

function DiffCard({ structured, label }: { structured?: Record<string, unknown>; label: string }) {
  const card = structured?.card as { payload?: { patch?: string; summary?: string } } | undefined;
  const patch = card?.payload?.patch;
  if (!patch) return null;
  const lines = patch.slice(0, 8000).split("\n");
  return (
    <details className="cw-diff" open>
      <summary>{label}{card?.payload?.summary ? ` · ${card.payload.summary}` : ""}</summary>
      <div className="cw-diff-body">
        {lines.map((line, idx) => {
          const cls = line.startsWith("+") && !line.startsWith("+++")
            ? "cw-diff-add"
            : line.startsWith("-") && !line.startsWith("---")
              ? "cw-diff-del"
              : line.startsWith("@@")
                ? "cw-diff-hunk"
                : "";
          return <div key={idx} className={cls}>{line || " "}</div>;
        })}
        {patch.length > 8000 && <div className="cw-diff-hunk">… [preview clipped]</div>}
      </div>
    </details>
  );
}

function InlineImages({ structured }: { structured?: Record<string, unknown> }) {
  const images = structured?.images as Array<{ mimeType: string; data: string }> | undefined;
  if (!Array.isArray(images) || images.length === 0) return null;
  return (
    <div className="cw-images">
      {images.map((img, idx) => (
        <img
          key={idx}
          src={`data:${img.mimeType};base64,${img.data}`}
          alt={`Tool image ${idx + 1}`}
          loading="lazy"
        />
      ))}
    </div>
  );
}

function RunLogInspect({
  runId,
  labels,
}: {
  runId: string;
  labels: { inspectLog: string; refreshLog: string; hideLog: string; logUnavailable: string };
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setErr("");
    try {
      const data = await apiJson<{ text: string; size: number }>(`/console/api/run-log/${encodeURIComponent(runId)}`);
      setText(data.text || "(empty log)");
    } catch {
      setErr(labels.logUnavailable);
    } finally {
      setLoading(false);
    }
  }, [runId, labels.logUnavailable]);

  return (
    <div className="cw-runlog">
      <div className="cw-runlog-bar">
        <code>{runId}</code>
        <button
          type="button"
          className="cw-mini-btn"
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next) void load();
          }}
        >
          {open ? labels.hideLog : labels.inspectLog}
        </button>
        {open && (
          <button type="button" className="cw-mini-btn" disabled={loading} onClick={() => void load()}>
            {labels.refreshLog}
          </button>
        )}
      </div>
      {open && (err ? <p className="form-error">{err}</p> : <pre className="cw-tool-pre">{text}</pre>)}
    </div>
  );
}

export interface CommandWorkbenchProps {
  locale: ConsoleLocale;
  toggleLocale: () => void;
  onOpenOps: () => void;
  onLogout: () => void;
}

export function CommandWorkbench({ locale, toggleLocale, onOpenOps, onLogout }: CommandWorkbenchProps) {
  const t = COPY[locale];
  const [config, setConfig] = useState<CommandConfig | null>(null);
  const [sessions, setSessions] = useState<CommandSession[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [messages, setMessages] = useState<CommandMessage[]>([]);
  const [provider, setProvider] = useState<Provider>("openai");
  const [model, setModel] = useState("gpt-4.1");
  const [baseUrl, setBaseUrl] = useState("");
  const [nodeHint, setNodeHint] = useState("");
  const [rememberKey, setRememberKey] = useState<boolean>(() => loadRememberPref());
  const [apiKey, setApiKey] = useState<string>(() => loadStoredKey("openai"));
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [liveStatus, setLiveStatus] = useState("");
  const [error, setError] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const loadSessions = useCallback(async (selectId?: string) => {
    const [cfg, list] = await Promise.all([
      apiJson<CommandConfig>("/console/api/command/config"),
      apiJson<{ sessions: CommandSession[] }>("/console/api/command/sessions"),
    ]);
    setConfig(cfg);
    setSessions(list.sessions);
    const chosen = selectId ?? activeId ?? list.sessions[0]?.id ?? "";
    if (chosen && list.sessions.some((s) => s.id === chosen)) {
      setActiveId(chosen);
    } else if (list.sessions[0]) {
      setActiveId(list.sessions[0].id);
    } else {
      setActiveId("");
      setMessages([]);
    }
  }, [activeId]);

  const loadThread = useCallback(async (id: string) => {
    if (!id) { setMessages([]); return; }
    const data = await apiJson<{ session: CommandSession; messages: CommandMessage[] }>(`/console/api/command/sessions/${id}`);
    setMessages(data.messages);
    setProvider(data.session.provider);
    setModel(data.session.model);
    setBaseUrl(data.session.baseUrl ?? "");
    setNodeHint(data.session.nodeHint ?? "");
    const stored = loadStoredKey(data.session.provider);
    if (stored) setApiKey(stored);
  }, []);

  useEffect(() => {
    void loadSessions().catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "Failed to initialize workbench");
    });
  }, [loadSessions]);

  useEffect(() => {
    if (!activeId) return;
    void loadThread(activeId).catch((err: unknown) => {
      setError(err instanceof Error ? err.message : "Failed to load session");
    });
  }, [activeId, loadThread]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages.length, liveStatus]);

  useEffect(() => () => { abortRef.current?.abort(); }, []);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [prompt]);

  async function createSession() {
    setError("");
    try {
      const created = await apiJson<{ session: CommandSession }>("/console/api/command/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider,
          model: model.trim() || config?.defaultModels[provider] || "gpt-4.1",
          baseUrl: baseUrl.trim() || undefined,
          nodeHint: nodeHint.trim() || undefined,
        }),
      });
      await loadSessions(created.session.id);
      setActiveId(created.session.id);
      setMessages([]);
      setDrawerOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create session");
    }
  }

  async function deleteSession(id: string) {
    setError("");
    try {
      await apiJson(`/console/api/command/sessions/${id}`, {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const next = sessions.filter((s) => s.id !== id);
      setSessions(next);
      const nextId = activeId === id ? (next[0]?.id ?? "") : activeId;
      setActiveId(nextId);
      if (!nextId) setMessages([]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to delete session");
    }
  }

  async function applyAndCloseSettings() {
    saveRememberPref(rememberKey);
    saveStoredKey(provider, apiKey, rememberKey);
    if (activeId) {
      try {
        const updated = await apiJson<{ session: CommandSession }>(`/console/api/command/sessions/${activeId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider,
            model: model.trim() || config?.defaultModels[provider] || "gpt-4.1",
            baseUrl: baseUrl.trim() ? baseUrl.trim() : null,
            nodeHint: nodeHint.trim() ? nodeHint.trim() : null,
          }),
        });
        setSessions((prev) => prev.map((s) => (s.id === updated.session.id ? updated.session : s)));
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to save settings");
      }
    }
    setSettingsOpen(false);
  }

  function cancelTurn() {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setLiveStatus("");
    setError(t.cancelled);
  }

  async function submitText(rawText: string) {
    const text = rawText.trim();
    if (!text || busy) return;
    setBusy(true);
    setError("");
    setLiveStatus(t.runningStep(1, 8));
    setDrawerOpen(false);

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      let targetId = activeId;
      if (!targetId) {
        const created = await apiJson<{ session: CommandSession }>("/console/api/command/sessions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider,
            model,
            baseUrl: baseUrl.trim() || undefined,
            nodeHint: nodeHint.trim() || undefined,
          }),
        });
        targetId = created.session.id;
        setActiveId(targetId);
        setSessions((prev) => [created.session, ...prev]);
      } else {
        await apiJson(`/console/api/command/sessions/${targetId}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            provider,
            model,
            baseUrl: baseUrl.trim() ? baseUrl.trim() : null,
            nodeHint: nodeHint.trim() ? nodeHint.trim() : null,
          }),
        });
      }
      setPrompt("");

      const response = await fetch(`/console/api/command/sessions/${targetId}/turns/stream`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({
          prompt: text,
          ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
        }),
        signal: controller.signal,
      });

      if (!response.ok || !response.body) {
        const errPayload = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(errPayload.error || `HTTP ${response.status}`);
      }

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const applyEvent = (ev: StreamEvent) => {
        if (ev.type === "user_saved") {
          setMessages((prev) => [...prev, ev.message]);
          setSessions((prev) => [ev.session, ...prev.filter((s) => s.id !== ev.session.id)]);
        } else if (ev.type === "step_started") {
          setLiveStatus(t.runningStep(ev.step, ev.maxSteps));
        } else if (ev.type === "assistant_message") {
          setMessages((prev) => [...prev, ev.message]);
        } else if (ev.type === "tool_started") {
          setLiveStatus(t.runningTool(ev.step, ev.toolName));
        } else if (ev.type === "tool_finished") {
          setMessages((prev) => [...prev, ev.message]);
        } else if (ev.type === "done") {
          setSessions((prev) => [ev.result.session, ...prev.filter((s) => s.id !== ev.result.session.id)]);
          setLiveStatus("");
        } else if (ev.type === "error") {
          setError(ev.error);
          setLiveStatus("");
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf("\n\n");
        while (boundary !== -1) {
          const chunk = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          for (const line of chunk.split("\n")) {
            if (!line.startsWith("data:")) continue;
            const raw = line.slice(5).trim();
            if (!raw) continue;
            try {
              applyEvent(JSON.parse(raw) as StreamEvent);
            } catch { /* ignore comment/partial */ }
          }
          boundary = buffer.indexOf("\n\n");
        }
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setError(err instanceof Error ? err.message : "Turn execution failed");
      }
    } finally {
      if (abortRef.current === controller) abortRef.current = null;
      setBusy(false);
      setLiveStatus("");
    }
  }

  function onSubmit(event?: FormEvent) {
    event?.preventDefault();
    void submitText(prompt);
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    if (typeof window !== "undefined" && window.matchMedia("(pointer: coarse)").matches) return;
    event.preventDefault();
    void submitText(prompt);
  }

  const hasEnvKey = Boolean(config?.envKeys[provider]);
  const isLoopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])/i.test(baseUrl.trim());
  const keyConfigured = hasEnvKey || Boolean(apiKey.trim()) || isLoopback;
  const activeSession = sessions.find((s) => s.id === activeId);
  const nodes = config?.nodes ?? [];
  const onlineNodes = nodes.filter((n) => n.health === "online").length;

  return (
    <div className={`cw-app ${drawerOpen ? "cw-drawer-open" : ""}`}>
      {drawerOpen && <div className="cw-backdrop" onClick={() => setDrawerOpen(false)} aria-hidden="true" />}

      <aside className="cw-rail" aria-label="Sessions">
        <div className="cw-rail-top">
          <div className="cw-brand">
            <span className="cw-logo">S</span>
            <strong>Synrex</strong>
          </div>
          <button type="button" className="cw-new-btn" onClick={() => void createSession()} disabled={busy} title={t.newChat}>
            ＋ {t.newChat}
          </button>
        </div>

        <div className="cw-session-list">
          {sessions.map((item) => (
            <div key={item.id} className={`cw-session-item ${item.id === activeId ? "active" : ""}`}>
              <button
                type="button"
                className="cw-session-btn"
                onClick={() => { setActiveId(item.id); setDrawerOpen(false); }}
              >
                <span className="cw-session-title">{item.title}</span>
              </button>
              <button
                type="button"
                className="cw-session-del"
                aria-label={t.deleteSession}
                onClick={() => void deleteSession(item.id)}
                disabled={busy}
              >
                ×
              </button>
            </div>
          ))}
          {!sessions.length && <p className="cw-empty-hint">{t.sessionsEmpty}</p>}
        </div>

        <div className="cw-rail-foot">
          <button type="button" className="cw-ops-btn" onClick={() => { setDrawerOpen(false); onOpenOps(); }}>
            <span className={`cw-dot ${onlineNodes > 0 ? "ok" : ""}`} />
            <span className="cw-ops-label">{t.opsBtn}</span>
            {nodes.length > 0 && <small>{t.onlineSummary(onlineNodes, nodes.length)}</small>}
          </button>
          <div className="cw-foot-actions">
            <button type="button" className="cw-ghost-btn" onClick={toggleLocale}>
              {locale === "en" ? "中文" : "EN"}
            </button>
            <button type="button" className="cw-ghost-btn" onClick={onLogout}>
              {t.logout}
            </button>
          </div>
        </div>
      </aside>

      <main className="cw-stage">
        <header className="cw-topbar">
          <div className="cw-topbar-left">
            <button
              type="button"
              className="cw-icon-btn cw-mob-only"
              onClick={() => setDrawerOpen((v) => !v)}
              aria-label="Menu"
            >
              ☰
            </button>
            <span className="cw-thread-title">{activeSession?.title ?? "Synrex"}</span>
          </div>
          <div className="cw-topbar-right">
            {nodeHint && (
              <button type="button" className="cw-pill cw-node-pill" onClick={() => setSettingsOpen(true)}>
                <span className="cw-dot ok" />
                <span>{nodeHint}</span>
              </button>
            )}
            <button
              type="button"
              className={`cw-pill ${keyConfigured ? "cw-pill-ok" : "cw-pill-warn"}`}
              onClick={() => setSettingsOpen(true)}
            >
              <span className={`cw-dot ${keyConfigured ? "ok" : "warn"}`} />
              <span className="cw-pill-model">{model}</span>
              {!keyConfigured && <span className="cw-pill-tag">{t.setKeyPill}</span>}
            </button>
            <button
              type="button"
              className="cw-icon-btn cw-mob-only"
              onClick={() => void createSession()}
              disabled={busy}
              aria-label={t.newChat}
            >
              ＋
            </button>
          </div>
        </header>

        {config && !config.available && (
          <div className="cw-alert-wrap"><div className="cw-alert" role="alert">{t.runtimeUnavailable}</div></div>
        )}

        <div className="cw-scroll">
          <div className="cw-stream">
            {messages.length === 0 ? (
              <section className="cw-hero">
                <div className="cw-hero-logo">S</div>
                <h1>{t.heroTitle}</h1>
                <p className="cw-hero-sub">{t.heroSubtitle}</p>

                {nodes.length > 0 && (
                  <div className="cw-node-chips">
                    <button
                      type="button"
                      className={`cw-chip ${!nodeHint ? "selected" : ""}`}
                      onClick={() => setNodeHint("")}
                    >
                      {t.autoNode}
                    </button>
                    {nodes.map((node) => {
                      const label = node.alias ?? node.id;
                      return (
                        <button
                          key={node.id}
                          type="button"
                          className={`cw-chip ${nodeHint === label ? "selected" : ""}`}
                          onClick={() => setNodeHint(nodeHint === label ? "" : label)}
                        >
                          <span className={`cw-dot ${node.health === "online" ? "ok" : "bad"}`} />
                          {label}
                        </button>
                      );
                    })}
                  </div>
                )}

                {!keyConfigured && (
                  <div className="cw-setup-banner">
                    <span>{t.keyBanner}</span>
                    <button type="button" className="cw-setup-cta" onClick={() => setSettingsOpen(true)}>
                      {t.configureBtn}
                    </button>
                  </div>
                )}

                <div className="cw-starters">
                  {t.starters.map((item) => (
                    <button
                      key={item.title}
                      type="button"
                      className="cw-starter-card"
                      onClick={() => setPrompt(item.text)}
                      disabled={busy}
                    >
                      <strong>{item.title}</strong>
                      <span>{item.desc}</span>
                    </button>
                  ))}
                </div>
              </section>
            ) : (
              <div className="cw-messages">
                {messages.map((msg) => {
                  if (msg.role === "user") {
                    return (
                      <div key={msg.id} className="cw-row cw-row-user">
                        <div className="cw-bubble-user">{msg.content}</div>
                      </div>
                    );
                  }
                  if (msg.role === "tool") {
                    const runId = typeof msg.structured?.runId === "string" ? msg.structured.runId : "";
                    const summary = msg.content.split("\n").find((l) => l.trim())?.slice(0, 96) ?? "";
                    const hasDiff = Boolean((msg.structured?.card as { payload?: { patch?: string } } | undefined)?.payload?.patch);
                    const hasImages = Array.isArray(msg.structured?.images) && msg.structured.images.length > 0;
                    return (
                      <div key={msg.id} className={`cw-tool-card ${msg.toolIsError ? "err" : ""}`}>
                        <details open={Boolean(msg.toolIsError)}>
                          <summary className="cw-tool-summary">
                            <span className={`cw-dot ${msg.toolIsError ? "bad" : "ok"}`} />
                            <code className="cw-tool-name">{msg.toolName}</code>
                            <span className="cw-tool-preview">{summary}</span>
                            <span className="cw-tool-state">{msg.toolIsError ? t.toolError : t.toolOk}</span>
                          </summary>
                          <div className="cw-tool-body">
                            {msg.toolArgs && Object.keys(msg.toolArgs).length > 0 && (
                              <>
                                <div className="cw-tool-lbl">{t.argsLabel}</div>
                                <pre className="cw-tool-pre">{JSON.stringify(msg.toolArgs, null, 2)}</pre>
                              </>
                            )}
                            {msg.content && (
                              <>
                                <div className="cw-tool-lbl">{t.outputLabel}</div>
                                <pre className="cw-tool-pre">{msg.content.slice(0, 4000)}</pre>
                              </>
                            )}
                          </div>
                        </details>
                        {hasDiff && <DiffCard structured={msg.structured} label={t.diffPreview} />}
                        {hasImages && <InlineImages structured={msg.structured} />}
                        {runId && (
                          <RunLogInspect
                            runId={runId}
                            labels={{
                              inspectLog: t.inspectLog,
                              refreshLog: t.refreshLog,
                              hideLog: t.hideLog,
                              logUnavailable: t.logUnavailable,
                            }}
                          />
                        )}
                      </div>
                    );
                  }
                  if (!msg.content.trim()) return null;
                  return (
                    <div key={msg.id} className="cw-row cw-row-assistant">
                      <ProseContent text={msg.content} />
                    </div>
                  );
                })}

                {busy && liveStatus && (
                  <div className="cw-live-pill" role="status" aria-live="polite">
                    <span className="cw-pulse" />
                    <span>{liveStatus}</span>
                  </div>
                )}
              </div>
            )}
            <div ref={endRef} />
          </div>
        </div>

        <div className="cw-dock">
          {error && (
            <div className="cw-inline-err" role="alert">
              <span>{error}</span>
              <button type="button" onClick={() => setError("")} aria-label="Dismiss">×</button>
            </div>
          )}
          <form className="cw-composer" onSubmit={onSubmit}>
            <textarea
              ref={textareaRef}
              rows={1}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={onKeyDown}
              placeholder={t.promptPlaceholder}
              disabled={busy}
            />
            {busy ? (
              <button type="button" className="cw-send-btn cw-stop-btn" onClick={cancelTurn} aria-label="Stop">
                ■
              </button>
            ) : (
              <button
                type="submit"
                className="cw-send-btn"
                disabled={!prompt.trim() || config?.available === false}
                aria-label="Send"
              >
                ↑
              </button>
            )}
          </form>
          <div className="cw-dock-meta">
            <span>{provider} · {model}</span>
            {config?.tools?.length ? <span> · {t.toolsCount(config.tools.length)}</span> : null}
          </div>
        </div>
      </main>

      {settingsOpen && (
        <div className="cw-modal-bg" onClick={() => void applyAndCloseSettings()}>
          <div className="cw-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="cw-modal-head">
              <div>
                <h2>{t.settingsTitle}</h2>
                <p>{t.settingsSubtitle}</p>
              </div>
              <button type="button" className="cw-icon-btn" onClick={() => void applyAndCloseSettings()} aria-label="Close">×</button>
            </div>

            <div className="cw-presets">
              {MODEL_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  className={`cw-chip ${provider === preset.provider && model === preset.model ? "selected" : ""}`}
                  onClick={() => {
                    setProvider(preset.provider);
                    setModel(preset.model);
                    setBaseUrl(preset.baseUrl ?? "");
                    const stored = loadStoredKey(preset.provider);
                    if (stored) setApiKey(stored);
                  }}
                >
                  {preset.label}
                </button>
              ))}
            </div>

            <div className="cw-form-grid">
              <label className="cw-field">
                <span>{t.provider}</span>
                <select
                  value={provider}
                  onChange={(e) => {
                    const next = e.target.value as Provider;
                    setProvider(next);
                    if (config?.defaultModels[next]) setModel(config.defaultModels[next]);
                    setApiKey(loadStoredKey(next));
                  }}
                >
                  <option value="openai">OpenAI / Compatible</option>
                  <option value="anthropic">Anthropic (Claude)</option>
                  <option value="gemini">Google Gemini</option>
                </select>
              </label>

              <label className="cw-field">
                <span>{t.model}</span>
                <input value={model} onChange={(e) => setModel(e.target.value)} />
              </label>

              <label className="cw-field cw-field-full">
                <span>{t.baseUrl}</span>
                <input
                  value={baseUrl}
                  onChange={(e) => setBaseUrl(e.target.value)}
                  placeholder={t.baseUrlPlaceholder}
                />
              </label>

              <label className="cw-field cw-field-full">
                <span>
                  {t.apiKey}
                  {hasEnvKey && <em className="cw-env-ok"> · {t.keyReady}</em>}
                </span>
                <input
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  onChange={(e) => {
                    setApiKey(e.target.value);
                    if (rememberKey) saveStoredKey(provider, e.target.value, true);
                  }}
                  placeholder={hasEnvKey ? t.apiKeyPlaceholderEnv : t.apiKeyPlaceholderReq}
                />
              </label>

              <label className="cw-check cw-field-full">
                <input
                  type="checkbox"
                  checked={rememberKey}
                  onChange={(e) => {
                    const next = e.target.checked;
                    setRememberKey(next);
                    saveRememberPref(next);
                    saveStoredKey(provider, apiKey, next);
                  }}
                />
                <span>{t.rememberKey}</span>
              </label>

              <label className="cw-field cw-field-full">
                <span>{t.nodeHint}</span>
                <select value={nodeHint} onChange={(e) => setNodeHint(e.target.value)}>
                  <option value="">{t.autoNode}</option>
                  {nodes.map((node) => (
                    <option key={node.id} value={node.alias ?? node.id}>
                      {(node.alias ?? node.id)} ({node.health})
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="cw-modal-foot">
              <button type="button" className="cw-primary-btn" onClick={() => void applyAndCloseSettings()}>
                {t.done}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
