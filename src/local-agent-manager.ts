import { resolve } from "node:path";
import { Result, type Result as BetterResult } from "better-result";
import {
  AgentConflictError,
  AgentScopeError,
  AgentStoreError,
  AgentTargetError,
  isLocalAgentError,
  isProgrammerDefect,
  type LocalAgentError,
} from "./local-agent-errors.js";
import {
  type LocalAgentProfile,
  type LocalAgentProvider,
  isLocalAgentProvider,
} from "./local-agent-profiles.js";
import {
  resolveLocalAgentTarget,
} from "./local-agent-targets.js";
import {
  type LocalAgentEvent,
  type LocalAgentEventData,
  type LocalAgentEventKind,
  type LocalAgentStats,
  type LocalAgentRecord,
  type LocalAgentStore,
  type LocalAgentWorkspaceScope,
} from "./local-agent-store.js";
import {
  type LocalAgentDriver,
  type LocalAgentRunCallbacks,
  type LocalAgentRunInput,
  type LocalAgentRuntimeContext,
  type LocalAgentWriteMode,
} from "./local-agent-runtime.js";
import { LocalAgentRuntimePool } from "./local-agent-runtime-pool.js";
import {
  LocalAgentContextPacks, type AgentContextRequest, type AgentContextMetrics,
} from "./local-agent-context-pack.js";
import {
  captureAgentGit,
  LocalAgentEvidenceStore,
  type AgentGitObservation,
} from "./local-agent-evidence.js";
import { authorizeAgentWorkspaceRoot, type ManagedWorktreeAuthorization } from "./managed-worktree-authorization.js";
import {
  isSubagentProviderEnabled,
  type SubagentsConfig,
} from "./local-agent-config.js";

export interface StartLocalAgentInput {
  ephemeral?: boolean;
  target: string;
  prompt: string;
  workspaceRoot: string;
  workspaceId?: string;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  context?: AgentContextRequest;
}

export interface RunOverrides {
  ephemeral?: boolean;
  model?: string;
  effort?: string;
  writeMode?: LocalAgentWriteMode;
  context?: AgentContextRequest;
}

export interface LocalAgentManagerLogger {
  (level: "info" | "warn" | "error", event: string, fields: Record<string, unknown>): void;
}

export interface LocalAgentManagerOptions {
  store: LocalAgentStore;
  drivers: readonly LocalAgentDriver[];
  pool: LocalAgentRuntimePool;
  loadProfiles: (workspaceRoot: string) => Promise<LocalAgentProfile[]>;
  agentDir?: string;
  allowedRoots?: readonly string[];
  managedWorktrees?: ManagedWorktreeAuthorization;
  logger?: LocalAgentManagerLogger;
  subagents: SubagentsConfig;
  evidenceStore?: LocalAgentEvidenceStore;
  contextPacks?: LocalAgentContextPacks;
}

export type AgentStartError = AgentTargetError | AgentScopeError | AgentConflictError | AgentStoreError;
export type AgentContinueError = AgentStartError;
export type AgentLookupError = AgentTargetError | AgentScopeError | AgentStoreError;
export type AgentListError = AgentScopeError | AgentStoreError;

export interface AgentCancelResult {
  record: LocalAgentRecord | null;
  cancelled: boolean;
  terminationConfirmed: boolean;
  note?: string;
}

/**
 * Owns one durable Synrex agent's turn lifecycle. Provider runtimes remain
 * below this seam; this class only translates records into provider inputs and
 * persists the result.
 */
export class LocalAgentManager {
  private readonly store: LocalAgentStore;
  private readonly drivers = new Map<LocalAgentProvider, LocalAgentDriver>();
  private readonly pool: LocalAgentRuntimePool;
  private readonly loadProfiles: (workspaceRoot: string) => Promise<LocalAgentProfile[]>;
  private readonly agentDir?: string;
  private readonly allowedRoots?: readonly string[];
  private readonly managedWorktrees?: ManagedWorktreeAuthorization;
  private readonly logger?: LocalAgentManagerLogger;
  private readonly subagents: SubagentsConfig;
  private readonly evidenceStore?: LocalAgentEvidenceStore;
  private readonly contextPacks?: LocalAgentContextPacks;
  private readonly activeTurns = new Map<string, Promise<void>>();
  private readonly controllers = new Map<string, AbortController>();

