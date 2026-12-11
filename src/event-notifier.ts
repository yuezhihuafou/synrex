/**
 * Minimal, silent-by-default one-way event notifier for terminal and blocking
 * Synrex Runtime state transitions. Never sends routine step-progress noise.
 */

import type { ExecutionEventBus } from "./execution-events.js";

/** Metadata-only bridge; existing direct notify callers remain supported. */
export function subscribeNotifierToExecutionEvents(bus: ExecutionEventBus, notifier: Pick<RuntimeEventNotifier, "notify">): () => void {
  return bus.subscribe(async (event) => {
    if (event.type !== "workflow.run.status" || event.status === "working" || event.status === "waiting") return;
    await notifier.notify({
      event: event.status, runId: event.runId, workflowId: event.workflowId,
      workspaceId: event.workspaceId, node: event.node,
      title: event.workflowId, summary: `Workflow run entered ${event.status}.`, timestamp: event.timestamp,
    });
  });
}

export type RuntimeNotificationEvent =
  | "completed"
  | "input_required"
  | "failed"
  | "cancelled";

export interface RuntimeNotificationPayload {
  event: RuntimeNotificationEvent;
  runId: string;
  workflowId: string;
  workspaceId?: string;
  node?: string;
  title: string;
  summary: string;
  policy?: string;
  reason?: string;
  timestamp: string;
}

export interface EventNotifierConfig {
  enabled?: boolean;
  webhookUrl?: string | null;
  authHeader?: string | null;
  timeoutMs?: number;
  events?: readonly RuntimeNotificationEvent[];
}

export interface EventNotificationReceipt {
  sent: boolean;
  skippedReason?: string;
  statusCode?: number;
  error?: string;
}

const DEFAULT_EVENTS: ReadonlySet<RuntimeNotificationEvent> = new Set([
  "completed",
  "input_required",
  "failed",
  "cancelled",
]);

export function validateNotificationWebhookUrl(raw: string): string {
  const trimmed = raw.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Invalid notification webhook URL.");
  }
  const loopback = parsed.hostname === "127.0.0.1"
    || parsed.hostname === "localhost"
    || parsed.hostname === "::1"
    || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) {
    throw new Error("Notification webhook URL must use HTTPS (or HTTP loopback).");
  }
  if (parsed.username || parsed.password) {
    throw new Error("Notification webhook URL must not embed credentials.");
  }
  return parsed.toString();
}

export class RuntimeEventNotifier {
  private readonly enabled: boolean;
  private readonly webhookUrl?: string;
  private readonly authHeader?: string;
  private readonly timeoutMs: number;
  private readonly events: ReadonlySet<RuntimeNotificationEvent>;
  private readonly fetchImpl: typeof fetch;

  constructor(
    config: EventNotifierConfig = {},
    options: { fetchImpl?: typeof fetch } = {},
  ) {
    this.enabled = Boolean(config.enabled && config.webhookUrl?.trim());
    this.webhookUrl = this.enabled && config.webhookUrl
      ? validateNotificationWebhookUrl(config.webhookUrl)
      : undefined;
    this.authHeader = config.authHeader?.trim() || undefined;
    this.timeoutMs = Math.max(1_000, Math.min(30_000, Math.trunc(config.timeoutMs ?? 8_000)));
    this.events = config.events?.length ? new Set(config.events) : DEFAULT_EVENTS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  get active(): boolean {
    return Boolean(this.enabled && this.webhookUrl);
  }

  async notify(payload: RuntimeNotificationPayload): Promise<EventNotificationReceipt> {
    if (!this.active || !this.webhookUrl) {
      return { sent: false, skippedReason: "disabled" };
    }
    if (!this.events.has(payload.event)) {
      return { sent: false, skippedReason: "event_filtered" };
    }

    const body = JSON.stringify({
      source: "synrex",
      ...payload,
      summary: payload.summary.slice(0, 1_500),
      ...(payload.reason ? { reason: payload.reason.slice(0, 500) } : {}),
    });

    const headers: Record<string, string> = {
      "content-type": "application/json",
      "user-agent": "synrex-runtime-notifier/2.1",
    };
    if (this.authHeader) {
      headers.authorization = this.authHeader;
    }

    let lastError = "";
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      timer.unref?.();
      try {
        const response = await this.fetchImpl(this.webhookUrl, {
          method: "POST",
          headers,
          body,
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (response.ok) {
          return { sent: true, statusCode: response.status };
        }
        lastError = `HTTP ${response.status}`;
        if (response.status >= 400 && response.status < 500 && response.status !== 429) {
          return { sent: false, statusCode: response.status, error: lastError };
        }
      } catch (error) {
        clearTimeout(timer);
        lastError = error instanceof Error ? error.message : String(error);
      }
    }
    return { sent: false, error: redactSecret(lastError, this.authHeader) };
  }
}

function redactSecret(message: string, secret?: string): string {
  if (!secret || secret.length < 6) return message;
  return message.split(secret).join("[REDACTED]");
}
