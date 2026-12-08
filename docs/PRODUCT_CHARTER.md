# Synrex Product Charter V2.4

Status: active product direction (updated 2026-12-08). This is the authoritative
product-intent and scope document for Synrex V2.4. Actual source, pinned release
manifests, and tests establish shipped behavior. See [`docs/ARCHITECTURE_V2.4.md`](ARCHITECTURE_V2.4.md)
for the concrete V2.4 subsystem and API specification.

## Identity and mission

**Product name & category:** **Synrex — Personal Agent Execution Runtime**  
An owner-controlled, model-agnostic, persistent execution runtime connecting
real personal computing and device environments to any compatible AI host or
agent.

**Mission:** Connect any AI reasoning host (ChatGPT, Claude, Gemini, Codex,
desktop/CLI clients, or optional BYO-API callers) to a single owner's real
machines, repositories, compute nodes, and private tools—so authorized work can
execute persistently across disconnects, recover fail-closed, and deliver
verifiable evidence.

## Four-layer architecture

1. **L4 — Intelligence / Host (outside Synrex core competition):** Native AI
   hosts (ChatGPT, Claude, Gemini, Codex) handle open-ended research,
   brainstorming, architecture discussion, and human interaction. Synrex does
   not force migration into a new IDE or proprietary chat application.
2. **L3 — Harness, Council & Policy Layer (optional, composable, replaceable):**
   - **Phase 0 Blind Read-Only Design Council (`DesignCouncilRunner`)**: multi-CLI
     parallel ideation with Fisher-Yates anonymization (`Proposal A/B/C`),
     optional anonymous peer critique, explicit consensus/disagreement surfacing,
     live incremental progress, and multi-round human follow-up steering before
     freezing an `ExecutionContract`.
   - **Execution Policies**: Direct Execution, Risk-Adaptive Guarded Coding
     (with isolated Git worktree Reset-and-Retry + monotonic diff-growth fuse),
     independent Research Harness projects, or custom workflows.
3. **L2 — Synrex Core Runtime (single authoritative state source):**
   Unified task & council lifecycle (`Council · Workflow · Task · Run · Event · Evidence`),
   Execution (shell commands & unified subscription-first Agent Executor abstraction),
   Scheduling (sticky multi-node routing & persistent resource leases), Governance
   (L0–L3 authority, canonical `realpath` root/browse checks, scope checks,
   architecture contracts), Continuity (`systemd` durable jobs, crash recovery,
   verification fingerprints), Connectivity (MCP including SEP-2663 task mapping,
   `workflow_run(action="council")`, CLI, external `mcp_mount`, and minimal event
   notifications), and a unified **Chat-First Web Workspace (`/console`)** for
   zero-API-key mobile/desktop discussion, diff inspection, and L2 approval.
4. **L1 — Personal Infrastructure:** Real owner-controlled machines and
   devices—Tier 0 primary (Linux workstation + GPU compute nodes) and Tier 2
   on-demand capability nodes (Windows, Android, ROS2/lab devices).

## Core principles

1. **North Star Metric — Output per unit of human attention ($\eta$).**
   Optimize verified high-value outcomes divided by total human effort
   (dispatch, inspection, correction, and Synrex maintenance itself).
2. **Constrain authority and risk, not reasonable task complexity.**
   Use safe defaults with explicit per-policy overrides instead of rigid global
   duration/round caps. Support unified persistent workflows combining
   `command`, `agent`, `verify`, `review`, and `approval` steps—including
   iterative research/simulation loops.
3. **Four-layer quality & anti-rot defense.**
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
5. **Single authoritative state source & fail-closed continuity.**
   Never split task truth across divergent databases or replay uncertain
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
