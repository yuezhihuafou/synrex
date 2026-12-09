import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from "react";
import type { ConsoleLocale } from "../console-i18n.js";
import type { CouncilMode, CouncilRecord } from "../../coding-workflow-types.js";
import type { WorkflowConfig, WorkflowRunRecord, WorkflowRunStatusView, ThreadItem } from "./types.js";
import { COPY } from "./copy.js";
import { shortTime, folderLabel, statusTone } from "./formatters.js";
import { apiJson, useCockpitPolling } from "./api.js";
import { WorkspacePicker } from "./WorkspacePicker.js";
import { CouncilThread } from "./CouncilThread.js";
import { ExecutionBubble } from "./ExecutionBubble.js";
import { Composer } from "./Composer.js";
import { parseWorkflowConsoleSelection } from "../../workflow-console-links.js";
export function WorkflowCockpit({
  locale,
  onOpenNodes,
  initialSearch = window.location.search,
}: {
  locale: ConsoleLocale;
  onOpenNodes: () => void;
  initialSearch?: string;
}) {
  const t = COPY[locale];
  const [config, setConfig] = useState<WorkflowConfig | null>(null);
  const [councils, setCouncils] = useState<CouncilRecord[]>([]);
  const [runs, setRuns] = useState<WorkflowRunRecord[]>([]);
  const [error, setError] = useState("");
  const [busyAction, setBusyAction] = useState(false);

  // Navigation: "" means New Chat composer view; otherwise "cnc_..." or "wfr_..."
  const [linkSelection] = useState(() => parseWorkflowConsoleSelection(initialSearch));
  const [selectedThreadId, setSelectedThreadId] = useState<string>(linkSelection.id ?? "");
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
  const [hydratedKey, setHydratedKey] = useState("");
  const [needBindDir, setNeedBindDir] = useState(false);

  const feedEndRef = useRef<HTMLDivElement | null>(null);

  const loadAll = useCallback(async (signal?: AbortSignal) => {
    try {
      const [cfg, runList, councilList] = await Promise.all([
        apiJson<WorkflowConfig>("/console/api/workflows/config", { signal }),
        apiJson<{ runs: WorkflowRunRecord[] }>("/console/api/workflows/runs?includeTerminal=1", { signal }),
        apiJson<{ councils: CouncilRecord[] }>("/console/api/workflows/councils", { signal }).catch(() => ({ councils: [] })),
      ]);
      if (signal?.aborted) return;
      setConfig(cfg);
      setRuns(runList.runs);
      setCouncils(councilList.councils);
      setError("");

      const readyWorkers = cfg.workers.filter((w) => w.enabled && w.available);
      setParticipants((prev) => prev.length > 0 ? prev : readyWorkers.slice(0, 2).map((w) => w.id));
      setWorkspaceRoot((prev) => prev || cfg.allowedRoots[0] || "");
    } catch (err) {
      if (!signal?.aborted) setError(err instanceof Error ? err.message : "Failed to load workspace");
    }
  }, []);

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


  useCockpitPolling(async (signal) => {
    await loadAll(signal);
    if (signal.aborted) return;
    try {
      if (selectedThreadId.startsWith("cnc_")) {
        const { council } = await apiJson<{ council: CouncilRecord }>(
          `/console/api/workflows/councils/${encodeURIComponent(selectedThreadId)}`, { signal });
        if (signal.aborted) return;
        setLiveCouncil(council);
        setCouncils(prev => prev.map(c => c.councilId === council.councilId ? council : c));
      }
      if (activeRunId) {
        const view = await apiJson<WorkflowRunStatusView>(`/console/api/workflows/runs/${encodeURIComponent(activeRunId)}`, { signal });
        if (!signal.aborted) setRunDetail(view);
      } else setRunDetail(null);
    } catch (err) {
      if (!signal.aborted) { setRunDetail(null); setError(err instanceof Error ? err.message : "Workflow or council not found"); }
    }
  }, selectedThreadId + ":" + activeRunId);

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
        const created = await apiJson<{ run?: WorkflowRunRecord; council?: CouncilRecord }>("/console/api/workflows/runs", {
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
        if (created.council) {
          setLiveCouncil(created.council);
          setSelectedThreadId(created.council.councilId);
          await loadAll();
          return;
        }
        if (!created.run) throw new Error("Server did not return a run or council");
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
            requireApproval: true,
            expectedRound: council.currentRound,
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

      {(error || linkSelection.error) && <div className="error-banner" role="alert">{error || linkSelection.error}</div>}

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
<CouncilThread selectedCouncil={selectedCouncil} locale={locale} busyAction={busyAction} handleCancelCouncil={handleCancelCouncil} />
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
                                <option value="">{locale === "zh" ? "自动选择异构 Critic" : "Automatic heterogeneous Critic"}</option>
                                {enabledWorkers.filter((w) => w.id !== dispatchWorker).map((w) => <option key={w.id} value={w.id}>{w.id}</option>)}
                              </select>
                            </label>
                            <label className="cw-check cw-field-full">
                              <input type="checkbox" checked disabled />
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
<Composer isNewChat={isNewChat} canFollowup={canFollowup} scopeMode={scopeMode} workspaceRoot={workspaceRoot} enabledWorkers={enabledWorkers} participants={participants} showAdvanced={showAdvanced} directCode={directCode} councilMode={councilMode} draft={draft} busyAction={busyAction} locale={locale} setDirModalOpen={setDirModalOpen} setParticipants={setParticipants} setShowAdvanced={setShowAdvanced} setCouncilMode={setCouncilMode} setDirectCode={setDirectCode} setScopeMode={setScopeMode} setDraft={setDraft} handleSend={handleSend} handleComposerKeyDown={handleComposerKeyDown} />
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
