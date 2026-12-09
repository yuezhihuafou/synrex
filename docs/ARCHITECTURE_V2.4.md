# Synrex V2.4 Architecture & Context Specification

> **Status:** V2.4 architecture reference; policy-port and plane changes describe this source candidate, not a new production deployment. Wave 1 adds source/test-verified V3.0-direction composition, not remote fleet deployment. Package version remains `0.5.0`. Fleet details below are anonymized historical examples with their 2026-12-08 context.
> **Scope:** Authoritative architectural reference for humans and AI agents (Codex, Antigravity/Gemini, Claude, ChatGPT) working on Synrex.

---

## 1. Product Positioning

**Synrex** targets V3.0 as a **Headless-First Personal Agent Execution Bus + Human-in-the-Loop Cockpit**, retaining its single-owner V2.4 runtime architecture.

External native AI hosts (**Antigravity / Codex / Claude / ChatGPT / Gemini**) are the primary brains and entrypoints. Ordinary small changes on one machine use the host's native fast path with no additional Synrex workflow friction. Synrex supplies cross-model blind review, isolated execution, verifiable evidence, persistent multi-machine scheduling, Codex ephemeral/auto-archive thread hygiene, and safe delivery.

The Web Console (`/console`) is the **Human-in-the-Loop approval and delivery Cockpit, cross-host engineering ledger, public-facing showcase, and mobile emergency entrypoint**. Existing discussion and BYO-API surfaces remain available; expanding a chat application is not the product direction. MCP returns trusted `consoleUrl` deep links such as `/console?run=wfr_...` or `/console?council=cnc_...`. Opening a link only selects and reads state; it never dispatches, approves, merges or cleans up.

### Wave 1: Presets and host-to-Cockpit handoff (source candidate)

Custom **Vibe Presets** are thin compositions of existing `WorkflowRunPolicy`, steps and guardrails, not a new state machine. Resolution order is **built-in preset < user configuration < per-run overrides**, subject to protected isolation, approval and strict-sandbox constraints. Configure `workflows.defaultPreset` / `workflows.presets`; use `preset` and `presetOverrides` for a run.

| Preset | Built-in policy | Council for a new plan | Critic | Command/verify sandbox |
| --- | --- | --- | --- | --- |
| `vibe-fast` | `direct` | Skip | None by default | `none` |
| `vibe-pro` | `guarded-coding` | `fast` | Heterogeneous | `none` |
| `vibe-strict` | `guarded-coding` | `full` | Heterogeneous | `bwrap-workspace-write` |

All three retain a single Codex Worker, verified isolated worktree and L2 delivery approval. An already frozen Council `ExecutionContract` skips repeated Council: dispatch its `councilId` via `workflow_run(action="council_dispatch")` or `action="start"`, with round/digest checks where supplied. A Council result alone does not start a Worker.

The delivery actions exposed by MCP `workflow_run` are only `delivery_preview` and `delivery_export_patch`; merge and cleanup are not MCP actions. L2/L3 approval gates reject `mcp_agent` with `APPROVAL_REQUIRES_HUMAN_CONSOLE` and a trusted Console Deep Link. Humans complete L2 approval and explicit fast-forward merge / conservative cleanup in the owner-authenticated, same-origin-checked Console. L3 still requires independently enforceable authorization; a Console link is not that authorization.

`sandboxProfile` covers command/verification steps, **not the entire CLI Worker**. `vibe-fast` / `vibe-pro` default to `none`; `vibe-strict` defaults to `bwrap-workspace-write`, fails closed when unavailable, and cannot be downgraded by a preset override.

Source: `src/workflow-presets.ts`, `src/workflow-dispatch.ts`, `src/workflow-console-links.ts`, `src/coding-workflow-tools.ts`, `src/workflow-runtime.ts`. Frozen Council dispatch persists an exclusive intent before launch; uncertain outcomes fail closed instead of launching another Worker.

The underlying runtime unifies two tightly coupled capabilities in a single lightweight Node.js + SQLite (`node:sqlite` / `better-sqlite3` WAL) process with **zero Redis, zero Python daemon, zero Kubernetes, and zero mandatory metered API keys**:

