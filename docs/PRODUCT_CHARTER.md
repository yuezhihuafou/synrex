# Synrex Product Charter — V3.0 Direction

Status: active product direction (updated 2026-12-09). This is the authoritative
product-intent and scope document for the V3.0 direction, building on V2.4 architecture. Wave 1 is a source/test-verified candidate, not a verified remote fleet deployment; package version remains `0.5.0`. Actual source, pinned release
manifests, and tests establish shipped behavior. See [`docs/ARCHITECTURE_V2.4.md`](ARCHITECTURE_V2.4.md)
for the concrete V2.4 subsystem and API specification.

## Identity and mission

**Product name & category:** **Synrex — Headless-First Personal Agent Execution Bus + Human-in-the-Loop Cockpit**

External native AI hosts (**Antigravity / Codex / Claude / ChatGPT / Gemini**) are the primary brains and entrypoints. Ordinary small changes on one machine use the host's native fast path with no additional Synrex workflow friction. Synrex supplies cross-model blind review, isolated execution, verifiable evidence, persistent multi-machine scheduling, Codex ephemeral/auto-archive thread hygiene, and safe delivery.

The Web Console (`/console`) is the **Human-in-the-Loop approval and delivery Cockpit, cross-host engineering ledger, public-facing showcase, and mobile emergency entrypoint**. Existing discussion and BYO-API surfaces remain available; expanding a chat application is not the product direction. MCP returns trusted `consoleUrl` deep links such as `/console?run=wfr_...` or `/console?council=cnc_...`. Opening a link only selects and reads state; it never dispatches, approves, merges or cleans up.

**Mission:** Connect any AI reasoning host (ChatGPT, Claude, Gemini, Codex,
desktop/CLI clients, or optional BYO-API callers) to a single owner's real
machines, repositories, compute nodes, and private tools—so authorized work can
execute persistently across disconnects, recover fail-closed, and deliver
verifiable evidence.

## Architecture Planes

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

## Core principles

1. **North Star Metric — Output per unit of human attention ($\eta$).**
   Optimize verified high-value outcomes divided by total human effort
   (dispatch, inspection, correction, and Synrex maintenance itself).
2. **Constrain authority and risk, not reasonable task complexity.**
   Use safe defaults with explicit per-policy overrides instead of rigid global
   duration/round caps. Support unified persistent workflows combining
   `command`, `agent`, `verify`, `review`, and `approval` steps—including
   iterative research/simulation loops.
3. **Four complementary quality & anti-rot defenses.**
   Combine (1) execution constraints, (2) evidence-backed verification
   (`verificationFingerprint` + `Goal Finish Gate`), (3) risk-adaptive
   heterogeneous review (`Worker ≠ Critic`, separating hard `BLOCK` defects
   from non-blocking `NIT` suggestions), and (4) deterministic architecture
   governance (`.devspace-architecture.json`).
4. **Protocol status is not business completion.**
   Map cleanly to MCP Tasks (`io.modelcontextprotocol/tasks`) at the transport
   edge while preserving independent business states (`working`, `waiting`,
   `input_required`, `completed`, `failed`, `cancelled`) and Goal Finish Gate
   semantics.
5. **Single authority per state category & fail-closed continuity.**
   Never duplicate authoritative task truth across divergent stores or replay uncertain
   non-idempotent writes on restart/disconnect. Distinguish recoverable wait
   states (e.g., known rate-limit windows) from `input_required` escalations.
6. **Deep stable infra, disciplined maintenance surface.**
   Invest heavily in durable runtime invariants, recovery tests, and persistent
   resource leases; freeze high-churn surface area (no custom chat app race,
   no chasing every niche CLI/OS edge feature). Keep subscription-first CLI
   execution as a personal economic policy behind a unified Agent Executor
   interface with optional BYO-API fallback.
7. **Minimal and composable.**
   Reuse standard protocols (MCP, OAuth 2.1, Git worktrees, `systemd`, SQLite,
   unified CLI/ACP executors). Domain pipelines (robotics controllers,
   Research Harness) remain separate projects or mounted MCP servers.

## Vibe Presets and delivery authority

Custom **Vibe Presets** are thin compositions of existing `WorkflowRunPolicy`, steps and guardrails, not a new state machine. Resolution order is **built-in preset < user configuration < per-run overrides**, subject to protected isolation, approval and strict-sandbox constraints. Configure `workflows.defaultPreset` / `workflows.presets`; use `preset` and `presetOverrides` for a run.

| Preset | Built-in policy | Council for a new plan | Critic | Command/verify sandbox |
| --- | --- | --- | --- | --- |
| `vibe-fast` | `direct` | Skip | None by default | `none` |
| `vibe-pro` | `guarded-coding` | `fast` | Heterogeneous | `none` |
| `vibe-strict` | `guarded-coding` | `full` | Heterogeneous | `bwrap-workspace-write` |

All three retain a single Codex Worker, verified isolated worktree and L2 delivery approval. An already frozen Council `ExecutionContract` skips repeated Council: dispatch its `councilId` via `workflow_run(action="council_dispatch")` or `action="start"`, with round/digest checks where supplied. A Council result alone does not start a Worker.

The delivery actions exposed by MCP `workflow_run` are only `delivery_preview` and `delivery_export_patch`; merge and cleanup are not MCP actions. L2/L3 approval gates reject `mcp_agent` with `APPROVAL_REQUIRES_HUMAN_CONSOLE` and a trusted Console Deep Link. Humans complete L2 approval and explicit fast-forward merge / conservative cleanup in the owner-authenticated, same-origin-checked Console. L3 still requires independently enforceable authorization; a Console link is not that authorization.

`sandboxProfile` covers command/verification steps, **not the entire CLI Worker**. `vibe-fast` / `vibe-pro` default to `none`; `vibe-strict` defaults to `bwrap-workspace-write`, fails closed when unavailable, and cannot be downgraded by a preset override.

## Governance tiers (policy intent, not kernel sandboxing)

| Tier | Example | Expected behavior |
| --- | --- | --- |
| L0 inspect | Read files, search, inspect logs, status, or diagnostics | Autonomously within approved scope; no forced critic |
| L1 ordinary work | Edit code in isolated worktree, build, test, run simulation, delegate local CLI worker | Autonomously with safe defaults, evidence verification, and risk-adaptive review |
| L2 protected change | Rewrite architecture contracts, privileged config, release promotion, OAuth/cross-node permissions | Require explicit `approval` (`input_required`), impact review, and tests |
| L3 high risk | Irreversible deletion, credential access, root host mutation, physical/hardware actuation | Fail closed absent independently enforceable authorization outside the model |

Shell tools (`exec_command`, `bash`), Git worktrees, and mounted external MCP
servers run with the local OS user's permissions and are **not** a kernel
sandbox. See `docs/SECURITY_MODEL.md` for the full threat model.

## Explicit non-goals

- Compete with native AI hosts by building a full-featured proprietary chat app
  or desktop multi-terminal IDE.
- Build a multi-tenant public SaaS or require Kubernetes/Terraform.
- Enforce rigid global time limits that break iterative research workflows, or
  silently bypass human authority on L2/L3 changes.
- Merge domain-specific research pipelines into Synrex Core.