  async archive(id: string, scope: LocalAgentWorkspaceScope) {
    const existing = this.get(id, scope);
    if (existing.isErr()) return existing;
    const record = existing.value;
    if (this.activeTurns.has(id) || ["running", "starting"].includes(record.status)) {
      return Result.ok({ archived: false, supported: true, note: "Agent termination is not confirmed." });
    }
    const driver = this.drivers.get(record.provider);
    if (!driver || !record.providerSessionId) return Result.ok({ archived: false, supported: false, note: "No provider session." });
    const archive = this.pool.archiveSession(driver, {
      agentId: id, provider: record.provider, workspaceRoot: record.workspaceRoot,
      providerSessionId: record.providerSessionId, agentDir: this.agentDir,
    });
    const guard = archive.then(() => {}, () => {});
    this.activeTurns.set(id, guard);
    try { return Result.ok(await archive); }
    finally { if (this.activeTurns.get(id) === guard) this.activeTurns.delete(id); }
  }

  async cancel(id: string, scope: LocalAgentWorkspaceScope, reason = "Cancelled by operator."): Promise<BetterResult<AgentCancelResult, AgentLookupError>> {
    const existing = this.get(id, scope);
    if (existing.isErr()) return existing;
    const turn = this.activeTurns.get(id);
    if (!turn) {
      const confirmed = !["running", "starting"].includes(existing.value.status);
      return Result.ok({ record: existing.value, cancelled: existing.value.errorCode === "cancelled", terminationConfirmed: confirmed });
    }
    this.controllers.get(id)?.abort(reason);
    let timer: NodeJS.Timeout | undefined;
    const confirmed = await Promise.race([
      turn.then(() => true, () => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 7_000); }),
    ]);
    clearTimeout(timer);
    const current = this.get(id, scope);
    if (current.isErr()) return current;
    return Result.ok({ record: current.value, cancelled: true, terminationConfirmed: confirmed,
      ...(!confirmed ? { note: "Cancellation requested; provider termination has not been confirmed." } : {}) });
  }
  private accepting = true;
  private closePromise?: Promise<void>;

  constructor(options: LocalAgentManagerOptions) {
    this.store = options.store;
    for (const driver of options.drivers) this.drivers.set(driver.provider, driver);
    this.pool = options.pool;
    this.loadProfiles = options.loadProfiles;
    this.agentDir = options.agentDir;
    this.allowedRoots = options.allowedRoots;
    this.managedWorktrees = options.managedWorktrees;
    this.logger = options.logger;
    this.subagents = options.subagents;
    this.evidenceStore = options.evidenceStore;
    this.contextPacks = options.contextPacks;
  }

  reconcileActiveRuns(message?: string): BetterResult<number, AgentStoreError> {
    return this.store.reconcileActiveRunsResult(message);
  }

  async start(input: StartLocalAgentInput): Promise<BetterResult<LocalAgentRecord, AgentStartError>> {
    const manager = this;
    return Result.gen(async function* () {
      yield* manager.acceptingResult("start");
      const workspaceRoot = yield* manager.authorizeWorkspace(
        input.workspaceRoot,
        input.workspaceId,
        "start",
      );
      const profiles = yield* Result.await(manager.loadProfilesResult(workspaceRoot, input.target));
      const target = resolveLocalAgentTarget(
        input.target,
        profiles,
        input.model,
        input.effort,
        manager.subagents.providers,
      );
      if (!target) {
        return Result.err(new AgentTargetError({
          code: "UNKNOWN_TARGET",
          target: input.target,
          retryable: false,
          message: `Unknown subagent profile or provider: ${input.target}.`,
        }));
      }
      if (target.kind === "profile" && target.profile.disabled) {
        return Result.err(new AgentTargetError({
          code: "PROVIDER_DISABLED",
          target: target.name,
          provider: target.provider,
          retryable: false,
          message: `Subagent profile is disabled: ${target.name}.`,
        }));
      }
      yield* manager.providerEnabledResult(target.provider, target.name, "start");
      yield* manager.driverResult(target.provider, "start");
      const record = yield* manager.store.createResult({
        workspaceId: input.workspaceId,
        workspaceRoot,
        profileName: target.name,
        provider: target.provider,
        model: target.model,
        effort: target.effort,
      });
      return manager.begin(record, input.prompt, {
        model: target.model,
        effort: target.effort,
        writeMode: input.writeMode,
        ephemeral: input.ephemeral,
        context: input.context,
      }, input.workspaceId);
    });
  }

  async continue(
    agentId: string,
    prompt: string,
    overrides: RunOverrides = {},
    scope: LocalAgentWorkspaceScope,
  ): Promise<BetterResult<LocalAgentRecord, AgentContinueError>> {
    const manager = this;
    return Result.gen(async function* () {
      yield* manager.acceptingResult("continue", agentId);
      const record = yield* manager.store.getByIdResult(agentId);
      if (!record) return Result.err(agentNotFound(agentId));
      yield* manager.agentWorkspaceResult(record, scope, "continue");
      const profiles = yield* Result.await(manager.loadProfilesResult(record.workspaceRoot, record.profileName));
      yield* manager.profileForRecordResult(record, profiles);
      yield* manager.providerEnabledResult(record.provider, record.profileName, "continue");
      yield* manager.driverResult(record.provider, "continue", agentId);
      return manager.begin(record, prompt, overrides, scope.workspaceId);
    });
  }

  get(
    agentId: string,
    scope: LocalAgentWorkspaceScope,
    options: { includeEvidence?: boolean; evidenceRef?: string } = {},
  ): BetterResult<LocalAgentRecord, AgentLookupError> {
    const lookup = this.store.getByIdResult(agentId);
    if (lookup.isErr()) return lookup;
    const record = lookup.value;
    if (!record) return Result.err(agentNotFound(agentId));
    const scoped = this.agentWorkspaceResult(record, scope, "get");
    if (scoped.isErr()) return scoped;
    if (!this.evidenceStore) return Result.ok(record);
    try {
      const evidenceSummary = this.evidenceStore.latest(record.id);
      if (!evidenceSummary) return Result.ok(record);
      return Result.ok({
        ...record,
        evidenceSummary,
        ...(options.includeEvidence ? {
          evidence: this.evidenceStore.read(record.id, options.evidenceRef ?? evidenceSummary.ref),
        } : {}),
      });
    } catch (error) {
      this.log("warn", "local_agent_evidence_read_failed", {
        agentId: record.id, error: errorMessage(error),
      });
      if (options.includeEvidence) {
        return Result.err(new AgentStoreError("read_agent_evidence", error));
      }
      return Result.ok(record);
    }
  }

  list(scope: LocalAgentWorkspaceScope): BetterResult<LocalAgentRecord[], AgentListError> {
    return this.authorizeWorkspace(scope.workspaceRoot, scope.workspaceId, "list").andThen((workspaceRoot) => (
      this.store.listResult({
        workspaceId: scope.workspaceId,
        workspaceRoot,
      })
    ));
  }

  events(agentId: string, scope: LocalAgentWorkspaceScope, afterSeq = 0, limit = 100): BetterResult<LocalAgentEvent[], AgentLookupError> {
    const existing = this.get(agentId, scope);
    if (existing.isErr()) return existing;
    return this.store.listEventsResult(agentId, afterSeq, limit);
  }

  stats(scope: LocalAgentWorkspaceScope): BetterResult<LocalAgentStats, AgentListError> {
    return this.authorizeWorkspace(scope.workspaceRoot, scope.workspaceId, "stats").andThen((workspaceRoot) => (
      this.store.statsResult({ workspaceId: scope.workspaceId, workspaceRoot })
    ));
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.accepting = false;
    const turns = Array.from(this.activeTurns.values());
    this.closePromise = (async () => {
      // Closing pooled runtimes is what interrupts provider turns. Waiting for
      // those turns first can strand a provider process indefinitely.
      await this.pool.close();
      const turnResults = await Promise.allSettled(turns);
      for (const result of turnResults) {
        if (result.status === "rejected") {
          this.log("warn", "local_agent_close_failed", { error: errorMessage(result.reason) });
        }
      }
      this.store.close();
    })();
    return this.closePromise;
  }

  get activeTurnCount(): number {
    return this.activeTurns.size;
  }

  get runtimeCount(): number {
    return this.pool.size;
  }

  async evictIdle(now?: number): Promise<void> {
    await this.pool.evictIdle(now);
  }

  private begin(
    record: LocalAgentRecord,
    prompt: string,
    overrides: RunOverrides,
    workspaceId?: string,
  ): BetterResult<LocalAgentRecord, AgentConflictError | AgentStoreError> {
    if (this.activeTurns.has(record.id)) {
      return Result.err(new AgentConflictError({
        code: "AGENT_CONFLICT",
        agentId: record.id,
        operation: "continue",
        retryable: true,
        message: `Agent ${record.id} already has a running turn.`,
      }));
    }

    const updated = this.store.updateResult(record.id, {
      status: "running",
      model: overrides.model ?? record.model,
      effort: overrides.effort ?? record.effort,
      latestResponse: undefined,
      error: undefined,
      errorCode: undefined,
      errorRetryable: undefined,
    });
    if (updated.isErr()) return updated;
    this.recordEvent(record.id, "turn_started", { label: record.provider });
    this.controllers.set(record.id, new AbortController());
    // Defer invocation until after the tracking entry is visible. This keeps
    // cleanup correct even if runTurn later gains a synchronous completion path.
    const turn = Promise.resolve().then(() => (
      this.runTurn(updated.value, prompt, overrides, workspaceId)
    ));
    this.activeTurns.set(record.id, turn);
    void turn.catch(() => undefined);
    return updated;
  }

  private async runTurn(
    record: LocalAgentRecord,
    prompt: string,
    overrides: RunOverrides,
    workspaceId?: string,
  ): Promise<void> {
    const startedAt = Date.now();
    let beforeGit: AgentGitObservation | undefined;
    let contextMetrics: AgentContextMetrics | undefined;
    this.log("info", "agent_run_started", {
      provider: record.provider,
      agentId: record.id,
      providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
    });
    try {
      const authorized = this.authorizeWorkspace(record.workspaceRoot, workspaceId, "run");
      if (authorized.isErr()) {
        this.persistRunError(record, authorized.error, startedAt);
        return;
      }
      const workspaceRoot = authorized.value;
      beforeGit = this.evidenceStore ? captureAgentGit(workspaceRoot) : undefined;
      const authorizedRecord = workspaceRoot === record.workspaceRoot
        ? record
        : { ...record, workspaceRoot };
      const profiles = await this.loadProfilesResult(workspaceRoot, record.profileName);
      if (profiles.isErr()) {
        this.persistRunError(record, profiles.error, startedAt);
        return;
      }
      const profile = this.profileForRecordResult(record, profiles.value);
      if (profile.isErr()) {
        this.persistRunError(record, profile.error, startedAt);
        return;
      }
      const input = this.buildRunInputResult(authorizedRecord, profile.value, prompt, overrides);
      if (input.isErr()) {
        this.persistRunError(record, input.error, startedAt);
        return;
      }
      if (overrides.context) {
        try {
          if (!this.contextPacks) throw new Error("Subagent context pack support is not configured.");
          const compiled = await this.contextPacks.build({
            workspaceRoot, query: prompt, request: overrides.context,
          });
          contextMetrics = compiled.metrics;
          input.value.prompt = input.value.prompt + "\n\n" + compiled.pack.rendered;
          this.log("info", "agent_context_pack_prepared", {
            agentId: record.id, ...contextMetrics,
          });
        } catch (error) {
          const reason = errorMessage(error).slice(0, 400);
          this.saveEvidence(record, {
            outcome: "failed", startedAt, beforeGit, workspaceRoot,
            error: "Context preparation rejected: " + reason,
          });
          const persisted = this.store.updateResult(record.id, {
            status: "error",
            error: "Context preparation rejected: " + reason,
            errorCode: "CONTEXT_PREPARATION_FAILED",
            errorRetryable: false,
          });
          this.log("warn", "agent_context_pack_failed", {
            agentId: record.id, error: reason, persistenceFailed: persisted.isErr(),
          });
          return;
        }
      }
      const driver = this.driverResult(record.provider, "run", record.id);
      if (driver.isErr()) {
        this.persistRunError(record, driver.error, startedAt);
        return;
      }
      const context: LocalAgentRuntimeContext = {
        agentId: record.id,
        provider: driver.value.provider,
        workspaceRoot,
        providerSessionId: record.providerSessionId,
        writeMode: input.value.writeMode,
        model: input.value.model,
        effort: input.value.effort,
        agentDir: this.agentDir,
      };
      const callbacks: LocalAgentRunCallbacks = {
        onSessionId: (providerSessionId) => {
          const current = this.store.getByIdResult(record.id);
          if (current.isErr()) throw current.error;
          if (!current.value || current.value.providerSessionId === providerSessionId) return;
          const updated = this.store.updateResult(record.id, { providerSessionId });
          if (updated.isErr()) throw updated.error;
          this.recordEvent(record.id, "session_saved");
        },
        onEvent: (event) => {
          this.recordEvent(record.id, "progress", { label: event.label, ...event.usage });
        },
      };
      input.value.signal = this.controllers.get(record.id)?.signal;
      input.value.signal?.throwIfAborted();
      const result = await this.pool.run(driver.value, context, input.value, callbacks);
      if (input.value.signal?.aborted) return;
      if (result.isErr()) {
        this.persistRunError(record, result.error, startedAt, beforeGit);
        return;
      }
      const runResult = result.value;
      const current = this.store.getByIdResult(record.id);
      if (current.isErr()) throw current.error;
      if (!current.value) return;
      this.saveEvidence(record, {
        outcome: "completed",
        startedAt,
        beforeGit,
        workspaceRoot,
        response: runResult.finalResponse,
        items: runResult.items,
        context: contextMetrics,
      });
      const updated = this.store.updateResult(record.id, {
        providerSessionId: runResult.providerSessionId ?? current.value.providerSessionId,
        status: "idle",
        latestResponse: runResult.finalResponse,
        error: undefined,
        errorCode: undefined,
        errorRetryable: undefined,
      });
      if (updated.isErr()) throw updated.error;
      this.recordEvent(record.id, "turn_completed", {
        durationMs: Math.max(0, Date.now() - startedAt),
        outputBytes: runResult.outputBytes,
        ...runResult.usage,
      });
      this.log("info", "agent_run_completed", {
        provider: updated.value.provider,
        agentId: updated.value.id,
        providerSessionIdPrefix: updated.value.providerSessionId?.slice(0, 8),
        durationMs: Math.max(0, Date.now() - startedAt),
      });
    } catch (error) {
      if (this.controllers.get(record.id)?.signal.aborted) return;
      if (isLocalAgentError(error)) {
        this.persistRunError(record, error, startedAt, beforeGit);
        return;
      }
      this.saveEvidence(record, {
        outcome: "failed", startedAt, beforeGit,
        workspaceRoot: record.workspaceRoot,
        error: "Unexpected internal subagent failure.",
        context: contextMetrics,
      });
      const persisted = this.store.updateResult(record.id, {
        status: "error",
        error: "Unexpected internal subagent failure.",
        errorCode: "AGENT_INTERNAL_ERROR",
        errorRetryable: false,
      });
      this.recordEvent(record.id, "turn_failed", {
        durationMs: Math.max(0, Date.now() - startedAt),
        label: "AGENT_INTERNAL_ERROR",
      });
      this.log("error", "agent_run_failed", {
        provider: record.provider,
        agentId: record.id,
        providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
        durationMs: Math.max(0, Date.now() - startedAt),
        error: "Unexpected internal subagent failure.",
        errorType: error instanceof Error ? error.name : typeof error,
        persistenceFailed: persisted.isErr(),
      });
      throw error;
    } finally {
      const controller = this.controllers.get(record.id);
      if (controller?.signal.aborted) {
        this.store.updateResult(record.id, { status: "stopped", errorCode: "cancelled", errorRetryable: false,
          error: String(controller.signal.reason ?? "Cancelled") });
        this.recordEvent(record.id, "turn_failed", { label: "cancelled", durationMs: Math.max(0, Date.now() - startedAt) });
      }
      this.controllers.delete(record.id);
      this.activeTurns.delete(record.id);
    }
  }

  private persistRunError(
    record: LocalAgentRecord,
    error: LocalAgentError,
    startedAt: number,
    beforeGit?: AgentGitObservation,
  ): void {
    this.saveEvidence(record, {
      outcome: "failed", startedAt, beforeGit,
      workspaceRoot: record.workspaceRoot,
      error: error.message,
      ...("cause" in error && error.cause ? {
        items: [{ type: "provider_error_details", cause: error.cause }],
      } : {}),
    });
    const persisted = this.store.updateResult(record.id, {
      status: "error",
      error: error.message,
      errorCode: error.code,
      errorRetryable: error.retryable,
    });
    this.recordEvent(record.id, "turn_failed", {
      durationMs: Math.max(0, Date.now() - startedAt),
      label: error.code,
    });
    this.log("error", "agent_run_failed", {
      provider: record.provider,
      agentId: record.id,
      providerSessionIdPrefix: record.providerSessionId?.slice(0, 8),
      durationMs: Math.max(0, Date.now() - startedAt),
      errorCode: error.code,
      error: error.message,
      causeType: safeCauseType("cause" in error ? error.cause : undefined),
      persistenceFailed: persisted.isErr(),
    });
  }

  private recordEvent(agentId: string, kind: LocalAgentEventKind, data: LocalAgentEventData = {}): void {
    const result = this.store.appendEventResult(agentId, kind, data);
    if (result.isErr()) {
      this.log("warn", "agent_event_write_failed", { agentId, kind, error: result.error.message });
    }
  }

  private saveEvidence(
    record: LocalAgentRecord,
    input: {
      outcome: "completed" | "failed";
      startedAt: number;
      workspaceRoot: string;
      beforeGit?: AgentGitObservation;
      response?: string;
      error?: string;
      items?: unknown[];
      context?: AgentContextMetrics;
    },
  ): void {
    if (!this.evidenceStore) return;
    try {
      this.evidenceStore.save({
        agentId: record.id,
        provider: record.provider,
        workspaceRoot: input.workspaceRoot,
        model: record.model,
        startedAt: new Date(input.startedAt).toISOString(),
        outcome: input.outcome,
        response: input.response,
        error: input.error,
        items: input.items,
        context: input.context,
        gitBefore: input.beforeGit,
        gitAfter: input.beforeGit ? captureAgentGit(input.workspaceRoot) : undefined,
      });
    } catch (error) {
      // Evidence write failure does not falsify the provider's execution
      // result or prevent essential agent status persistence.
      this.log("warn", "local_agent_evidence_write_failed", {
        agentId: record.id, error: errorMessage(error),
      });
    }
  }

  private buildRunInputResult(
    record: LocalAgentRecord,
    profile: LocalAgentProfile | undefined,
    prompt: string,
    overrides: RunOverrides,
  ): BetterResult<LocalAgentRunInput, AgentTargetError> {
    const isRawProvider = record.profileName === record.provider;
    if (!profile && !isRawProvider) {
      return Result.err(new AgentTargetError({
        code: "UNKNOWN_TARGET",
        target: record.profileName,
        provider: isLocalAgentProvider(record.provider) ? record.provider : undefined,
        retryable: false,
        message: `Subagent profile not found: ${record.profileName}.`,
      }));
    }
    const body = profile?.body.trim();
    const fullPrompt = body ? `${body}\n\nTask:\n${prompt}` : prompt;
    return Result.ok({
      prompt: fullPrompt,
      workspaceRoot: record.workspaceRoot,
      providerSessionId: record.providerSessionId,
      writeMode: overrides.writeMode ?? "allowed",
      ephemeral: overrides.ephemeral,
      model: record.model ?? profile?.model,
      effort: record.effort ?? profile?.effort,
      modelOverrideRequested: overrides.model !== undefined,
      effortOverrideRequested: overrides.effort !== undefined,
    });
  }

  private profileForRecordResult(
    record: LocalAgentRecord,
    profiles: readonly LocalAgentProfile[],
  ): BetterResult<LocalAgentProfile | undefined, AgentTargetError> {
    if (record.profileName === record.provider) return Result.ok(undefined);
    const profile = profiles.find((candidate) => candidate.name === record.profileName);
    if (!profile) {
      return Result.err(new AgentTargetError({
        code: "UNKNOWN_TARGET",
        target: record.profileName,
        provider: isLocalAgentProvider(record.provider) ? record.provider : undefined,
        retryable: false,
        message: `Subagent profile not found: ${record.profileName}.`,
      }));
    }
    if (profile.disabled) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_DISABLED",
        target: profile.name,
        provider: profile.provider,
        retryable: false,
        message: `Subagent profile is disabled: ${profile.name}.`,
      }));
    }
    return Result.ok(profile);
  }

  private driverResult(
    provider: string,
    operation: string,
    agentId?: string,
  ): BetterResult<LocalAgentDriver, AgentTargetError> {
    const driver = this.drivers.get(provider);
    if (!driver) {
      return Result.err(new AgentTargetError({
        code: "PROVIDER_NOT_CONFIGURED",
        target: agentId ?? provider,
        provider,
        operation,
        retryable: false,
        message: `No local agent driver is configured for provider: ${provider}.`,
      }));
    }
    return Result.ok(driver);
  }

  private providerEnabledResult(
    provider: string,
    target: string,
    operation: string,
  ): BetterResult<void, AgentTargetError> {
    if (isSubagentProviderEnabled(this.subagents, provider)) return Result.ok(undefined);
    return Result.err(new AgentTargetError({
      code: "PROVIDER_DISABLED",
      target,
      provider,
      operation,
      retryable: false,
      message: `Subagent provider is disabled: ${provider}.`,
    }));
  }

  private acceptingResult(
    operation: string,
    agentId?: string,
  ): BetterResult<void, AgentConflictError> {
    if (this.accepting) return Result.ok(undefined);
    return Result.err(new AgentConflictError({
      code: "AGENT_CONFLICT",
      agentId,
      operation,
      retryable: false,
      message: "Local agent manager is closed.",
    }));
  }

  private authorizeWorkspace(
    workspaceRoot: string,
    workspaceId: string | undefined,
    operation: string,
  ): BetterResult<string, AgentScopeError> {
    const normalized = resolve(workspaceRoot);
    if (!workspaceId || !this.allowedRoots) return Result.ok(normalized);
    try {
      return Result.ok(authorizeAgentWorkspaceRoot({
        workspaceRoot: normalized,
        workspaceId,
        allowedRoots: this.allowedRoots,
        managedWorktrees: this.managedWorktrees,
      }));
    } catch (cause) {
      return Result.err(new AgentScopeError({
        code: "WORKSPACE_NOT_ALLOWED",
        operation,
        retryable: false,
        cause,
        message: "Workspace root is outside configured allowed roots.",
      }));
    }
  }

  private agentWorkspaceResult(
    record: LocalAgentRecord,
    scope: LocalAgentWorkspaceScope,
    operation: string,
  ): BetterResult<void, AgentScopeError> {
    const workspaceRoot = this.authorizeWorkspace(scope.workspaceRoot, scope.workspaceId, operation);
    if (workspaceRoot.isErr()) return workspaceRoot;
    const idMismatch = scope.workspaceId !== undefined && record.workspaceId !== scope.workspaceId;
    if (workspaceRoot.value !== record.workspaceRoot || idMismatch) {
      return Result.err(new AgentScopeError({
        code: "WORKSPACE_MISMATCH",
        agentId: record.id,
        workspaceId: scope.workspaceId,
        operation,
        retryable: false,
        message: `Subagent ${record.id} belongs to a different workspace.`,
      }));
    }
    return Result.ok(undefined);
  }

  private async loadProfilesResult(
    workspaceRoot: string,
    target: string,
  ): Promise<BetterResult<LocalAgentProfile[], AgentTargetError>> {
    try {
      return Result.ok(await this.loadProfiles(workspaceRoot));
    } catch (cause) {
      if (isProgrammerDefect(cause)) throw cause;
      return Result.err(new AgentTargetError({
        code: "TARGET_RESOLUTION_FAILED",
        target,
        retryable: false,
        cause,
        message: "Unable to load subagent profiles.",
      }));
    }
  }

  private log(
    level: "info" | "warn" | "error",
    event: string,
    fields: Record<string, unknown>,
  ): void {
    // Agent state transitions must not depend on an optional telemetry sink.
    // In particular, the first run-start log precedes the turn's try/finally.
    try { this.logger?.(level, event, fields); } catch { /* observational */ }
  }
}

export function createLocalAgentManager(options: LocalAgentManagerOptions): LocalAgentManager {
  return new LocalAgentManager(options);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function safeCauseType(cause: unknown): string | undefined {
  if (cause instanceof Error) return cause.name;
  if (cause && typeof cause === "object" && "error" in cause) {
    const nested = (cause as { error?: unknown }).error;
    if (nested instanceof Error) return nested.name;
  }
  return cause === undefined ? undefined : typeof cause;
}

function agentNotFound(agentId: string): AgentTargetError {
  return new AgentTargetError({
    code: "AGENT_NOT_FOUND",
    target: agentId,
    retryable: false,
    message: `Unknown subagent id: ${agentId}.`,
  });
}