1. **Phase 0 — Blind Read-Only Multi-CLI Design Council (`src/design-council.ts`)**:  
   Lets multiple logged-in subscription CLIs (`codex`, `antigravity`, `claude`) independently inspect a problem in strict `read_only` mode, eliminates self-bias via cryptographic Fisher-Yates anonymization, surfaces explicit **Consensus (`unanimous`) vs Disagreements (`disagreements`)**, supports multi-round human follow-up steering, and freezes a tight `ExecutionContract`.
2. **Phase 1–3 — Governed Isolated Execution (`src/workflow-runtime.ts` + `src/guarded-coding.ts`)**:  
   Dispatches a single worker (default: `codex`) into a **managed isolated Git worktree** under hard guardrails (`allowedPaths`, `maxDiffFiles`, `maxDiffLines`, `allowTestEdits`), runs deterministic verification, runs **heterogeneous Critic review (`Worker ≠ Critic`, default: `antigravity`)**, recovers from scope drift via **Reset-and-Retry + Monotonic Diff-Growth Fuse**, and presents a colorized `DeliveryCard` for 1-tap L2 owner approval.

---

## 2. Architecture Planes

Architecture uses five names; **L0–L3 refer only to Governance Tiers**, never
architecture layers. Execution phases (Phase 0–3) describe workflow sequence.

| Architecture Plane | Responsibility |
| --- | --- |
| Host Plane | External AI hosts (ChatGPT, Claude, Gemini, Codex) own reasoning, steering and human interaction. |
| Interface Plane | MCP ingress/tool surfaces, HTTP API and the Human-in-the-Loop Cockpit (`/console`), retaining optional BYO-API interaction. |
| Orchestration Plane | Read-only Design Council, execution contracts and replaceable execution policy implementations; Research Harness remains a separate project. |
| Core Runtime Plane | Durable workflow/task state, execution lifecycle, canonical roots, governance, continuity, evidence and resource leases. |
| Execution Fabric | Owner-controlled peers, local CLI/ACP executors, shell, systemd durable processes and mounted external tools/devices. |

`WorkflowRuntime` requires an injected `WorkflowPolicyPort`. Its core no longer
statically imports `guarded-coding.ts`, including type imports. The composition
root supplies `defaultGuardedCodingPolicy` for `direct`, `guarded-coding`,
`research-iteration` and `custom`; the default run policy remains `guarded-coding`.
Policy defaults, scope evaluation, critic decisions/prompts/verdicts and delivery
cards cross that port. This is a bounded dependency inversion: isolation checks,
reset-and-retry, diff-growth fuse, leases and approval transitions remain owned
by Runtime. A replacement policy does not replace those execution mechanisms.
The Web Console belongs to Interface Plane, not Core Runtime Plane.

```mermaid
flowchart TB
    Host["Host Plane: external AI hosts"]
    Interface["Interface Plane: MCP / HTTP / Web Console (/console)"]
    Orchestration["Orchestration Plane: Design Council / default policy"]
    Core["Core Runtime Plane: WorkflowRuntime / policy port / durable state"]
    Fabric["Execution Fabric: peers / CLIs / shell / systemd / mounted tools"]
    Host --> Interface
    Interface --> Orchestration
    Interface --> Core
    Orchestration -->|implements policy port| Core
    Core --> Fabric
```

The diagram shows responsibilities and composition. Phase A removed the
configuration cycle; `.devspace-architecture.json` now enforces `acyclic: true`,
including type imports, alongside explicit forbidden dependency directions.

### Phase A–C source capabilities (not a deployment receipt)

- `ExecutionEventBus` publishes bounded metadata after durable writes. Observation
  cannot replace workflow state or block execution; prompts and raw output are excluded.
- Optional Linux `bwrap` command sandbox profiles fail closed when requested but
  unavailable. Ordinary shell execution still uses the owner's OS permissions.
- Scoped single-agent cancellation interrupts a Codex turn or terminates the
  corresponding CLI process tree without killing unrelated agents. Unknown
  termination keeps leases and outcomes conservative.
- One-shot `LocalSubagentExecutor` tasks request Codex `ephemeral: true` by
  default (`oneShot: false` opts out). A definite unknown-ephemeral rejection
  retries without that parameter. Confirmed terminal results trigger best-effort
  `thread/archive` followed by `thread/unsubscribe`; unsupported archive never
  reverses business success. Resumable agent APIs retain their default behavior.
