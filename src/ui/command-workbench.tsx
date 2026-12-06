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
    newSession: "+ New Session",
    noSessions: "Create a session to plan, dispatch local CLI workers, and inspect verified receipts across all your nodes.",
    deleteSession: "Delete",
    provider: "Provider",
    model: "Model",
    baseUrl: "Base URL (optional)",
    ollamaPreset: "Use local Ollama",
    apiKey: "API Key (in-memory only)",
    apiKeyPlaceholderEnv: "Optional — server env key detected",
    apiKeyPlaceholderReq: "Paste key (never saved to disk)",
    nodeHint: "Preferred Node",
    autoNode: "Auto (Synrex placement)",
    saveConfig: "Apply",
    saved: "Updated",
    emptyThread: "Start a supervisory thread. Ask to inspect a repo, open a worktree, run durable tests, or delegate bounded edits to local Codex/Claude.",
    promptPlaceholder: "Plan, ask for inspection, or dispatch work across your machines… (Ctrl+Enter to send)",
    send: "Run Turn →",
    running: "Executing…",
    toolReceipt: "Tool Receipt",
    toolError: "Error",
    toolOk: "OK",
    diffPreview: "Review Diff",
    nodesRail: "Connected Nodes",
    toolsRail: "Routed Tools",
    startersRail: "Quick Starters",
    runtimeUnavailable: "Command Workbench runtime is not mounted on this server instance.",
    envBadgeOn: "Env key ready",
    envBadgeOff: "BYO key required",
    starters: [
      { label: "Inspect repo & run tests", text: "Open my workspace, inspect the repository layout, and run the focused test suite. Report real exit codes and receipts." },
      { label: "Check host & services", text: "Open a host session on the local node, check disk/CPU/service status, and summarize anything needing attention." },
      { label: "Delegate fix in worktree", text: "Open an isolated Git worktree, inspect the failing tests, plan the minimal fix with me first before editing." },
    ],
  },
  zh: {
    sessionsTitle: "并行指挥会话",
    newSession: "+ 新建会话",
    noSessions: "创建一个会话，即可跨所有节点规划架构、派发本地 CLI 工兵并查看可核验回执。",
    deleteSession: "删除",
    provider: "模型协议",
    model: "模型名",
    baseUrl: "自定义 Base URL（可选）",
    ollamaPreset: "填入本机 Ollama",
    apiKey: "API Key（仅内存持有）",
    apiKeyPlaceholderEnv: "可留空（已检测到服务端环境变量 Key）",
    apiKeyPlaceholderReq: "输入 Key（绝不写入磁盘或数据库）",
    nodeHint: "优先节点",
    autoNode: "自动（由 Synrex 路由）",
    saveConfig: "应用设置",
    saved: "已更新",
    emptyThread: "开始督导式会话：让模型先检查仓库、开启隔离 worktree、运行持久测试，或派发本地 Codex/Claude 改代码并回传 Diff。",
    promptPlaceholder: "输入规划、排障或跨机派发指令…（Ctrl+Enter 发送）",
    send: "执行回合 →",
    running: "执行中…",
    toolReceipt: "工具回执",
    toolError: "失败",
    toolOk: "完成",
    diffPreview: "差异审查",
    nodesRail: "已注册节点",
    toolsRail: "可路由工具",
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
  const card = structured?.card as { payload?: { patch?: string; summary?: string; files?: Array<{ path?: string }> } } | undefined;
  const patch = card?.payload?.patch;
  if (!patch) return null;
  return (
    <details className="wb-diff" open>
      <summary>{label}{card?.payload?.summary ? ` · ${card.payload.summary}` : ""}</summary>
      <pre>{patch.slice(0, 8000)}{patch.length > 8000 ? "\n… [preview clipped]" : ""}</pre>
    </details>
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
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState("");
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
  }, [messages.length]);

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

  async function onSubmit(event?: FormEvent) {
    event?.preventDefault();
    const text = prompt.trim();
    if (!text || busy) return;
    setBusy(true);
    setError("");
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
      const result = await apiJson<{ session: CommandSession; newMessages: CommandMessage[] }>(
        `/console/api/command/sessions/${targetId}/turns`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            prompt: text,
            ...(apiKey.trim() ? { apiKey: apiKey.trim() } : {}),
          }),
        },
      );
      setMessages((prev) => [...prev, ...result.newMessages]);
      setSessions((prev) => [result.session, ...prev.filter((s) => s.id !== result.session.id)]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Turn execution failed");
    } finally {
      setBusy(false);
    }
  }

  const hasEnvKey = Boolean(config?.envKeys[provider]);

  return (
    <div className="wb-layout">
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
              <button type="button" className="wb-session-pick" onClick={() => setActiveId(item.id)}>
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
        <div className="wb-config">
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
                  <DiffCard structured={msg.structured} label={t.diffPreview} />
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
          <div ref={endRef} />
        </div>

        {error && <p className="form-error wb-error" role="alert">{error}</p>}

        <form className="wb-composer" onSubmit={(e) => void onSubmit(e)}>
          <textarea
            rows={3}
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
          <button type="submit" className="primary wb-send" disabled={busy || !prompt.trim()}>
            {busy ? t.running : t.send}
          </button>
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
              onClick={() => setPrompt(starter.text)}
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
