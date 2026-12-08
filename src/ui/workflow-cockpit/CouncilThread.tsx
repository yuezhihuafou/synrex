import type { ConsoleLocale } from "../console-i18n.js";
import type { CouncilRecord, CouncilProposal } from "../../coding-workflow-types.js";
import { COPY } from "./copy.js";
import { statusTone, localizeStepStatus } from "./formatters.js";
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


export function CouncilThread({ selectedCouncil, locale, busyAction, handleCancelCouncil }: {
 selectedCouncil: CouncilRecord; locale: ConsoleLocale; busyAction: boolean; handleCancelCouncil: (id: string) => Promise<void>;
}) { const t = COPY[locale]; return <>                {/* Round 1 User Message */}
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

</>; }
