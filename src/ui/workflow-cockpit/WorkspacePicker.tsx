import { useEffect, useState } from "react";
import type { ConsoleLocale } from "../console-i18n.js";
import type { WorkspaceBrowseResult } from "../../roots.js";
import { COPY } from "./copy.js";
import { folderLabel } from "./formatters.js";
import { apiJson } from "./api.js";
export function WorkspacePicker({
  locale,
  allowedRoots,
  value,
  onChange,
}: {
  locale: ConsoleLocale;
  allowedRoots: string[];
  value: string;
  onChange: (path: string) => void;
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
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ depth: "2" });
      if (root) params.set("root", root);
      if (query.trim()) params.set("q", query.trim());
      void apiJson<WorkspaceBrowseResult>(`/console/api/workflows/browse?${params}`, { signal: controller.signal })
        .then((data) => { if (!controller.signal.aborted) setResult(data); })
        .catch((err: unknown) => { if (!controller.signal.aborted) setError(err instanceof Error ? err.message : String(err)); })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, 150);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [root, query]);

  const navigate = (nextRoot: string) => { setRoot(nextRoot); setQuery(""); };

  return (
    <div className="ck-workspace-picker">
      <div className="ck-policy-pills" role="group">
        {["", ...allowedRoots].map((p) => (
          <button
            key={p}
            type="button"
            title={p || t.allRoots}
            className={`cw-chip ${root === p ? "selected" : ""}`}
            onClick={() => navigate(p)}
          >
            {p ? folderLabel(p) : t.allRoots}
          </button>
        ))}
        {result?.parentPath && (
          <button type="button" className="cw-chip" onClick={() => navigate(result.parentPath!)}>
            {t.up}
          </button>
        )}
      </div>
      <input
        className="chat-search-input"
        type="search"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={t.searchDir}
      />
      <div className="ck-directory-list" aria-busy={loading}>
        {loading && <p>{t.loading}</p>}
        {error && <p className="form-error">{error}</p>}
        {!loading && !error && result?.entries.length === 0 && <p>{t.noDirs}</p>}
        {result?.entries.map((entry) => (
          <div key={entry.path} className={`ck-directory-row ${value === entry.path ? "selected" : ""}`}>
            <button type="button" className="ck-directory-select" onClick={() => onChange(entry.path)} title={entry.path}>
              <strong>
                {entry.name}
                {entry.isGitRepo && <span className="ck-policy-tag" style={{ marginLeft: 6 }}>Git</span>}
                {entry.isRos2Pkg && <span className="ck-policy-tag" style={{ marginLeft: 6 }}>ROS2</span>}
              </strong>
              <small>{entry.relativePath || entry.path}</small>
            </button>
            {entry.hasChildren && (
              <button type="button" className="cw-chip" onClick={() => navigate(entry.path)}>
                {t.enter}
              </button>
            )}
          </div>
        ))}
      </div>
      {result?.truncated && <small style={{ color: "var(--ink-3)" }}>{t.truncated}</small>}
      <label className="cw-field">
        <span>{t.customPath}</span>
        <input value={value} onChange={(e) => onChange(e.target.value)} placeholder={allowedRoots[0] || ""} />
      </label>
    </div>
  );
}