- `src/delivery/worktree-delivery.ts` validates canonical registered worktrees
  and their common Git directory. Preview binds target SHA, candidate digest and
  verification fingerprint. Export uses a disposable index/object directory to
  preserve tracked, untracked, binary, deletion and mode changes in a durable
  SHA-256 Patch artifact. Explicit L2 merge bindings permit only a clean committed
  fast-forward candidate into a clean target; ignored target files that obstruct
  candidate writes block merge. Atomic JSON receipts prevent uncertain merge replay. No push or
  deployment is included. Single-worktree cleanup refuses active/unknown owners,
  leases, durable tasks, processes, dirt and unintegrated commits.
- Owner-authenticated `/console/api/workflows/runs/:id/delivery/{preview,export-patch,merge,cleanup}`
  routes apply same-origin checks. The Cockpit is split under
  `src/ui/workflow-cockpit/`; API polling has one scheduler, cancellation and no
  overlapping cycles. Delivery mutations remain explicit owner actions.

Delivery modules cannot depend on server/router/UI; UI cannot depend on delivery
implementation or runtime. These boundaries and acyclicity remain architecture gates.

---

## 3. Key Subsystems & Source Map

| Subsystem | Authoritative Source Files | Key Invariants |
| :--- | :--- | :--- |
| **Canonical Roots & Safe Directory Browse** | `src/roots.ts`, `src/roots.test.ts` | `assertCanonicalAllowedPath` enforces lexical + `realpathSync` containment. `browseAllowedWorkspaces` skips all symlinks, opens `package.xml` with `O_NOFOLLOW \| O_NONBLOCK`, never executes `git`, never creates directories, and enforces entry/depth/time caps. |
| **Persistent State Store** | `src/coding-workflows.ts` | Independent `coding-workflows.sqlite` (WAL, mode `0600`) in a separate migration domain from the OAuth DB; rollback compatibility still requires verification. Additive idempotent `ALTER TABLE` migrations preserve V2.2/V2.3 rows. `upsertCouncilProposal` and `beginCouncilFollowup` run in `.immediate()` SQLite transactions. `scopeMode="brainstorm"` stores `workspaceRoot=""` (never `path.resolve("")` → `cwd`). |
| **Blind Design Council Engine** | `src/design-council.ts`, `src/design-council.test.ts` | Strict `read_only` enforcement + before/after `git status` check. `anonymizeProposals` Fisher-Yates shuffles with `crypto.randomInt`; `blindText` strips vendor names from prose while preserving backtick paths/commands. Language lock (`zh`/`en`) + concise `planSteps[]` (3–5 bullets). Solo-chat (`1` participant) and single-survivor partial failures skip Round 2 automatically; failed Chair falls back to a healthy survivor. |
| **Governed Workflow Runtime** | `src/workflow-runtime.ts`, `src/workflow-policy-port.ts`, `src/guarded-coding.ts`, `src/workflow-runtime.test.ts` | Triple-verified `isManagedIsolatedWorktree` guard (`worktreeRoot` configured + strictly inside `worktreeRoot` + `.git` regular pointer file). Automatic `git reset --hard HEAD && git clean -fd` runs **only** inside verified isolated worktrees; non-isolated checkouts fail closed to `input_required`. Monotonic diff-growth fuse (>30% growth across rework rounds) trips `input_required`. |
| **Local CLI Drivers** | `src/workflow-agent-executor.ts`, `src/local-agent-antigravity.ts`, `src/local-agent-codex.ts` | Subscription-first execution via `devspace-agentd`. `antigravity` (`agy`) defaults to `Gemini 4 Carbon (Medium)` with `--print-timeout 300s` (`timeoutMs: 315_000`). |
| **HTTP Console API** | `src/console-router.ts`, `src/console-router.test.ts` | Single-owner HMAC cookie auth + `sameOrigin` CSRF on all mutations. Endpoints: `GET /console/api/workflows/browse`, `GET/POST /councils`, `GET /councils/:id`, `POST /councils/:id/followup` (`202` / `409`), `POST /councils/:id/cancel`, `POST /councils/:id/dispatch` (`201` / `400` brainstorm guard / `409` duplicate / `500` fail-closed if Git worktree creation fails), plus `/runs*` and `/leases`. |
| **MCP Tool Surface** | `src/coding-workflow-tools.ts`, `src/server.ts` | **Zero new top-level MCP tools**: Design Council (`start`, `status`, `list`, `cancel`, `followup`) is routed under existing `workflow_run(action="council")`. |
| **Human-in-the-Loop Cockpit** | `src/ui/workflow-cockpit/`, `src/ui/console-app.tsx`, `src/workflow-console-links.ts` | Trusted deep links select read-only Council/run state. Explicit owner actions govern approval and delivery. Existing discussion views support the engineering ledger and mobile emergency entrypoint; no chat-app expansion. |

