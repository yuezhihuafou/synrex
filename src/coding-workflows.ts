import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, relative, resolve, join } from "node:path";
import Database from "better-sqlite3";
import { assessGoal } from "./goal-continuity.js";

export type CodingWorkflowStatus = "active" | "blocked" | "completed" | "cancelled";

export type WorkflowRunStatus =
  | "working"
  | "waiting"
  | "input_required"
  | "completed"
  | "failed"
  | "cancelled";

export type WorkflowRunPolicy =
  | "direct"
  | "guarded-coding"
  | "research-iteration"
  | "custom";

export type WorkflowStepKind =
  | "command"
  | "agent"
  | "verify"
  | "review"
  | "approval";

export interface WorkflowStepSpec {
  id: string;
  kind: WorkflowStepKind;
  title?: string;
  /** Command string for `command` or `verify` steps. */
  command?: string;
  workingDirectory?: string;
  /** Agent target/provider (`codex`, `claude`, `gemini`, profile name, or `api:<provider>`). */
  target?: string;
  /** Prompt/instruction for `agent` or `review` steps. */
  prompt?: string;
  model?: string;
  effort?: string;
  writeMode?: "workspace_write" | "read_only";
  /** For `review` steps: explicit critic target; must differ from workerTarget when heterogeneous. */
  criticTarget?: string;
  workerTarget?: string;
  /** For `approval` steps: human-readable authorization question and governance tier. */
  approvalReason?: string;
  governanceTier?: "L0" | "L1" | "L2" | "L3";
  /** Optional resource lease key to hold during this step (e.g. `node:4090:gpu`). */
  resourceKey?: string;
  resourceCapacity?: number;
  /** Optional stage timeout override in milliseconds. */
  timeoutMs?: number;
  /** Optional step-level retry limit for transient failures. */
  maxAttempts?: number;
}

export interface WorkflowRunBudget {
  maxWallMs: number;
  maxReworkRounds: number;
  maxConsecutiveFailures: number;
  maxAgentTurns: number;
}

export interface WorkflowRunGuardrails {
  allowedPaths?: string[];
  maxDiffFiles?: number;
  maxDiffLines?: number;
  allowTestEdits?: boolean;
  enforceArchitecture?: boolean;
  riskAdaptiveReview?: boolean;
  criticTarget?: string;
}

export interface WorkflowStepOutcome {
  stepId: string;
  kind: WorkflowStepKind;
  status: "completed" | "failed" | "waiting" | "input_required" | "skipped" | "cancelled";
  attempts: number;
  taskId?: string;
  agentId?: string;
  evidenceEventId?: string;
  exitCode?: number;
  summary?: string;
  error?: string;
  criticDecision?: "PASS" | "BLOCK";
  criticTarget?: string;
  criticBlocks?: number;
  criticNits?: number;
  startedAt: string;
  finishedAt?: string;
}

