import type { ConsoleLocale } from "../console-i18n.js";
import type { Dispatch, SetStateAction, FormEvent, KeyboardEvent } from "react";
import type { CouncilMode } from "../../coding-workflow-types.js";
import type { WorkflowConfig } from "./types.js";
import { COPY } from "./copy.js";
import { folderLabel } from "./formatters.js";
export function Composer({ isNewChat, canFollowup, scopeMode, workspaceRoot, enabledWorkers, participants, showAdvanced, directCode, councilMode, draft, busyAction, locale, setDirModalOpen, setParticipants, setShowAdvanced, setCouncilMode, setDirectCode, setScopeMode, setDraft, handleSend, handleComposerKeyDown }: {
 isNewChat: boolean;
 canFollowup: boolean;
 scopeMode: "workspace" | "brainstorm";
 workspaceRoot: string;
 enabledWorkers: WorkflowConfig["workers"];
 participants: string[];
 showAdvanced: boolean;
 directCode: boolean;
 councilMode: CouncilMode;
 draft: string;
 busyAction: boolean;
 locale: ConsoleLocale;
 setDirModalOpen: Dispatch<SetStateAction<boolean>>;
 setParticipants: Dispatch<SetStateAction<string[]>>;
 setShowAdvanced: Dispatch<SetStateAction<boolean>>;
 setCouncilMode: Dispatch<SetStateAction<CouncilMode>>;
 setDirectCode: Dispatch<SetStateAction<boolean>>;
 setScopeMode: Dispatch<SetStateAction<"workspace" | "brainstorm">>;
 setDraft: Dispatch<SetStateAction<string>>;
 handleSend: (e?: FormEvent) => void;
 handleComposerKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
}) { const t = COPY[locale]; return (            <form className="chat-composer" onSubmit={handleSend}>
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
            </form>); }
