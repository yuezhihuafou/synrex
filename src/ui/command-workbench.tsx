import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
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
    sessionsTitle: "Parallel Sessions",
    sessionsBtn: "Sessions",
    settingsBtn: "Model & Key",
    nodesBtn: "Nodes",
    newSession: "+ New",
    noSessions: "Create a session to plan, dispatch local CLI workers, and inspect verified receipts across all your nodes.",
    deleteSession: "Delete",
    provider: "Provider",
    model: "Model",
    baseUrl: "Base URL (optional)",
    ollamaPreset: "Local Ollama",
    apiKey: "API Key (memory only)",
    apiKeyPlaceholderEnv: "Optional — server env key ready",
    apiKeyPlaceholderReq: "Paste API key (never saved to disk)",
    nodeHint: "Preferred Node",
    autoNode: "Auto (Synrex routing)",
    saveConfig: "Apply",
    saved: "Saved",
    emptyThread: "Start a supervisory session. Inspect repos, open isolated worktrees, run durable tasks, or delegate edits to local Codex/Claude.",
    promptPlaceholder: "Plan, inspect, or dispatch across your machines…",
    send: "Send →",
    stop: "■ Stop",
    runningStep: (step: number, max: number) => `Step ${step}/${max} · Thinking…`,
    runningTool: (step: number, name: string) => `Step ${step} · Running ${name}…`,
    cancelled: "Turn cancelled.",
    toolReceipt: "Tool Receipt",
    toolError: "Error",
    toolOk: "OK",
    diffPreview: "Review Diff",
    inspectLog: "Inspect Log",
    refreshLog: "Refresh Log",
    hideLog: "Hide Log",
    logUnavailable: "Run log unavailable on this host.",
    nodesRail: "Connected Nodes",
    toolsRail: "Tools",
    startersRail: "Quick Starters",
    runtimeUnavailable: "Command Workbench runtime is not mounted on this server instance.",
    envBadgeOn: "Env key ready",
    envBadgeOff: "BYO key required",
    starters: [
      { label: "Inspect repo & run tests", text: "Open my workspace, inspect the repository layout, and run the focused test suite. Report real exit codes and receipts." },
      { label: "Check host & services", text: "Open a host session on the local node, check disk/CPU/service status, and summarize anything needing attention." },
      { label: "Plan fix in isolated worktree", text: "Open an isolated Git worktree, inspect the failing tests, and discuss the minimal fix with me before editing." },
    ],
  },
  zh: {
    sessionsTitle: "并行指挥会话",
    sessionsBtn: "会话",
    settingsBtn: "模型与 Key",
    nodesBtn: "节点与模板",
    newSession: "+ 新建",
    noSessions: "创建一个会话，即可跨所有节点规划架构、派发本地 CLI 工兵并查看可核验回执。",
    deleteSession: "删除",
    provider: "模型协议",
    model: "模型名",
    baseUrl: "Base URL（可选）",
    ollamaPreset: "本机 Ollama",
    apiKey: "API Key（仅内存持有）",
    apiKeyPlaceholderEnv: "可留空（已检测到服务端环境变量 Key）",
    apiKeyPlaceholderReq: "输入 Key（绝不写入磁盘或数据库）",
    nodeHint: "优先节点",
    autoNode: "自动（由 Synrex 路由）",
    saveConfig: "应用",
    saved: "已保存",
    emptyThread: "开始督导式会话：检查仓库、开启隔离 worktree、运行持久任务，或派发本地 Codex/Claude 改代码并回传 Diff。",
    promptPlaceholder: "输入规划、排障或跨机派发指令…",
    send: "发送 →",
    stop: "■ 停止",
    runningStep: (step: number, max: number) => `第 ${step}/${max} 步 · 模型思考中…`,
    runningTool: (step: number, name: string) => `第 ${step} 步 · 正在执行 ${name}…`,
    cancelled: "已手动停止当前回合。",
    toolReceipt: "工具回执",
    toolError: "失败",
    toolOk: "完成",
    diffPreview: "差异审查",
    inspectLog: "查看运行日志",
    refreshLog: "刷新日志",
    hideLog: "收起日志",
    logUnavailable: "当前主机暂无该运行日志。",
    nodesRail: "已注册节点",
    toolsRail: "个工具",
    startersRail: "常用督导模板",
    runtimeUnavailable: "当前服务端实例未挂载 Command Workbench 运行时。",
    envBadgeOn: "环境变量 Key 就绪",
    envBadgeOff: "需填入自带 Key",
    starters: [
      { label: "巡检仓库并跑测试", text: "打开目标工作区，先看仓库结构并运行核心测试套件，按真实退出码和日志回执汇报。" },
      { label: "检查主机与服务状态", text: "使用 open_host 打开本机运维会话，检查磁盘、内存与服务健康度，汇报异常项。" },
      { label: "隔离 worktree 规划修复", text: "创建一个隔离 Git worktree，先复现问题并和我讨论最小修改方案，确认后再派发修改与验证。" },
    ],
  },
} as const;

