import { useState } from "react";
import type { ConsoleLocale } from "../console-i18n.js";
import type { WorkflowRunRecord } from "./types.js";
import { apiJson } from "./api.js";

interface Preview {
  sourceRoot: string; worktreeRoot: string; targetRef: string; targetHeadSha: string;
  worktreeHeadSha: string; candidateDigest: string; verificationFingerprint: string;
  fastForwardPossible: boolean; targetDirty: boolean; dirtyReasons: string[]; cleanupBlockers: string[];
}

export function DeliveryActions({ run, locale }: { run: WorkflowRunRecord; locale: ConsoleLocale }) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
  const [reauthorized, setReauthorized] = useState(false);
  const zh = locale === "zh";
  if (run.status !== "completed") return null;
  const approved = run.steps.some(s => s.kind === "approval" && s.governanceTier === "L2"
    && run.stepOutcomes.some(o => o.stepId === s.id && o.status === "completed" && o.approval?.actorSource === "human_console"
      && o.approval.decision === "approve" && o.approval.candidateBinding === preview?.verificationFingerprint));
  async function authorize() {
    setBusy(true);
    try {
      await apiJson(`/console/api/workflows/runs/${encodeURIComponent(run.runId)}/approve`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision: "approve" }),
      });
      setReauthorized(true); setMessage(zh ? "已授权当前候选；尚未合并。" : "Current candidate authorized; merge has not occurred.");
    } catch (error) { setMessage(String(error)); }
    finally { setBusy(false); }
  }
  async function act(action: "preview" | "export-patch" | "merge" | "cleanup") {
    setBusy(true); setMessage("");
    try {
      const body = action === "merge" && preview ? {
        tier: "L2", runId: run.runId, workspaceId: run.workspaceId,
        sourceRoot: preview.sourceRoot, targetRef: preview.targetRef,
        expectedTargetSha: preview.targetHeadSha, candidateDigest: preview.candidateDigest,
        verificationFingerprint: preview.verificationFingerprint,
      } : {};
      const result = await apiJson<Preview>(`/console/api/workflows/runs/${encodeURIComponent(run.runId)}/delivery/${action}`, {
        method: action === "preview" ? "GET" : "POST",
        headers: { "Content-Type": "application/json" },
        ...(action === "preview" ? {} : { body: JSON.stringify(body) }),
      });
      setReauthorized(false);
      if (action === "preview") setPreview(result);
      else { setMessage(JSON.stringify(result, null, 2)); setPreview(null); }
      setConsent(false);
    } catch (error) { setMessage(String(error)); setPreview(null); setConsent(false); }
    finally { setBusy(false); }
  }
  return <div className="ck-inline-approve">
    <strong>{zh ? "安全交付" : "Safe delivery"}</strong>
    <div className="ck-policy-pills">
      <button disabled={busy} onClick={() => void act("preview")}>Preview</button>
      <button disabled={busy} onClick={() => void act("export-patch")}>{zh ? "导出 Patch" : "Export Patch"}</button>
      <button disabled={busy || !(approved || reauthorized) || !consent || !preview?.fastForwardPossible || preview.targetDirty} onClick={() => void act("merge")}>{zh ? "Fast-Forward 合并" : "Fast-forward merge"}</button>
      <button disabled={busy || !preview || preview.cleanupBlockers.length > 0} onClick={() => void act("cleanup")}>{zh ? "安全清理 worktree" : "Clean worktree safely"}</button>
    </div>
    {preview && <>
      <p>{zh ? "目标分支" : "Target branch"}: <code>{preview.targetRef}</code><br />SHA: <code>{preview.targetHeadSha}</code></p>
      {!approved && !reauthorized && <button disabled={busy} onClick={() => void authorize()}>{zh ? "L2：重新授权当前候选（不合并）" : "L2: authorize current candidate (no merge)"}</button>}
      <pre>{JSON.stringify(preview, null, 2)}</pre>
      {(approved || reauthorized) && <label><input type="checkbox" checked={consent} onChange={e => setConsent(e.target.checked)} />{zh ? "L2：批准以上目标 SHA 与候选内容的本地合并" : "L2: approve local merge of this target SHA and candidate"}</label>}
    </>}
    {message && <pre role="status">{message}</pre>}
  </div>;
}