export interface WorkflowRunRecord {
  runId: string;
  workflowId: string;
  workspaceRoot: string;
  workspaceId?: string;
  nodeAlias?: string;
  policy: WorkflowRunPolicy;
  status: WorkflowRunStatus;
  currentStepIndex: number;
  steps: WorkflowStepSpec[];
  stepOutcomes: WorkflowStepOutcome[];
  budget: WorkflowRunBudget;
  guardrails: WorkflowRunGuardrails;
  reworkRounds: number;
  consecutiveFailures: number;
  lastErrorSignature?: string;
  activeTaskId?: string;
  activeAgentId?: string;
  pendingApproval?: {
    stepId: string;
    reason: string;
    tier: "L0" | "L1" | "L2" | "L3";
    requestedAt: string;
  };
  resumeAfter?: string;
  summary?: string;
  error?: string;
  deliveryCard?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface ResourceLease {
  leaseId: string;
  resourceKey: string;
  holderId: string;
  nodeId?: string;
  capacity: number;
  expiresAt: string;
  createdAt: string;
}

export type CouncilStatus = "running" | "ready" | "dispatched" | "failed" | "cancelled";
export type CouncilMode = "full" | "fast" | "debate";
export type CouncilScopeMode = "workspace" | "brainstorm";
export type CouncilPhase = "round1" | "critique" | "round2" | "ready" | "dispatched" | "failed" | "cancelled";
export interface CouncilPeerCritique {
  reviewerLabel: string; reviewerTarget: string; targetLabel: string; strongest: string;
  fatalFlaw: string; ranking: string[]; durationMs: number; error?: string;
}
export interface CouncilRoundSnapshot {
  roundNo: number; steeringPrompt?: string; proposals: CouncilProposal[];
  labelMap: Record<string, string>; peerCritiques: CouncilPeerCritique[];
  contract?: ExecutionContract; finishedAt: string;
}

export interface CouncilProposal {
  planSteps?: string[];
  anonLabel?: string;
  target: string;
  status: "completed" | "failed";
  rootCause: string;
  minimalPlan: string;
  allowedPaths: string[];
  risks: string[];
  verifyCommand?: string;
  rawText: string;
  durationMs: number;
  error?: string;
}

export interface ExecutionContract {
  unanimous?: string[];
  title: string;
  goal: string;
  summary: string;
  allowedPaths: string[];
  maxDiffFiles: number;
  maxDiffLines: number;
  verifyCommand?: string;
  acceptanceCriteria: string[];
  disagreements: string[];
  recommendedWorker?: string;
  recommendedCritic?: string;
}

export interface CouncilRecord {
  scopeMode: CouncilScopeMode;
  phase: CouncilPhase;
  currentRound: number;
  locale: "zh" | "en";
  steeringPrompt?: string;
  labelMap: Record<string, string>;
  peerCritiques: CouncilPeerCritique[];
  rounds: CouncilRoundSnapshot[];
  councilId: string;
  workspaceRoot: string;
  nodeAlias?: string;
  prompt: string;
  mode: CouncilMode;
  participants: string[];
  chairTarget?: string;
  status: CouncilStatus;
  proposals: CouncilProposal[];
  contract?: ExecutionContract;
  dispatchedRunId?: string;
  summary?: string;
  error?: string;
  createdAt: string;
  updatedAt: string;
  finishedAt?: string;
}

export interface CodingWorkflowCheckpoint {
  summary: string;
  phase: string;
  completedSteps: string[];
  nextSteps: string[];
  blockers: string[];
  checks: string[];
  taskIds: string[];
  /** Criterion references to observed verification events, not model-reported checks. */
  criterionEvidence?: Array<{ criterion: number; eventId: string }>;
  /** Explicitly associated Subagent handles; never infer unrelated agents. */
  agentIds?: string[];
  gitHead?: string;
  gitStatus?: string;
}

export interface WorkflowExecutionEvidence {
  eventId: string;
  workflowId: string;
  kind: "command" | "verification" | "edit";
  status: "working" | "running" | "input_required" | "completed" | "failed" | "cancelled" | "unknown";
  runId?: string;
  taskId?: string;
  sessionId?: number;
  exitCode?: number;
  command?: string;
  workingDirectory?: string;
  workspaceId?: string;
  nodeAlias?: string;
  source?: "exec_command" | "task_receipt" | "process_receipt" | "apply_patch" | "semantic_edit";
  verificationScope?: string[];
  fingerprint?: string;
  stale?: boolean;
  observedAt: string;
}

/** Hash the actual Git contents in scope (committed tree, dirty diff and untracked files).
 * Unlike HEAD/status alone this detects a second edit to an already-dirty file.
 * A scoped test does not expire when an unrelated file outside its scope changes.
 */
export function verificationFingerprint(root: string, scope: readonly string[]): string | undefined {
  const selected = scope.length ? scope : ["src", "test", "tests", "package.json", "pnpm-lock.yaml", "tsconfig.json"];
  const paths = [...selected];
  if (paths.length > 32 || paths.some(p => p.startsWith("/") || p.split("/").includes(".."))) return undefined;
  // Expand the targeted test/implementation files through relative imports.
  // This catches changes to shared helpers without invalidating every test
  // when an unrelated source file is modified. Unknown/oversized graphs fail
  // closed instead of incorrectly reusing the verification receipt.
  if (scope.length) {
    const seen = new Set(paths);
    const queue = paths.filter(p => /\.[cm]?[jt]sx?$/.test(p));
    while (queue.length) {
      if (seen.size > 128) return undefined;
      const file = queue.shift()!;
      const full = join(root, file);
      if (!existsSync(full)) continue;
      if (!lstatSync(full).isFile()) return undefined;
      const source = readFileSync(full);
      if (source.length > 1024 * 1024) return undefined;
      const imports = source.toString("utf8").matchAll(/(?:\bfrom\s*|\bimport\s*\(|\brequire\s*\(|\bimport\s*)["'](\.[^"']+)["']/g);
      for (const match of imports) {
        const local = match[1]!;
        const base = relative(root, resolve(dirname(full), local));
        if (base.startsWith("..") || base.startsWith("/")) return undefined;
        const candidates = [base.replace(/\.[cm]?js$/, ".ts"), base.replace(/\.[cm]?js$/, ".tsx"),
          base, `${base}.ts`, `${base}.tsx`, `${base}.js`, join(base, "index.ts")];
        const target = candidates.find(p => existsSync(join(root, p)) && lstatSync(join(root, p)).isFile());
        if (!target) return undefined;
        if (!seen.has(target)) { seen.add(target); paths.push(target); queue.push(target); }
      }
    }
  }
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], {
    timeout: 3500, maxBuffer: 4 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    const hash = createHash("sha256");
    for (const bytes of [git("ls-tree", "-r", "-z", "HEAD", "--", ...paths),
      git("diff", "--binary", "HEAD", "--", ...paths)]) hash.update(bytes);
    const untracked = git("ls-files", "-z", "--others", "--exclude-standard", "--", ...paths)
      .toString("utf8").split("\0").filter(Boolean);
    if (untracked.length > 128) return undefined;
    for (const file of untracked) {
      if (!lstatSync(join(root, file)).isFile()) return undefined;
      hash.update(file);
      const data = readFileSync(join(root, file));
      if (data.length > 2 * 1024 * 1024) return undefined;
      hash.update(data);
    }
    return hash.digest("hex");
  } catch { return undefined; }
}

export interface CodingWorkflow {
  workflowId: string;
  workspaceRoot: string;
  /** Stable session identity for cross-conversation recovery; optional for legacy records. */
  workspaceId?: string;
  title: string;
  goal: string;
  acceptanceCriteria: string[];
  constraints: string[];
  status: CodingWorkflowStatus;
  revision: number;
  checkpoint: CodingWorkflowCheckpoint;
  createdAt: string;
  updatedAt: string;
}

export interface WorkflowEvent {
  revision: number;
  status: CodingWorkflowStatus;
  checkpoint: CodingWorkflowCheckpoint;
  createdAt: string;
}

type DbRow = {
  workflow_id: string;
  workspace_root: string;
  workspace_session_id: string | null;
  title: string;
  goal: string;
  acceptance_json: string;
  constraints_json: string;
  status: CodingWorkflowStatus;
  revision: number;
  checkpoint_json: string;
  created_at: string;
  updated_at: string;
};

const EMPTY_CHECKPOINT: CodingWorkflowCheckpoint = {
  summary: "Not started",
  phase: "planning",
  completedSteps: [],
  nextSteps: [],
  blockers: [],
  checks: [],
  taskIds: [],
};

function fromRow(row: DbRow): CodingWorkflow {
  return {
    workflowId: row.workflow_id,
    workspaceRoot: row.workspace_root,
    ...(row.workspace_session_id ? { workspaceId: row.workspace_session_id } : {}),
    title: row.title,
    goal: row.goal,
    acceptanceCriteria: JSON.parse(row.acceptance_json) as string[],
    constraints: JSON.parse(row.constraints_json) as string[],
    status: row.status,
    revision: row.revision,
    checkpoint: JSON.parse(row.checkpoint_json) as CodingWorkflowCheckpoint,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type ResourceLeaseRow = {
  lease_id: string;
  resource_key: string;
  holder_id: string;
  node_id: string | null;
  capacity: number;
  expires_at: string;
  created_at: string;
};

function fromResourceLeaseRow(row: ResourceLeaseRow): ResourceLease {
  return {
    leaseId: row.lease_id,
    resourceKey: row.resource_key,
    holderId: row.holder_id,
    ...(row.node_id ? { nodeId: row.node_id } : {}),
    capacity: row.capacity,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

type WorkflowRunRow = {
  run_id: string;
  workflow_id: string;
  workspace_root: string;
  workspace_session_id: string | null;
  node_alias: string | null;
  policy: WorkflowRunPolicy;
  status: WorkflowRunStatus;
  current_step_index: number;
  steps_json: string;
  outcomes_json: string;
  budget_json: string;
  guardrails_json: string;
  rework_rounds: number;
  consecutive_failures: number;
  last_error_signature: string | null;
  active_task_id: string | null;
  active_agent_id: string | null;
  pending_approval_json: string | null;
  resume_after: string | null;
  summary: string | null;
  error: string | null;
  delivery_card_json: string | null;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
};

function fromWorkflowRunRow(row: WorkflowRunRow): WorkflowRunRecord {
  return {
    runId: row.run_id,
    workflowId: row.workflow_id,
    workspaceRoot: row.workspace_root,
    ...(row.workspace_session_id ? { workspaceId: row.workspace_session_id } : {}),
    ...(row.node_alias ? { nodeAlias: row.node_alias } : {}),
    policy: row.policy,
    status: row.status,
    currentStepIndex: row.current_step_index,
    steps: JSON.parse(row.steps_json) as WorkflowStepSpec[],
    stepOutcomes: JSON.parse(row.outcomes_json) as WorkflowStepOutcome[],
    budget: JSON.parse(row.budget_json) as WorkflowRunBudget,
    guardrails: JSON.parse(row.guardrails_json) as WorkflowRunGuardrails,
    reworkRounds: row.rework_rounds,
    consecutiveFailures: row.consecutive_failures,
    ...(row.last_error_signature ? { lastErrorSignature: row.last_error_signature } : {}),
    ...(row.active_task_id ? { activeTaskId: row.active_task_id } : {}),
    ...(row.active_agent_id ? { activeAgentId: row.active_agent_id } : {}),
    ...(row.pending_approval_json
      ? { pendingApproval: JSON.parse(row.pending_approval_json) as WorkflowRunRecord["pendingApproval"] }
      : {}),
    ...(row.resume_after ? { resumeAfter: row.resume_after } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.error ? { error: row.error } : {}),
    ...(row.delivery_card_json
      ? { deliveryCard: JSON.parse(row.delivery_card_json) as Record<string, unknown> }
      : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
  };
}

/** Independent database deliberately avoids changing the production OAuth database's migration history. */
export class CodingWorkflowStore {
  private readonly db: Database.Database;

  constructor(stateDir: string) {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    chmodSync(stateDir, 0o700);
    const file = join(stateDir, "coding-workflows.sqlite");
    this.db = new Database(file);
    chmodSync(file, 0o600);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("busy_timeout = 5000");
    this.db.exec(`
      create table if not exists coding_workflows (
        workflow_id text primary key,
        workspace_root text not null,
        create_key text,
        title text not null,
        goal text not null,
        acceptance_json text not null,
        constraints_json text not null,
        status text not null check (status in ('active', 'blocked', 'completed', 'cancelled')),
        revision integer not null,
        checkpoint_json text not null,
        created_at text not null,
        updated_at text not null
      );
      create index if not exists coding_workflows_workspace_idx
        on coding_workflows(workspace_root, updated_at desc);
      create table if not exists coding_workflow_events (
        workflow_id text not null references coding_workflows(workflow_id) on delete cascade,
        revision integer not null,
        status text not null,
        checkpoint_json text not null,
        created_at text not null,
        primary key (workflow_id, revision)
      );
    `);
    const columns = this.db.pragma("table_info(coding_workflows)") as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "create_key")) {
      this.db.exec("alter table coding_workflows add column create_key text");
    }
    if (!columns.some((column) => column.name === "workspace_session_id")) {
      this.db.exec("alter table coding_workflows add column workspace_session_id text");
    }
    this.db.exec(`create unique index if not exists coding_workflows_create_key_idx
      on coding_workflows(workspace_root, create_key) where create_key is not null`);
    this.db.exec(`create table if not exists coding_workspace_leases (
      lease_id text primary key, workspace_id text not null,
      expires_at text not null, created_at text not null
    );
    create index if not exists coding_workspace_leases_scope_idx
      on coding_workspace_leases(workspace_id, expires_at)`);
    this.db.exec(`
      create table if not exists coding_workflow_evidence (
        event_id text primary key,
        workflow_id text not null references coding_workflows(workflow_id),
        event_key text not null,
        kind text not null,
        status text not null,
        run_id text,
        task_id text,
        session_id integer,
        exit_code integer,
        command text,
        working_directory text,
        workspace_id text,
        node_alias text,
        source text,
        scope_json text,
        fingerprint text,
        observed_at text not null,
        unique(workflow_id, event_key)
      );
      create index if not exists coding_workflow_evidence_recent_idx
        on coding_workflow_evidence(workflow_id, observed_at);
      create table if not exists coding_workflow_bindings (
        workspace_id text not null,
        conversation_scope text not null,
        workflow_id text not null references coding_workflows(workflow_id),
        expires_at text not null,
        primary key (workspace_id, conversation_scope)
      );
    `);
    const evidenceColumns = this.db.pragma("table_info(coding_workflow_evidence)") as Array<{ name: string }>;
    for (const [column, type] of [["command", "text"], ["source", "text"], ["scope_json", "text"], ["fingerprint", "text"], ["session_id", "integer"], ["working_directory", "text"], ["workspace_id", "text"], ["node_alias", "text"]]) {
      if (!evidenceColumns.some(c => c.name === column)) {
        this.db.exec(`alter table coding_workflow_evidence add column ${column} ${type}`);
      }
    }
    this.db.exec(`create index if not exists coding_workflow_evidence_state_idx
      on coding_workflow_evidence(workflow_id, status)`);
    this.db.exec(`create index if not exists coding_workflow_evidence_task_idx
      on coding_workflow_evidence(workflow_id, task_id)`);
    this.db.exec(`
      create table if not exists coding_resource_leases (
        lease_id text primary key,
        resource_key text not null,
        holder_id text not null,
        node_id text,
        capacity integer not null check (capacity >= 1),
        expires_at text not null,
        created_at text not null
      );
      create index if not exists coding_resource_leases_key_idx
        on coding_resource_leases(resource_key, expires_at);
      create index if not exists coding_resource_leases_holder_idx
        on coding_resource_leases(holder_id);
      create table if not exists coding_workflow_runs (
        run_id text primary key,
        workflow_id text not null references coding_workflows(workflow_id) on delete cascade,
        workspace_root text not null,
        workspace_session_id text,
        node_alias text,
        policy text not null,
        status text not null check (status in ('working', 'waiting', 'input_required', 'completed', 'failed', 'cancelled')),
        current_step_index integer not null default 0,
        steps_json text not null,
        outcomes_json text not null,
        budget_json text not null,
        guardrails_json text not null,
        rework_rounds integer not null default 0,
        consecutive_failures integer not null default 0,
        last_error_signature text,
        active_task_id text,
        active_agent_id text,
        pending_approval_json text,
        resume_after text,
        summary text,
        error text,
        delivery_card_json text,
        created_at text not null,
        updated_at text not null,
        finished_at text
      );
      create index if not exists coding_workflow_runs_workspace_idx
        on coding_workflow_runs(workspace_root, updated_at desc);
      create index if not exists coding_workflow_runs_workflow_idx
        on coding_workflow_runs(workflow_id, updated_at desc);
      create index if not exists coding_workflow_runs_status_idx
        on coding_workflow_runs(status, updated_at desc);
      create table if not exists coding_councils (
        council_id text primary key,
        workspace_root text not null,
        node_alias text,
        prompt text not null,
        mode text not null default 'full',
        participants_json text not null,
        chair_target text,
        status text not null check (status in ('running', 'ready', 'dispatched', 'failed', 'cancelled')),
        proposals_json text not null default '[]',
        contract_json text,
        dispatched_run_id text,
        summary text,
        error text,
        created_at text not null,
        updated_at text not null,
        finished_at text
      );
      create index if not exists coding_councils_updated_idx
        on coding_councils(updated_at desc);
    `);
    const councilColumns = new Set((this.db.prepare("PRAGMA table_info(coding_councils)").all() as Array<{ name: string }>).map((c) => c.name));
    for (const [name, definition] of Object.entries({
      scope_mode: "text not null default 'workspace'", phase: "text not null default 'round1'",
      current_round: "integer not null default 1", locale: "text not null default 'en'",
      steering_prompt: "text", label_map_json: "text not null default '{}'",
      peer_critiques_json: "text not null default '[]'", rounds_json: "text not null default '[]'",
    })) {
      if (!councilColumns.has(name)) this.db.exec(`ALTER TABLE coding_councils ADD COLUMN ${name} ${definition}`);
    }
  }

  close(): void {
    this.db.close();
  }

  create(root: string, input: {
    title: string;
    goal: string;
    acceptanceCriteria: string[];
    constraints: string[];
    /** Stable caller-provided request ID to deduplicate a retried creation. */
    requestKey?: string;
    workspaceId?: string;
  }): CodingWorkflow {
    const workspaceRoot = resolve(root);
    if (input.requestKey && !/^[A-Za-z0-9._:-]{1,128}$/.test(input.requestKey)) {
      throw new Error("Invalid workflow requestKey");
    }
    return this.db.transaction(() => {
      if (input.requestKey) {
        const existing = this.db.prepare(`select * from coding_workflows
          where workspace_root = ? and create_key = ?`).get(workspaceRoot, input.requestKey) as DbRow | undefined;
        if (existing) {
          const record = fromRow(existing);
          if (record.goal !== input.goal || record.title !== input.title
            || JSON.stringify(record.acceptanceCriteria) !== JSON.stringify(input.acceptanceCriteria)
            || JSON.stringify(record.constraints) !== JSON.stringify(input.constraints)) {
            throw new Error("Workflow requestKey reused for a different goal or constraints");
          }
          if (input.workspaceId && record.workspaceId && input.workspaceId !== record.workspaceId) {
            throw new Error("Workflow requestKey already belongs to another workspace session");
          }
          return record;
        }
      }
      const workflowId = `wf_${randomBytes(12).toString("hex")}`;
      const now = new Date().toISOString();
      this.db.prepare(`insert into coding_workflows
        (workflow_id, workspace_root, workspace_session_id, create_key, title, goal, acceptance_json, constraints_json,
         status, revision, checkpoint_json, created_at, updated_at)
        values (?, ?, ?, ?, ?, ?, ?, ?, 'active', 0, ?, ?, ?)`)
        .run(workflowId, workspaceRoot, input.workspaceId ?? null, input.requestKey ?? null, input.title, input.goal,
          JSON.stringify(input.acceptanceCriteria), JSON.stringify(input.constraints),
          JSON.stringify(EMPTY_CHECKPOINT), now, now);
      return this.getRequired(workflowId, workspaceRoot);
    }).immediate();
  }

  get(workflowId: string, root: string): CodingWorkflow | undefined {
    const row = this.db.prepare(`select * from coding_workflows
      where workflow_id = ? and workspace_root = ?`)
      .get(workflowId, resolve(root)) as DbRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** Lookup is by unguessable workflow ID; callers must validate the returned workspace session. */
  getById(workflowId: string): CodingWorkflow | undefined {
    if (!/^wf_[a-f0-9]{24}$/.test(workflowId)) throw new Error("Invalid workflow ID");
    const row = this.db.prepare("select * from coding_workflows where workflow_id = ?")
      .get(workflowId) as DbRow | undefined;
    return row ? fromRow(row) : undefined;
  }

  /** Used by the worktree GC to exclude unfinished workflows from reclamation. */
  statusesForRoot(root: string): CodingWorkflowStatus[] {
    return (this.db.prepare("select status from coding_workflows where workspace_root = ?")
      .all(resolve(root)) as Array<{ status: CodingWorkflowStatus }>).map(row => row.status);
  }

  /** Fenced, expiring ownership for multi-conversation work; no implicit indefinite locks. */
  lease(workspaceId: string, leaseId?: string, ttlMs = 30 * 60_000): { leaseId: string; expiresAt: string } {
    if (!/^ws_[a-zA-Z0-9_-]{5,100}$/.test(workspaceId)) throw new Error("Invalid workspaceId");
    if (!Number.isFinite(ttlMs) || ttlMs < 60_000 || ttlMs > 60 * 60_000) {
      throw new Error("Workspace lease must last between 1 and 60 minutes");
    }
    const id = leaseId ?? `wl_${randomBytes(16).toString("hex")}`;
    if (!/^wl_[a-f0-9]{32}$/.test(id)) throw new Error("Invalid lease ID");
    const expiresAt = new Date(Date.now() + ttlMs).toISOString();
    const now = new Date().toISOString();
    if (leaseId) {
      const updated = this.db.prepare(`update coding_workspace_leases set expires_at = ?
        where lease_id = ? and workspace_id = ? and expires_at > ?`)
        .run(expiresAt, id, workspaceId, now);
      if (!updated.changes) throw new Error("Workspace lease expired or does not belong to this session");
    } else {
      this.db.prepare(`insert into coding_workspace_leases
        (lease_id, workspace_id, expires_at, created_at) values (?, ?, ?, ?)`)
        .run(id, workspaceId, expiresAt, now);
    }
    return { leaseId: id, expiresAt };
  }

  releaseLease(workspaceId: string, leaseId: string): boolean {
    if (!/^wl_[a-f0-9]{32}$/.test(leaseId)) throw new Error("Invalid lease ID");
    return this.db.prepare(`delete from coding_workspace_leases where workspace_id = ? and lease_id = ?`)
      .run(workspaceId, leaseId).changes > 0;
  }

  activeLeaseCount(workspaceId: string, now = new Date()): number {
    return (this.db.prepare(`select count(*) as n from coding_workspace_leases
      where workspace_id = ? and expires_at > ?`).get(workspaceId, now.toISOString()) as { n: number }).n;
  }

  /**
   * Persistent, crash-safe resource leases (e.g. `node:4090:gpu`, `repo:<hash>:write`).
   * Enforces capacity atomically inside an immediate SQLite transaction and
   * automatically reaps expired leases from crashed or disconnected holders.
   */
  acquireResourceLease(input: {
    resourceKey: string;
    holderId: string;
    nodeId?: string;
    capacity?: number;
    ttlMs?: number;
    now?: number;
  }): ResourceLease {
    const resourceKey = input.resourceKey.trim();
    const holderId = input.holderId.trim();
    if (!/^[a-zA-Z0-9._:/-]{1,160}$/.test(resourceKey)) {
      throw new Error(`Invalid resourceKey: ${input.resourceKey}`);
    }
    if (!/^[a-zA-Z0-9._:-]{1,128}$/.test(holderId)) {
      throw new Error(`Invalid holderId: ${input.holderId}`);
    }
    const capacity = Math.trunc(input.capacity ?? 1);
    if (!Number.isFinite(capacity) || capacity < 1 || capacity > 64) {
      throw new Error("Resource lease capacity must be between 1 and 64.");
    }
    const ttlMs = Math.trunc(input.ttlMs ?? 15 * 60_000);
    if (!Number.isFinite(ttlMs) || ttlMs < 5_000 || ttlMs > 4 * 60 * 60_000) {
      throw new Error("Resource lease TTL must be between 5 seconds and 4 hours.");
    }
    const nowMs = input.now ?? Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + ttlMs).toISOString();

    return this.db.transaction(() => {
      this.db.prepare("delete from coding_resource_leases where resource_key = ? and expires_at <= ?")
        .run(resourceKey, nowIso);
      const existing = this.db.prepare(`select * from coding_resource_leases
        where resource_key = ? and holder_id = ? and expires_at > ?`)
        .get(resourceKey, holderId, nowIso) as ResourceLeaseRow | undefined;
      if (existing) {
        this.db.prepare("update coding_resource_leases set expires_at = ? where lease_id = ?")
          .run(expiresAt, existing.lease_id);
        return fromResourceLeaseRow({ ...existing, expires_at: expiresAt });
      }
      const active = this.db.prepare(`select * from coding_resource_leases
        where resource_key = ? and expires_at > ?`)
        .all(resourceKey, nowIso) as ResourceLeaseRow[];
      const effectiveCapacity = active.reduce((min, row) => Math.min(min, row.capacity), capacity);
      if (active.length >= effectiveCapacity) {
        const holders = active.map((row) => row.holder_id).join(", ");
        throw new Error(
          `Resource lease busy for ${resourceKey} (${active.length}/${effectiveCapacity} in use by ${holders}).`,
        );
      }
      const leaseId = `rl_${randomBytes(12).toString("hex")}`;
      this.db.prepare(`insert into coding_resource_leases
        (lease_id, resource_key, holder_id, node_id, capacity, expires_at, created_at)
        values (?, ?, ?, ?, ?, ?, ?)`)
        .run(leaseId, resourceKey, holderId, input.nodeId ?? null, capacity, expiresAt, nowIso);
      return {
        leaseId,
        resourceKey,
        holderId,
        ...(input.nodeId ? { nodeId: input.nodeId } : {}),
        capacity,
        expiresAt,
        createdAt: nowIso,
      };
    }).immediate();
  }

  renewResourceLease(leaseId: string, holderId: string, ttlMs = 15 * 60_000, now = Date.now()): ResourceLease {
    if (!/^rl_[a-f0-9]{24}$/.test(leaseId)) throw new Error("Invalid resource lease ID.");
    if (!Number.isFinite(ttlMs) || ttlMs < 5_000 || ttlMs > 4 * 60 * 60_000) {
      throw new Error("Resource lease TTL must be between 5 seconds and 4 hours.");
    }
    const nowIso = new Date(now).toISOString();
    const expiresAt = new Date(now + ttlMs).toISOString();
    return this.db.transaction(() => {
      const row = this.db.prepare(`select * from coding_resource_leases
        where lease_id = ? and holder_id = ? and expires_at > ?`)
        .get(leaseId, holderId, nowIso) as ResourceLeaseRow | undefined;
      if (!row) throw new Error(`Resource lease ${leaseId} expired or is not owned by ${holderId}.`);
      this.db.prepare("update coding_resource_leases set expires_at = ? where lease_id = ?")
        .run(expiresAt, leaseId);
      return fromResourceLeaseRow({ ...row, expires_at: expiresAt });
    }).immediate();
  }

  releaseResourceLease(leaseId: string, holderId?: string): boolean {
    if (!/^rl_[a-f0-9]{24}$/.test(leaseId)) throw new Error("Invalid resource lease ID.");
    if (holderId) {
      return this.db.prepare("delete from coding_resource_leases where lease_id = ? and holder_id = ?")
        .run(leaseId, holderId).changes > 0;
    }
    return this.db.prepare("delete from coding_resource_leases where lease_id = ?")
      .run(leaseId).changes > 0;
  }

  releaseHolderResourceLeases(holderId: string): number {
    return this.db.prepare("delete from coding_resource_leases where holder_id = ?")
      .run(holderId).changes;
  }

  reapExpiredResourceLeases(now = Date.now()): number {
    return this.db.prepare("delete from coding_resource_leases where expires_at <= ?")
      .run(new Date(now).toISOString()).changes;
  }

  listResourceLeases(options: { resourceKey?: string; nodeId?: string; includeExpired?: boolean; now?: number } = {}): ResourceLease[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.resourceKey) {
      clauses.push("resource_key = ?");
      params.push(options.resourceKey);
    }
    if (options.nodeId) {
      clauses.push("node_id = ?");
      params.push(options.nodeId);
    }
    if (!options.includeExpired) {
      clauses.push("expires_at > ?");
      params.push(new Date(options.now ?? Date.now()).toISOString());
    }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const rows = this.db.prepare(`select * from coding_resource_leases ${where} order by created_at asc`)
      .all(...params) as ResourceLeaseRow[];
    return rows.map(fromResourceLeaseRow);
  }

  createRun(input: {
    workflowId: string;
    workspaceRoot: string;
    workspaceId?: string;
    nodeAlias?: string;
    policy: WorkflowRunPolicy;
    steps: WorkflowStepSpec[];
    budget: WorkflowRunBudget;
    guardrails?: WorkflowRunGuardrails;
  }): WorkflowRunRecord {
    const workspaceRoot = resolve(input.workspaceRoot);
    this.getRequired(input.workflowId, workspaceRoot);
    const runId = `wfr_${randomBytes(12).toString("hex")}`;
    const now = new Date().toISOString();
    this.db.prepare(`insert into coding_workflow_runs
      (run_id, workflow_id, workspace_root, workspace_session_id, node_alias, policy, status,
       current_step_index, steps_json, outcomes_json, budget_json, guardrails_json,
       rework_rounds, consecutive_failures, created_at, updated_at)
      values (?, ?, ?, ?, ?, ?, 'working', 0, ?, '[]', ?, ?, 0, 0, ?, ?)`)
      .run(
        runId,
        input.workflowId,
        workspaceRoot,
        input.workspaceId ?? null,
        input.nodeAlias ?? null,
        input.policy,
        JSON.stringify(input.steps),
        JSON.stringify(input.budget),
        JSON.stringify(input.guardrails ?? {}),
        now,
        now,
      );
    return this.getRunById(runId)!;
  }

  getRunById(runId: string): WorkflowRunRecord | undefined {
    if (!/^wfr_[a-f0-9]{24}$/.test(runId)) throw new Error("Invalid workflow run ID.");
    const row = this.db.prepare("select * from coding_workflow_runs where run_id = ?")
      .get(runId) as WorkflowRunRow | undefined;
    return row ? fromWorkflowRunRow(row) : undefined;
  }

  getRun(runId: string, root: string): WorkflowRunRecord | undefined {
    if (!/^wfr_[a-f0-9]{24}$/.test(runId)) throw new Error("Invalid workflow run ID.");
    const row = this.db.prepare("select * from coding_workflow_runs where run_id = ? and workspace_root = ?")
      .get(runId, resolve(root)) as WorkflowRunRow | undefined;
    return row ? fromWorkflowRunRow(row) : undefined;
  }

  listRuns(options: {
    workspaceRoot?: string;
    workflowId?: string;
    includeTerminal?: boolean;
    limit?: number;
  } = {}): WorkflowRunRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];
    if (options.workspaceRoot) {
      clauses.push("workspace_root = ?");
      params.push(resolve(options.workspaceRoot));
    }
    if (options.workflowId) {
      clauses.push("workflow_id = ?");
      params.push(options.workflowId);
    }
    if (!options.includeTerminal) {
      clauses.push("status in ('working', 'waiting', 'input_required')");
    }
    const where = clauses.length ? `where ${clauses.join(" and ")}` : "";
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const rows = this.db.prepare(`select * from coding_workflow_runs ${where} order by updated_at desc limit ?`)
      .all(...params, limit) as WorkflowRunRow[];
    return rows.map(fromWorkflowRunRow);
  }

  updateRun(runId: string, patch: {
    status?: WorkflowRunStatus;
    currentStepIndex?: number;
    steps?: WorkflowStepSpec[];
    stepOutcomes?: WorkflowStepOutcome[];
    reworkRounds?: number;
    consecutiveFailures?: number;
    lastErrorSignature?: string | null;
    activeTaskId?: string | null;
    activeAgentId?: string | null;
    pendingApproval?: WorkflowRunRecord["pendingApproval"] | null;
    resumeAfter?: string | null;
    summary?: string | null;
    error?: string | null;
    deliveryCard?: Record<string, unknown> | null;
    finishedAt?: string | null;
  }): WorkflowRunRecord {
    const current = this.getRunById(runId);
    if (!current) throw new Error(`Workflow run ${runId} was not found.`);
    const next: WorkflowRunRecord = {
      ...current,
      status: patch.status ?? current.status,
      currentStepIndex: patch.currentStepIndex ?? current.currentStepIndex,
      steps: patch.steps ?? current.steps,
      stepOutcomes: patch.stepOutcomes ?? current.stepOutcomes,
      reworkRounds: patch.reworkRounds ?? current.reworkRounds,
      consecutiveFailures: patch.consecutiveFailures ?? current.consecutiveFailures,
      lastErrorSignature: patch.lastErrorSignature === null ? undefined : (patch.lastErrorSignature ?? current.lastErrorSignature),
      activeTaskId: patch.activeTaskId === null ? undefined : (patch.activeTaskId ?? current.activeTaskId),
      activeAgentId: patch.activeAgentId === null ? undefined : (patch.activeAgentId ?? current.activeAgentId),
      pendingApproval: patch.pendingApproval === null ? undefined : (patch.pendingApproval ?? current.pendingApproval),
      resumeAfter: patch.resumeAfter === null ? undefined : (patch.resumeAfter ?? current.resumeAfter),
      summary: patch.summary === null ? undefined : (patch.summary ?? current.summary),
      error: patch.error === null ? undefined : (patch.error ?? current.error),
      deliveryCard: patch.deliveryCard === null ? undefined : (patch.deliveryCard ?? current.deliveryCard),
      updatedAt: new Date().toISOString(),
      finishedAt: patch.finishedAt === null ? undefined : (patch.finishedAt ?? current.finishedAt),
    };
    this.db.prepare(`update coding_workflow_runs set
      status = ?, current_step_index = ?, steps_json = ?, outcomes_json = ?,
      rework_rounds = ?, consecutive_failures = ?, last_error_signature = ?,
      active_task_id = ?, active_agent_id = ?, pending_approval_json = ?,
      resume_after = ?, summary = ?, error = ?, delivery_card_json = ?,
      updated_at = ?, finished_at = ?
      where run_id = ?`).run(
      next.status,
      next.currentStepIndex,
      JSON.stringify(next.steps),
      JSON.stringify(next.stepOutcomes),
      next.reworkRounds,
      next.consecutiveFailures,
      next.lastErrorSignature ?? null,
      next.activeTaskId ?? null,
      next.activeAgentId ?? null,
      next.pendingApproval ? JSON.stringify(next.pendingApproval) : null,
      next.resumeAfter ?? null,
      next.summary ?? null,
      next.error ?? null,
      next.deliveryCard ? JSON.stringify(next.deliveryCard) : null,
      next.updatedAt,
      next.finishedAt ?? null,
      runId,
    );
    return this.getRunById(runId)!;
  }

  /**
   * Fail-closed crash reconciliation on runtime startup:
   * - Never blindly replays interrupted non-idempotent write steps.
   * - Transitions interrupted `working` runs without an attached durable task to
   *   `input_required` and releases their stale resource leases.
   */
  reconcileInterruptedRuns(reason = "Runtime restarted while step was in progress; inspect live workspace state before resuming."): WorkflowRunRecord[] {
    const affected: WorkflowRunRecord[] = [];
    this.reapExpiredResourceLeases();
    const working = this.listRuns({ includeTerminal: false, limit: 100 })
      .filter((run) => run.status === "working");
    for (const run of working) {
      if (run.activeTaskId) {
        // Surviving systemd durable task handle can be re-attached cleanly.
        continue;
      }
      this.releaseHolderResourceLeases(run.runId);
      const step = run.steps[run.currentStepIndex];
      const updated = this.updateRun(run.runId, {
        status: "input_required",
        activeAgentId: null,
        pendingApproval: {
          stepId: step?.id ?? `step_${run.currentStepIndex}`,
          reason,
          tier: step?.governanceTier ?? "L1",
          requestedAt: new Date().toISOString(),
        },
        summary: reason,
      });
      affected.push(updated);
    }
    return affected;
  }

  getRequired(workflowId: string, root: string): CodingWorkflow {
    const record = this.get(workflowId, root);
    if (!record) throw new Error(`Coding workflow ${workflowId} was not found in this workspace.`);
    return record;
  }

  list(root: string, options: { includeCompleted?: boolean; limit?: number } = {}): CodingWorkflow[] {
    const limit = Math.min(Math.max(options.limit ?? 10, 1), 25);
    const rows = this.db.prepare(`select * from coding_workflows
      where workspace_root = ? ${options.includeCompleted ? "" : "and status in ('active', 'blocked')"}
      order by updated_at desc, workflow_id desc limit ?`)
      .all(resolve(root), limit) as DbRow[];
    return rows.map(fromRow);
  }

  history(workflowId: string, root: string, limit = 10): WorkflowEvent[] {
    this.getRequired(workflowId, root);
    const rows = this.db.prepare(`select revision, status, checkpoint_json, created_at
      from coding_workflow_events where workflow_id = ? order by revision desc limit ?`)
      .all(workflowId, Math.min(Math.max(limit, 1), 25)) as Array<{
        revision: number; status: CodingWorkflowStatus; checkpoint_json: string; created_at: string;
      }>;
    return rows.map((row) => ({
      revision: row.revision,
      status: row.status,
      checkpoint: JSON.parse(row.checkpoint_json) as CodingWorkflowCheckpoint,
      createdAt: row.created_at,
    }));
  }

  /** Bind only when the caller explicitly opened/resumed a workflow in this conversation. */
  bind(workflowId: string, root: string, workspaceId: string, scope: string): void {
    const workflow = this.getRequired(workflowId, root);
    if (workflow.workspaceId && workflow.workspaceId !== workspaceId) {
      throw new Error("Workflow belongs to another workspace session");
    }
    if (!scope || scope.length > 4096) throw new Error("Invalid conversation scope");
    const scopeHash = createHash("sha256").update(scope).digest("hex");
    this.db.prepare(`insert into coding_workflow_bindings
      (workspace_id, conversation_scope, workflow_id, expires_at) values (?, ?, ?, ?)
      on conflict(workspace_id, conversation_scope) do update
      set workflow_id=excluded.workflow_id, expires_at=excluded.expires_at`)
      .run(workspaceId, scopeHash, workflowId, new Date(Date.now() + 12 * 60 * 60_000).toISOString());
  }

  selected(root: string, workspaceId: string, scope?: string, explicitId?: string): CodingWorkflow | undefined {
    if (explicitId) {
      const workflow = this.getRequired(explicitId, root);
      if (workflow.workspaceId && workflow.workspaceId !== workspaceId) {
        throw new Error("Workflow belongs to another workspace session");
      }
      return workflow;
    }
    if (!scope) return undefined;
    const scopeHash = createHash("sha256").update(scope).digest("hex");
    const row = this.db.prepare(`select workflow_id from coding_workflow_bindings
      where workspace_id=? and conversation_scope=? and expires_at>?`)
      .get(workspaceId, scopeHash, new Date().toISOString()) as { workflow_id: string } | undefined;
    if (!row) return undefined;
    // Sliding expiry, but do not force a SQLite write on every routine tool call.
    this.db.prepare(`update coding_workflow_bindings set expires_at=?
      where workspace_id=? and conversation_scope=? and expires_at<?`)
      .run(new Date(Date.now() + 12 * 60 * 60_000).toISOString(), workspaceId, scopeHash,
        new Date(Date.now() + 11 * 60 * 60_000).toISOString());
    return this.getRequired(row.workflow_id, root);
  }

  evidence(workflowId: string, root: string, proposedEventIds: readonly string[] = []): WorkflowExecutionEvidence[] {
    const workflow = this.getRequired(workflowId, root);
    const refs = [...new Set([
      ...(workflow.checkpoint.criterionEvidence ?? []).map(c => c.eventId), ...proposedEventIds,
    ])].slice(0, 80);
    const checkpointTaskIds = [...new Set(workflow.checkpoint.taskIds)].slice(0, 40);
    const columns = `event_id, workflow_id, kind, status, run_id, task_id, session_id, exit_code,
      command, source, scope_json, fingerprint, working_directory, workspace_id, node_alias, observed_at`;
    const unresolvedCount = (this.db.prepare(`select count(*) as n from coding_workflow_evidence
      where workflow_id=? and status in ('working','running','input_required','unknown')`)
      .get(workflowId) as { n: number }).n;
    const rows = [
      ...this.db.prepare(`select ${columns} from coding_workflow_evidence
        where workflow_id=? order by rowid desc limit 64`).all(workflowId),
      ...this.db.prepare(`select ${columns} from coding_workflow_evidence
        where workflow_id=? and status in ('working','running','input_required','unknown')
        order by rowid desc limit 256`).all(workflowId),
      ...(refs.length ? this.db.prepare(`select ${columns} from coding_workflow_evidence
        where workflow_id=? and event_id in (${refs.map(() => "?").join(",")})`)
        .all(workflowId, ...refs) : []),
      ...(checkpointTaskIds.length ? this.db.prepare(`select ${columns} from coding_workflow_evidence
        where workflow_id=? and task_id in (${checkpointTaskIds.map(() => "?").join(",")})
        order by rowid desc limit 80`).all(workflowId, ...checkpointTaskIds) : []),
    ] as Array<{
        event_id: string; workflow_id: string; kind: WorkflowExecutionEvidence["kind"];
        status: WorkflowExecutionEvidence["status"]; run_id: string | null;
        task_id: string | null; session_id: number | null; exit_code: number | null; observed_at: string;
        command: string | null; source: WorkflowExecutionEvidence["source"] | null;
        scope_json: string | null; fingerprint: string | null;
        working_directory: string | null; workspace_id: string | null; node_alias: string | null;
      }>;
    const unique = new Map(rows.map(row => [row.event_id, row]));
    const cache = new Map<string, string | undefined>();
    const claims = new Set(refs);
    const evidence = [...unique.values()].map((row) => {
      const scope = row.scope_json ? JSON.parse(row.scope_json) as string[] : undefined;
      const key = JSON.stringify(scope ?? []);
      if (row.fingerprint && claims.has(row.event_id) && !cache.has(key)) {
        cache.set(key, verificationFingerprint(root, scope ?? []));
      }
      return ({
      eventId: row.event_id, workflowId: row.workflow_id, kind: row.kind,
      status: (["working", "running"].includes(row.status)
        && Date.now() - Date.parse(row.observed_at) > 24 * 60 * 60_000
        ? "unknown" : row.status), observedAt: row.observed_at,
      ...(row.run_id ? { runId: row.run_id } : {}),
      ...(row.task_id ? { taskId: row.task_id } : {}),
      ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
      ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
      ...(row.command ? { command: row.command } : {}),
      ...(row.working_directory ? { workingDirectory: row.working_directory } : {}),
      ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
      ...(row.node_alias ? { nodeAlias: row.node_alias } : {}),
      ...(row.source ? { source: row.source } : {}),
      ...(scope ? { verificationScope: scope } : {}),
      ...(row.fingerprint ? { fingerprint: row.fingerprint,
        ...(claims.has(row.event_id) ? { stale: cache.get(key) !== row.fingerprint } : {}) } : {}),
    });
    });
    if (unresolvedCount > 256) evidence.push({
      eventId: "unresolved-overflow", workflowId, kind: "command", status: "unknown",
      runId: `unresolved-overflow-${unresolvedCount}`, observedAt: new Date().toISOString(),
    });
    return evidence;
  }

  /** Append/upsert observation without incrementing workflow checkpoint revision. */
  observe(root: string, workflowId: string, input: {
    eventKey: string;
    kind: WorkflowExecutionEvidence["kind"];
    status: WorkflowExecutionEvidence["status"];
    runId?: string;
    taskId?: string;
    sessionId?: number;
    exitCode?: number;
    command?: string;
    workingDirectory?: string;
    workspaceId?: string;
    nodeAlias?: string;
    source?: WorkflowExecutionEvidence["source"];
    verificationScope?: string[];
    fingerprint?: string;
  }): WorkflowExecutionEvidence {
    this.getRequired(workflowId, root);
    if (!input.eventKey || input.eventKey.length > 250) throw new Error("Invalid evidence key");
    this.db.prepare(`insert into coding_workflow_evidence
      (event_id, workflow_id, event_key, kind, status, run_id, task_id, session_id, exit_code,
       command, source, scope_json, fingerprint, working_directory, workspace_id, node_alias, observed_at)
      values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      on conflict(workflow_id, event_key) do update set
        status=case when coding_workflow_evidence.status in ('completed','failed','cancelled')
          then coding_workflow_evidence.status else excluded.status end,
        task_id=coalesce(excluded.task_id, coding_workflow_evidence.task_id),
        session_id=coalesce(excluded.session_id, coding_workflow_evidence.session_id),
        exit_code=coalesce(coding_workflow_evidence.exit_code, excluded.exit_code),
        command=coalesce(coding_workflow_evidence.command, excluded.command),
        working_directory=coalesce(coding_workflow_evidence.working_directory, excluded.working_directory),
        workspace_id=coalesce(coding_workflow_evidence.workspace_id, excluded.workspace_id),
        node_alias=coalesce(coding_workflow_evidence.node_alias, excluded.node_alias),
        source=coalesce(coding_workflow_evidence.source, excluded.source),
        scope_json=coalesce(coding_workflow_evidence.scope_json, excluded.scope_json),
        fingerprint=coalesce(coding_workflow_evidence.fingerprint, excluded.fingerprint),
        observed_at=excluded.observed_at`)
      .run("we_" + randomBytes(12).toString("hex"), workflowId, input.eventKey,
        input.kind, input.status, input.runId ?? null, input.taskId ?? null, input.sessionId ?? null,
        input.exitCode ?? null, input.command ?? null, input.source ?? null,
        input.verificationScope ? JSON.stringify(input.verificationScope) : null,
        input.fingerprint ?? null, input.workingDirectory ?? null, input.workspaceId ?? null,
        input.nodeAlias ?? null, new Date().toISOString());
    const row = this.db.prepare(`select event_id, kind, status, run_id, task_id, session_id,
      exit_code, command, source, scope_json, fingerprint,
      working_directory, workspace_id, node_alias, observed_at from coding_workflow_evidence
      where workflow_id=? and event_key=?`).get(workflowId, input.eventKey) as {
        event_id: string; kind: WorkflowExecutionEvidence["kind"];
        status: WorkflowExecutionEvidence["status"]; run_id: string | null;
        task_id: string | null; session_id: number | null; exit_code: number | null; observed_at: string;
        command: string | null; source: WorkflowExecutionEvidence["source"] | null;
        scope_json: string | null; fingerprint: string | null;
        working_directory: string | null; workspace_id: string | null; node_alias: string | null;
      };
    // Capture at the original exec_command observation, even if the test is
    // still running. Capturing only at task_get completion would incorrectly
    // validate code edited WHILE an old test was running. Legacy records
    // first seen at task_get remain unverified rather than inventing a start
    // fingerprint from the already-modified tree.
    if (row.kind === "verification" && input.source === "exec_command"
      && row.source === "exec_command" && row.command && !row.fingerprint) {
      const scope = row.scope_json ? JSON.parse(row.scope_json) as string[] : [];
      const fingerprint = verificationFingerprint(root, scope);
      if (fingerprint) {
        this.db.prepare(`update coding_workflow_evidence set fingerprint=?
          where workflow_id=? and event_id=? and fingerprint is null`)
          .run(fingerprint, workflowId, row.event_id);
        row.fingerprint = fingerprint;
      }
    }
    return {
      eventId: row.event_id, workflowId, kind: row.kind, status: row.status,
      observedAt: row.observed_at,
      ...(row.run_id ? { runId: row.run_id } : {}),
      ...(row.task_id ? { taskId: row.task_id } : {}),
      ...(row.session_id !== null ? { sessionId: row.session_id } : {}),
      ...(row.exit_code !== null ? { exitCode: row.exit_code } : {}),
      ...(row.command ? { command: row.command } : {}),
      ...(row.working_directory ? { workingDirectory: row.working_directory } : {}),
      ...(row.workspace_id ? { workspaceId: row.workspace_id } : {}),
      ...(row.node_alias ? { nodeAlias: row.node_alias } : {}),
      ...(row.source ? { source: row.source } : {}),
      ...(row.scope_json ? { verificationScope: JSON.parse(row.scope_json) as string[] } : {}),
      ...(row.fingerprint ? { fingerprint: row.fingerprint } : {}),
    };
  }

  checkpoint(root: string, input: {
    workflowId: string;
    expectedRevision: number;
    status: CodingWorkflowStatus;
    checkpoint: CodingWorkflowCheckpoint;
  }): CodingWorkflow {
    const workspaceRoot = resolve(root);
    return this.db.transaction(() => {
      const current = this.getRequired(input.workflowId, workspaceRoot);
      if (current.revision === input.expectedRevision + 1
        && current.status === input.status
        && JSON.stringify(current.checkpoint) === JSON.stringify(input.checkpoint)) {
        // A response may have been lost after commit; return the committed state
        // without appending another event or advancing the revision.
        return current;
      }
      if (current.revision !== input.expectedRevision) {
        throw new Error(`Workflow revision conflict: expected ${input.expectedRevision}, current ${current.revision}. Call workflow_status before updating.`);
      }
      if (current.status === "completed" || current.status === "cancelled") {
        throw new Error(`Workflow ${input.workflowId} is ${current.status} and cannot be changed.`);
      }
      if (input.status === "completed" && input.checkpoint.checks.length === 0) {
        throw new Error("Cannot mark workflow completed without a recorded verification check. A checkpoint or partial result is not proof that acceptance criteria passed.");
      }
      if (input.status === "completed" && (input.checkpoint.nextSteps.length || input.checkpoint.blockers.length || input.checkpoint.taskIds.length)) {
        throw new Error("Cannot complete workflow with pending steps, blockers, or unresolved task IDs. Verify the original goal first.");
      }
      if (input.status === "completed") {
        const goal = assessGoal({
          ...current, status: input.status, checkpoint: input.checkpoint,
        }, this.evidence(input.workflowId, workspaceRoot,
          (input.checkpoint.criterionEvidence ?? []).map(c => c.eventId)));
        if (goal.status !== "satisfied") {
          throw new Error("Goal Finish Gate: acceptance is not independently verified (" + goal.status
            + "); remaining=" + goal.remaining.join("; ") + ", pending=" + goal.pendingTaskIds.join(","));
        }
      }
      const revision = current.revision + 1;
      const now = new Date().toISOString();
      const payload = JSON.stringify(input.checkpoint);
      const changed = this.db.prepare(`update coding_workflows
        set status = ?, revision = ?, checkpoint_json = ?, updated_at = ?
        where workflow_id = ? and workspace_root = ? and revision = ?`)
        .run(input.status, revision, payload, now, input.workflowId, workspaceRoot, input.expectedRevision);
      if (changed.changes !== 1) throw new Error("Workflow revision changed during checkpoint.");
      this.db.prepare(`insert into coding_workflow_events
        (workflow_id, revision, status, checkpoint_json, created_at) values (?, ?, ?, ?, ?)`)
        .run(input.workflowId, revision, input.status, payload, now);
      // Keep the recent 512 receipts and all currently referenced acceptance
      // evidence. Expired, unreferenced terminal observations already have
      // their primary run logs; they need not grow this auxiliary index forever.
      const retained = [...new Set((input.checkpoint.criterionEvidence ?? []).map(c => c.eventId))];
      this.db.prepare(`delete from coding_workflow_evidence
        where workflow_id=? and status in ('completed','failed','cancelled')
          and observed_at<? and rowid not in
            (select rowid from coding_workflow_evidence where workflow_id=? order by rowid desc limit 512)
          ${retained.length ? `and event_id not in (${retained.map(() => "?").join(",")})` : ""}`)
        .run(input.workflowId, new Date(Date.now() - 90 * 24 * 60 * 60_000).toISOString(),
          input.workflowId, ...retained);
      return this.getRequired(input.workflowId, workspaceRoot);
    }).immediate();
  }

  createCouncil(input: {
    scopeMode?: CouncilScopeMode;
    locale?: "zh" | "en";
    workspaceRoot: string;
    nodeAlias?: string;
    prompt: string;
    mode: CouncilMode;
    participants: string[];
    chairTarget?: string;
  }): CouncilRecord {
    const now = new Date().toISOString();
    const councilId = `cnc_${randomBytes(12).toString("hex")}`;
    const workspaceRoot = input.scopeMode === "brainstorm" ? "" : resolve(input.workspaceRoot);
    this.db.prepare(`
      insert into coding_councils (
        council_id, workspace_root, node_alias, prompt, mode, participants_json,
        chair_target, status, proposals_json, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, 'running', '[]', ?, ?)
    `).run(
      councilId,
      workspaceRoot,
      input.nodeAlias ?? null,
      input.prompt,
      input.mode,
      JSON.stringify(input.participants),
      input.chairTarget ?? null,
      now,
      now,
    );
    this.db.prepare("UPDATE coding_councils SET scope_mode = ?, locale = ? WHERE council_id = ?")
      .run(input.scopeMode ?? "workspace", input.locale ?? (/[一-鿿]/.test(input.prompt) ? "zh" : "en"), councilId);
    return this.getCouncilById(councilId)!;
  }

  upsertCouncilProposal(councilId: string, roundNo: number, proposal: CouncilProposal, summaryText?: string): CouncilRecord | undefined {
    return this.db.transaction(() => {
      const current = this.getCouncilById(councilId);
      if (!current || current.currentRound !== roundNo || current.status !== "running") return undefined;
      const proposals = current.proposals.filter((p) => p.target !== proposal.target);
      proposals.push(proposal);
      return this.updateCouncil(councilId, { proposals, ...(summaryText === undefined ? {} : { summary: summaryText }) });
    }).immediate();
  }

  beginCouncilFollowup(councilId: string, input: { steeringPrompt: string; expectedRound?: number; mode?: CouncilMode; chairTarget?: string }): CouncilRecord {
    return this.db.transaction(() => {
      const current = this.getCouncilById(councilId);
      if (!current) throw new Error(`Unknown council: ${councilId}`);
      if (current.status !== "ready" || (input.expectedRound !== undefined && input.expectedRound !== current.currentRound)) throw new Error("CONFLICT: Council status or round changed.");
      if (!input.steeringPrompt.trim()) throw new Error("Steering prompt is required.");
      const snapshot: CouncilRoundSnapshot = { roundNo: current.currentRound, steeringPrompt: current.steeringPrompt, proposals: current.proposals, labelMap: current.labelMap, peerCritiques: current.peerCritiques, contract: current.contract, finishedAt: current.finishedAt ?? new Date().toISOString() };
      return this.updateCouncil(councilId, { rounds: [...current.rounds, snapshot], currentRound: current.currentRound + 1,
        steeringPrompt: input.steeringPrompt.trim(), mode: input.mode ?? current.mode, chairTarget: input.chairTarget ?? current.chairTarget,
        proposals: [], labelMap: {}, peerCritiques: [], status: "running", phase: "round1", contract: null, error: null, finishedAt: null, summary: "Round started." });
    }).immediate();
  }

  getCouncilById(councilId: string): CouncilRecord | undefined {
    const row = this.db.prepare(`select * from coding_councils where council_id = ?`)
      .get(councilId) as Record<string, string | null> | undefined;
    return row ? fromCouncilRow(row) : undefined;
  }

  listCouncils(limit = 30): CouncilRecord[] {
    const rows = this.db.prepare(`select * from coding_councils order by updated_at desc limit ?`)
      .all(Math.max(1, Math.min(100, limit))) as Array<Record<string, string | null>>;
    return rows.map(fromCouncilRow);
  }

  updateCouncil(councilId: string, patch: {
    phase?: CouncilPhase;
    currentRound?: number;
    steeringPrompt?: string;
    mode?: CouncilMode;
    chairTarget?: string;
    labelMap?: Record<string, string>;
    peerCritiques?: CouncilPeerCritique[];
    rounds?: CouncilRoundSnapshot[];
    status?: CouncilStatus;
    proposals?: CouncilProposal[];
    contract?: ExecutionContract | null;
    dispatchedRunId?: string | null;
    summary?: string | null;
    error?: string | null;
    finishedAt?: string | null;
  }): CouncilRecord {
    const current = this.getCouncilById(councilId);
    if (!current) throw new Error(`Unknown council: ${councilId}`);
    const now = new Date().toISOString();
    const next: CouncilRecord = {
      ...current,
      ...patch,
      phase: patch.phase ?? (patch.status && patch.status !== "running" ? patch.status : current.phase),
      status: patch.status ?? current.status,
      proposals: patch.proposals ?? current.proposals,
      contract: patch.contract === null ? undefined : (patch.contract ?? current.contract),
      dispatchedRunId: patch.dispatchedRunId === null ? undefined : (patch.dispatchedRunId ?? current.dispatchedRunId),
      summary: patch.summary === null ? undefined : (patch.summary ?? current.summary),
      error: patch.error === null ? undefined : (patch.error ?? current.error),
      updatedAt: now,
      finishedAt: patch.finishedAt === null ? undefined : (patch.finishedAt ?? current.finishedAt),
    };
    this.db.prepare(`
      update coding_councils
      set status = ?, proposals_json = ?, contract_json = ?, dispatched_run_id = ?,
          summary = ?, error = ?, updated_at = ?, finished_at = ?,
          phase = ?, current_round = ?, steering_prompt = ?, mode = ?, chair_target = ?,
          label_map_json = ?, peer_critiques_json = ?, rounds_json = ?
      where council_id = ?
    `).run(
      next.status,
      JSON.stringify(next.proposals),
      next.contract ? JSON.stringify(next.contract) : null,
      next.dispatchedRunId ?? null,
      next.summary ?? null,
      next.error ?? null,
      next.updatedAt,
      next.finishedAt ?? null,
      next.phase, next.currentRound, next.steeringPrompt ?? null, next.mode, next.chairTarget ?? null,
      JSON.stringify(next.labelMap), JSON.stringify(next.peerCritiques), JSON.stringify(next.rounds),
      councilId,
    );
    return next;
  }
}

function fromCouncilRow(row: Record<string, string | null>): CouncilRecord {
  const safeParse = <T,>(raw: string | null, fallback: T): T => {
    if (!raw) return fallback;
    try { return JSON.parse(raw) as T; } catch { return fallback; }
  };
  const contract = safeParse<ExecutionContract | undefined>(row.contract_json, undefined);
  return {
    councilId: String(row.council_id),
    scopeMode: row.scope_mode === "brainstorm" ? "brainstorm" : "workspace",
    phase: row.status !== "running" ? row.status as CouncilPhase : (row.phase as CouncilPhase ?? "round1"),
    currentRound: Number(row.current_round ?? 1),
    locale: row.locale === "zh" ? "zh" : "en",
    ...(row.steering_prompt ? { steeringPrompt: row.steering_prompt } : {}),
    labelMap: safeParse<Record<string, string>>(row.label_map_json, {}),
    peerCritiques: safeParse<CouncilPeerCritique[]>(row.peer_critiques_json, []),
    rounds: safeParse<CouncilRoundSnapshot[]>(row.rounds_json, []),
    workspaceRoot: String(row.workspace_root),
    ...(row.node_alias ? { nodeAlias: row.node_alias } : {}),
    prompt: String(row.prompt),
    mode: row.mode === "fast" || row.mode === "debate" ? row.mode : "full",
    participants: safeParse<string[]>(row.participants_json, []),
    ...(row.chair_target ? { chairTarget: row.chair_target } : {}),
    status: (row.status as CouncilStatus) ?? "failed",
    proposals: safeParse<CouncilProposal[]>(row.proposals_json, []),
    ...(contract ? { contract } : {}),
    ...(row.dispatched_run_id ? { dispatchedRunId: row.dispatched_run_id } : {}),
    ...(row.summary ? { summary: row.summary } : {}),
    ...(row.error ? { error: row.error } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(row.finished_at ? { finishedAt: row.finished_at } : {}),
  };
}

export function withCodingWorkflowStore<T>(stateDir: string, operation: (store: CodingWorkflowStore) => T): T {
  const store = new CodingWorkflowStore(stateDir);
  try { return operation(store); } finally { store.close(); }
}