function DiffCard({ structured, label }: { structured?: Record<string, unknown>; label: string }) {
  const card = structured?.card as { payload?: { patch?: string; summary?: string } } | undefined;
  const patch = card?.payload?.patch;
  if (!patch) return null;
  return (
    <details className="wb-diff" open>
      <summary>{label}{card?.payload?.summary ? ` · ${card.payload.summary}` : ""}</summary>
      <pre>{patch.slice(0, 8000)}{patch.length > 8000 ? "\n… [preview clipped]" : ""}</pre>
    </details>
  );
}

function InlineImages({ structured }: { structured?: Record<string, unknown> }) {
  const images = structured?.images as Array<{ mimeType: string; data: string }> | undefined;
  if (!Array.isArray(images) || images.length === 0) return null;
  return (
    <div className="wb-images">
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
    <div className="wb-runlog">
      <div className="wb-runlog-bar">
        <code>{runId}</code>
        <button
          type="button"
          className="link"
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next) void load();
          }}
        >
          {open ? labels.hideLog : labels.inspectLog}
        </button>
        {open && (
          <button type="button" className="link" disabled={loading} onClick={() => void load()}>
            {labels.refreshLog}
          </button>
        )}
      </div>
      {open && (err ? <p className="form-error">{err}</p> : <pre className="wb-tool-out">{text}</pre>)}
    </div>
  );
}

