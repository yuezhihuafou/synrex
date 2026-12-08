import { randomUUID } from "node:crypto";

export type RunState = "working" | "waiting" | "input_required" | "completed" | "failed" | "cancelled";
export type CouncilState = "running" | "ready" | "dispatched" | "failed" | "cancelled";
interface EventHeader {
  schemaVersion: 1;
  eventId: string;
  timestamp: string;
  node?: string;
  correlationId: string;
  revision?: number;
}
type EventData =
  | { type: "workflow.run.status"; runId: string; workflowId: string; workspaceId?: string; status: RunState; previousStatus?: RunState }
  | { type: "council.lifecycle"; councilId: string; status: CouncilState; previousStatus?: CouncilState; round: number; runId?: string };
export type ExecutionEvent = EventHeader & EventData;
export type ExecutionEventInput = Pick<EventHeader, "correlationId" | "node" | "revision"> & EventData;
type Subscriber = {
  handler: (event: ExecutionEvent) => void | Promise<void>;
  queue: ExecutionEvent[];
  busy: boolean;
  active: boolean;
};

/** Best-effort observation only. Each subscriber owns a bounded FIFO and one in-flight call. */
export class ExecutionEventBus {
  private readonly subscribers = new Set<Subscriber>();
  private readonly capacity: number;
  private accepting = true;
  private droppedCount = 0;
  private errorCount = 0;

  constructor(options: { capacity?: number } = {}) {
    this.capacity = options.capacity ?? 128;
    if (!Number.isSafeInteger(this.capacity) || this.capacity < 1) throw new Error("Invalid event queue capacity.");
  }

  subscribe(handler: Subscriber["handler"]): () => void {
    if (!this.accepting) throw new Error("Execution event bus is closed.");
    const subscriber: Subscriber = { handler, queue: [], busy: false, active: true };
    this.subscribers.add(subscriber);
    return () => this.remove(subscriber);
  }

  publish(input: ExecutionEventInput): void {
    if (!this.accepting) { this.droppedCount++; return; }
    // Explicit allowlist: never forward arbitrary object properties, prompts, errors or output.
    const header: EventHeader = {
      schemaVersion: 1, eventId: randomUUID(), timestamp: new Date().toISOString(),
      correlationId: input.correlationId, node: input.node, revision: input.revision,
    };
    const event: ExecutionEvent = Object.freeze(input.type === "workflow.run.status"
      ? { ...header, type: input.type, runId: input.runId, workflowId: input.workflowId,
          workspaceId: input.workspaceId, status: input.status, previousStatus: input.previousStatus }
      : { ...header, type: input.type, councilId: input.councilId, status: input.status,
          previousStatus: input.previousStatus, round: input.round, runId: input.runId });
    for (const subscriber of this.subscribers) {
      if (subscriber.queue.length >= this.capacity) { this.droppedCount++; continue; }
      subscriber.queue.push(event);
      this.drain(subscriber);
    }
  }

  private drain(subscriber: Subscriber): void {
    if (!subscriber.active || subscriber.busy) return;
    const event = subscriber.queue.shift();
    if (!event) return;
    subscriber.busy = true;
    void Promise.resolve().then(() => {
      if (subscriber.active) return subscriber.handler(event);
    }).catch(() => { this.errorCount++; }).finally(() => {
      subscriber.busy = false;
      this.drain(subscriber);
    });
  }

  /** False means the deadline expired; callbacks are never awaited by producers. */
  async flush(timeoutMs = 1000): Promise<boolean> {
    const deadline = Date.now() + (Number.isFinite(timeoutMs) ? Math.max(0, timeoutMs) : 1000);
    while ([...this.subscribers].some(s => s.busy || s.queue.length)) {
      if (Date.now() >= deadline) return false;
      await new Promise(resolve => setTimeout(resolve, Math.min(5, deadline - Date.now())));
    }
    return true;
  }

  async close(timeoutMs = 1000): Promise<boolean> {
    this.accepting = false;
    const drained = await this.flush(timeoutMs);
    for (const subscriber of this.subscribers) this.remove(subscriber);
    return drained;
  }

  private remove(subscriber: Subscriber): void {
    subscriber.active = false;
    this.droppedCount += subscriber.queue.length;
    subscriber.queue.length = 0;
    this.subscribers.delete(subscriber);
  }

  stats() {
    return { droppedCount: this.droppedCount, errorCount: this.errorCount,
      subscriberCount: this.subscribers.size, closed: !this.accepting,
      queuedCount: [...this.subscribers].reduce((n, s) => n + s.queue.length, 0) };
  }
}
