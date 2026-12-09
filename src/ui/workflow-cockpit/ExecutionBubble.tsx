import type { ConsoleLocale } from "../console-i18n.js";
import { COPY } from "./copy.js";
import type { WorkflowRunStatusView } from "./types.js";
import { folderLabel, statusTone, localizeStepTitle, localizeStepStatus, localizeRisk } from "./formatters.js";
import { DeliveryActions } from "./DeliveryActions.js";
export function ExecutionBubble({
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

      <DeliveryActions key={run.runId} run={run} locale={locale} />
      {run.stepOutcomes.some(o => o.approval?.actorSource === "human_console" && o.approval.decision === "approve") &&
        <p>{locale === "zh" ? "审批已记录。合并状态以安全交付操作结果为准。" : "Approval recorded. Merge status comes from the delivery operation result."}</p>}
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