---

### SQLite state ownership

The six main-instance-related stores below may be created by their respective
features or indexers; they are not necessarily all present in every installation.
Paths are relative to the instance state directory unless stated otherwise.

| Database | State responsibility / authority |
| --- | --- |
| `devspace.sqlite` | Main application/control-plane state, including OAuth identities and workspace/node/task metadata. |
| `coding-workflows.sqlite` | Coding workflow checkpoints, evidence, councils, workflow runs and resource leases. |
| `command-workbench.db` | Command workbench sessions, messages and recorded tool calls/results. |
| `completion-mailbox.sqlite` | Completion notices and their delivery/acknowledgement state; not the execution result authority. |
| `observability/history.sqlite` | Archived diagnostic events, spans and metrics; an observation index, not workflow truth. |
| `observability/conversation-labels.sqlite` | Explicit conversation labels and request associations with recorded provenance. |
| Optional separate monitor: `statistics.sqlite` | `scripts/console-monitor.ts` stores sampled monitor statistics under its monitor directory; independent from the six main-instance stores. |

Single authority means **one authoritative owner per state category**, not one
SQLite file and not a transaction spanning these databases. Observation indexes
and delivery notices do not become competing execution-state authorities.
Separate workflow/OAuth migration domains reduce coupling; migration isolation
does not guarantee rollback to arbitrary older code or schemas. Compatibility
must be verified for the specific release and preserved state.
`deploy/backup-owner-state.py` explicitly performs online SQLite backups only
for `devspace.sqlite` and, when present, `coding-workflows.sqlite`. It does not
provide a coordinated online backup of all stores listed here; additional stores
need their own retention/recovery arrangements. No backup behavior is changed
by this architecture clarification.

---

## 4. Production Fleet Topology & Immutable Release Rules

### Anonymized node roles (historical example, not live discovery)
- **`coordinator-host` (Coordinator & Primary Coding Host)**: Public HTTPS MCP/OAuth/Console ingress (`https://synrex.example.com/console`), core on `127.0.0.1:7677` behind `synrex-ingress` (`127.0.0.1:7676`) + `cloudflared-devspace.service`. Pinned via `~/.config/systemd/user/devspace.service.d/90-owner-pinned-release.conf`. Enabled local CLI workers: `codex` (default worker/chair) + `antigravity`.
- **`gpu-peer` (GPU Compute Peer + Independent Owner Instance)**:
  - `synrex-peer.service`: connected peer to `coordinator-host`, activated via `<owner-home>/services/synrex/current`.
  - `synrex-owner.service`: standalone owner instance (`127.0.0.1:8686`), pinned via `~/.config/systemd/user/synrex-owner.service.d/20-pinned-runtime.conf`.
- **`gateway` (Linux Execution Peer)**: Connected peer to `coordinator-host`, pinned via `~/.config/systemd/user/devspace.service.d/90-pinned-peer-release.conf`.
- **Optional On-Demand Peers**: Windows peers (`windows-peer`) and Android native node (`android-peer`, separate Android APK).

### Mandatory Immutable Release Packaging Checklist
Every Linux release directory (`releases/<release-id>/`) **MUST** include:
1. `dist/` (compiled server + `dist/ui/` Vite bundle + clean `dist/build-info.json` with `dirty: false`)
2. `dist-console/` and `dist-console-server/`
3. **`skills/`** (required by `syncManagedSubagentsSkill` when opening isolated Git worktrees!)
4. `package.json`
5. `node_modules` (installed or symlinked from a dependency-compatible immutable release when `package.json` deps are unchanged)

And when restarting a host with active local subagent workers over SSH, stop stale daemon processes cleanly using `pkill -f "[l]ocal-agent-daemon-main.js" || true` before `systemctl --user restart`.
