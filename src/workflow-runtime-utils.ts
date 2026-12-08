import { createHash } from "node:crypto";

export type ExecutionErrorCode = "missing_cli" | "protocol_incompatible" | "auth_expired" | "rate_limited" | "network" | "sandbox_unavailable" | "timeout" | "cancelled" | "unknown_outcome" | "fatal";

export function classifyExecutionError(message: string): { errorCode: ExecutionErrorCode; retryable: boolean } {
  const text = message.toLowerCase();
  if (/unknown.outcome|termination.*unconfirmed/.test(text)) return { errorCode: "unknown_outcome", retryable: false };
  if (/cancelled|canceled|abort/.test(text)) return { errorCode: "cancelled", retryable: false };
  if (/sandbox|bwrap/.test(text)) return { errorCode: "sandbox_unavailable", retryable: false };
  if (/enoent|executable not found|package not found|missing.cli/.test(text)) return { errorCode: "missing_cli", retryable: false };
  if (/protocol|unknown.method|invalid.*json/.test(text)) return { errorCode: "protocol_incompatible", retryable: false };
  const result = classifyProviderError(message);
  const errorCode = result.kind === "stalled" ? "timeout" : result.kind === "transient" ? "network" : result.kind;
  return { errorCode, retryable: ["network", "rate_limited", "timeout"].includes(errorCode) };
}

export function errorSignature(text: string): string {
  const normalized = text
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?z\b/g, "<ts>")
    .replace(/\b(?:0x)?[0-9a-f]{8,}\b/g, "<hex>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 512);
  return createHash("sha256").update(normalized).digest("hex").slice(0, 16);
}

/** Classify provider errors into recoverable wait windows vs human intervention. */
export function classifyProviderError(message: string): {
  kind: "rate_limited" | "auth_expired" | "stalled" | "transient" | "fatal";
  retryAfterMs?: number;
} {
  const lower = message.toLowerCase();
  if (/rate.?limit|usage.?limit|too many requests|\b429\b|quota.?exceeded|try again in/.test(lower)) {
    const minMatch = lower.match(/(?:retry|try again|wait|reset)[^\d]{0,20}(\d+)\s*(?:m|min|minute)/);
    const secMatch = lower.match(/(?:retry|try again|wait|reset)[^\d]{0,20}(\d+)\s*(?:s|sec|second)/);
    const retryAfterMs = minMatch
      ? Number(minMatch[1]) * 60_000
      : secMatch
        ? Number(secMatch[1]) * 1_000
        : 60_000;
    return { kind: "rate_limited", retryAfterMs: Math.max(5_000, Math.min(30 * 60_000, retryAfterMs)) };
  }
  if (/unauthorized|invalid.?api.?key|token.?expired|not logged in|login required|authentication|forbidden|\b401\b|\b403\b/.test(lower)) {
    return { kind: "auth_expired" };
  }
  if (/timed? ?out|stalled|deadlock|no activity/.test(lower)) {
    return { kind: "stalled" };
  }
  if (/econnreset|etimedout|eai_again|network|socket hang up|\b502\b|\b503\b|\b504\b/.test(lower)) {
    return { kind: "transient", retryAfterMs: 10_000 };
  }
  return { kind: "fatal" };
}