export function CommandWorkbench({ locale }: { locale: ConsoleLocale }) {
  const t = COPY[locale];
  const [config, setConfig] = useState<CommandConfig | null>(null);
  const [sessions, setSessions] = useState<CommandSession[]>([]);
  const [activeId, setActiveId] = useState<string>("");
  const [messages, setMessages] = useState<CommandMessage[]>([]);
  const [provider, setProvider] = useState<Provider>("openai");
  const [model, setModel] = useState("gpt-4.1");
  const [baseUrl, setBaseUrl] = useState("");
  const [nodeHint, setNodeHint] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [liveStatus, setLiveStatus] = useState("");
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
  const [mobilePanel, setMobilePanel] = useState<"none" | "sessions" | "settings" | "nodes">("none");
  const [showSettingsDesktop, setShowSettingsDesktop] = useState(true);
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);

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

  async function createSession() {
    setError("");
    try {
      const nextProvider: Provider = provider;
      const defaultModel = config?.defaultModels[nextProvider] ?? model;
      const created = await apiJson<{ session: CommandSession }>("/console/api/command/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider: nextProvider,
          model: defaultModel,
          baseUrl: baseUrl.trim() || undefined,
          nodeHint: nodeHint.trim() || undefined,
        }),
      });
      await loadSessions(created.session.id);
      setActiveId(created.session.id);
      setMessages([]);
      setMobilePanel("none");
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

  async function saveSessionConfig() {
    if (!activeId) return;
    setError("");
    setSavedNotice("");
    try {
      const updated = await apiJson<{ session: CommandSession }>(`/console/api/command/sessions/${activeId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          provider,
          model,
          baseUrl: baseUrl.trim() ? baseUrl.trim() : null,
          nodeHint: nodeHint.trim() ? nodeHint.trim() : null,
        }),
      });
      setSessions((prev) => prev.map((s) => (s.id === updated.session.id ? updated.session : s)));
      setSavedNotice(t.saved);
      window.setTimeout(() => setSavedNotice(""), 2000);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to save settings");
    }
  }

  function cancelTurn() {
    abortRef.current?.abort();
    abortRef.current = null;
    setBusy(false);
    setLiveStatus("");
    setError(t.cancelled);
  }

  async function onSubmit(event?: FormEvent) {
    event?.preventDefault();
    const text = prompt.trim();
    if (!text || busy) return;
    setBusy(true);
    setError("");
    setLiveStatus(t.runningStep(1, 8));
    setMobilePanel("none");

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
            } catch {
              // Ignore malformed SSE comment/partial line.
            }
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

  const hasEnvKey = Boolean(config?.envKeys[provider]);
  const activeSession = sessions.find((s) => s.id === activeId);

  return (
    <div className={`wb-layout wb-mobile-${mobilePanel}`}>
      <div className="wb-mobile-bar">
        <button
          type="button"
          className={`wb-mob-btn ${mobilePanel === "sessions" ? "active" : ""}`}
          onClick={() => setMobilePanel((p) => (p === "sessions" ? "none" : "sessions"))}
        >
          ☰ {t.sessionsBtn} ({sessions.length})
        </button>
        <button
          type="button"
          className={`wb-mob-btn ${mobilePanel === "settings" ? "active" : ""}`}
          onClick={() => setMobilePanel((p) => (p === "settings" ? "none" : "settings"))}
        >
          ⚙ {t.settingsBtn} {!hasEnvKey && !apiKey.trim() && !baseUrl.includes("127.0.0.1") ? "!" : ""}
        </button>
        <button
          type="button"
          className={`wb-mob-btn ${mobilePanel === "nodes" ? "active" : ""}`}
          onClick={() => setMobilePanel((p) => (p === "nodes" ? "none" : "nodes"))}
        >
          ⌘ {t.nodesBtn}
        </button>
        <button type="button" className="wb-mob-btn wb-mob-new" onClick={() => void createSession()} disabled={busy}>
          {t.newSession}
        </button>
      </div>

      <aside className="panel wb-sessions">
        <div className="panel-header">
          <div><h3>{t.sessionsTitle}</h3></div>
          <button type="button" className="refresh" onClick={() => void createSession()} disabled={busy}>
            {t.newSession}
          </button>
        </div>
        <div className="wb-session-list">
          {sessions.map((item) => (
            <div key={item.id} className={`wb-session-row ${item.id === activeId ? "active" : ""}`}>
              <button
                type="button"
                className="wb-session-pick"
                onClick={() => { setActiveId(item.id); setMobilePanel("none"); }}
              >
                <strong>{item.title}</strong>
                <small>{item.provider} · {item.model}</small>
              </button>
              <button
                type="button"
                className="wb-session-del"
                aria-label={t.deleteSession}
                onClick={() => void deleteSession(item.id)}
                disabled={busy}
              >
                ×
              </button>
            </div>
          ))}
          {!sessions.length && <div className="blank"><span>⌘</span><p>{t.noSessions}</p></div>}
        </div>
      </aside>

      <section className="panel wb-main">
        {config && !config.available && (
          <div className="error-banner" role="alert">{t.runtimeUnavailable}</div>
        )}
        <div className="wb-main-header">
          <div className="grow">
            <strong>{activeSession?.title ?? t.sessionsTitle}</strong>
            <small>{provider} · {model}{nodeHint ? ` · ${nodeHint}` : ""}</small>
          </div>
          <button
            type="button"
            className="link wb-desktop-settings-toggle"
            onClick={() => setShowSettingsDesktop((v) => !v)}
          >
            {showSettingsDesktop ? "▾ " : "▸ "}{t.settingsBtn}
          </button>
        </div>
        <div className={`wb-config ${showSettingsDesktop ? "desktop-open" : "desktop-closed"}`}>
          <label>
            <span>{t.provider}</span>
            <select
              className="filter"
              value={provider}
              onChange={(e) => {
                const next = e.target.value as Provider;
                setProvider(next);
                if (config?.defaultModels[next]) setModel(config.defaultModels[next]);
              }}
            >
              <option value="openai">OpenAI / Compatible</option>
              <option value="anthropic">Anthropic (Claude)</option>
              <option value="gemini">Google Gemini</option>
            </select>
          </label>
          <label>
            <span>{t.model}</span>
            <input className="filter" value={model} onChange={(e) => setModel(e.target.value)} />
          </label>
          <label>
            <span>{t.baseUrl}</span>
            <div className="wb-inline">
              <input
                className="filter"
                placeholder="https://api.openai.com/v1"
                value={baseUrl}
                onChange={(e) => setBaseUrl(e.target.value)}
              />
              <button
                type="button"
                className="link"
                onClick={() => {
                  setProvider("openai");
                  setBaseUrl("http://127.0.0.1:11434/v1");
                  if (!model || model === "gpt-4.1") setModel("qwen2.5-coder:32b");
                }}
              >
                {t.ollamaPreset}
              </button>
            </div>
          </label>
          <label>
            <span>
              {t.apiKey}{" "}
              <em className={`wb-key-tag ${hasEnvKey ? "ok" : ""}`}>
                {hasEnvKey ? t.envBadgeOn : t.envBadgeOff}
              </em>
            </span>
            <input
              className="filter"
              type="password"
              autoComplete="off"
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              placeholder={hasEnvKey ? t.apiKeyPlaceholderEnv : t.apiKeyPlaceholderReq}
            />
          </label>
          <label>
            <span>{t.nodeHint}</span>
            <select className="filter" value={nodeHint} onChange={(e) => setNodeHint(e.target.value)}>
              <option value="">{t.autoNode}</option>
              {(config?.nodes ?? []).map((node) => (
                <option key={node.id} value={node.alias || node.id}>
                  {node.alias || node.id} ({node.health})
                </option>
              ))}
            </select>
          </label>
          {activeId && (
            <div className="wb-config-actions">
              <button type="button" className="refresh" onClick={() => void saveSessionConfig()} disabled={busy}>
                {savedNotice || t.saveConfig}
              </button>
            </div>
          )}
        </div>

        <div className="wb-thread">
          {!messages.length && <div className="blank"><span>›_</span><p>{t.emptyThread}</p></div>}
          {messages.map((msg) => {
            if (msg.role === "tool") {
              const runId = typeof msg.structured?.runId === "string" ? msg.structured.runId : undefined;
              return (
                <article key={msg.id} className={`wb-tool ${msg.toolIsError ? "err" : ""}`}>
                  <div className="wb-tool-head">
                    <strong>{t.toolReceipt} · <code>{msg.toolName}</code></strong>
                    <span className={`badge ${msg.toolIsError ? "badge-bad" : "badge-ok"}`}>
                      <i />{msg.toolIsError ? t.toolError : t.toolOk}
                    </span>
                  </div>
                  {msg.toolArgs && (
                    <details className="wb-tool-details">
                      <summary>Args</summary>
                      <pre>{JSON.stringify(msg.toolArgs, null, 2)}</pre>
                    </details>
                  )}
                  <pre className="wb-tool-out">{msg.content}</pre>
                  <InlineImages structured={msg.structured} />
                  <DiffCard structured={msg.structured} label={t.diffPreview} />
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
                </article>
              );
            }
            if (msg.role === "assistant" && !msg.content.trim()) return null;
            return (
              <article key={msg.id} className={`wb-msg wb-msg-${msg.role}`}>
                <div className="wb-msg-role">{msg.role === "user" ? "You" : `${provider} / ${model}`}</div>
                <div className="wb-msg-body">{msg.content}</div>
              </article>
            );
          })}
          {liveStatus && (
            <div className="wb-live-status" role="status" aria-live="polite">
              <span className="online-dot" /> {liveStatus}
            </div>
          )}
          <div ref={endRef} />
        </div>

        {error && <p className="form-error wb-error" role="alert">{error}</p>}

        <form className="wb-composer" onSubmit={(e) => void onSubmit(e)}>
          <textarea
            rows={2}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            onKeyDown={(e) => {
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                e.preventDefault();
                void onSubmit();
              }
            }}
            placeholder={t.promptPlaceholder}
            disabled={busy}
          />
          {busy ? (
            <button type="button" className="primary wb-send wb-stop" onClick={cancelTurn}>
              {t.stop}
            </button>
          ) : (
            <button type="submit" className="primary wb-send" disabled={!prompt.trim()}>
              {t.send}
            </button>
          )}
        </form>
      </section>

      <aside className="stack wb-rail">
        <section className="panel">
          <div className="panel-header"><div><h3>{t.nodesRail}</h3></div></div>
          {(config?.nodes ?? []).map((node) => (
            <div key={node.id} className="list-row">
              <div className="grow">
                <strong>{node.alias || node.id}</strong>
                <small>{node.kind}{node.os ? ` · ${node.os}` : ""}</small>
              </div>
              <span className={`badge ${node.health === "online" ? "badge-ok" : "badge-bad"}`}>
                <i />{node.health}
              </span>
            </div>
          ))}
          {!(config?.nodes?.length) && <div className="blank"><span>⌘</span><p>—</p></div>}
        </section>

        <section className="panel">
          <div className="panel-header">
            <div><h3>{t.startersRail}</h3></div>
            <span className="badge badge-pending">{config?.tools.length ?? 0} {t.toolsRail}</span>
          </div>
          {t.starters.map((starter) => (
            <button
              key={starter.label}
              type="button"
              className="pick"
              onClick={() => { setPrompt(starter.text); setMobilePanel("none"); }}
              disabled={busy}
            >
              <div className="grow">
                <strong>{starter.label}</strong>
                <small>{starter.text}</small>
              </div>
            </button>
          ))}
        </section>
      </aside>
    </div>
  );
}
