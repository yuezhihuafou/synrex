# Synrex Product Charter V1.0

Status: active product direction (updated 2026-12-06). This is the authoritative
product-intent and scope document for Synrex 2.0. Actual source, pinned release
manifests, and tests establish shipped behavior.

## Identity and mission

**Mission:** Connect any interactive AI reasoning surface to all of a user's
real machines through a single self-hosted, governed execution mesh—with
durable jobs, isolated Git worktrees, local CLI coding-agent orchestration,
remote MCP mounts, and an independent Web Console + BYO-API Command Workbench.

**Product category:** Self-hosted personal multi-host execution mesh and
interactive AI engineering workbench (zero Kubernetes, zero vendor lock-in).

**Two-tier interaction model:**
1. **Reasoning / Command Plane (replaceable):** Any MCP-capable AI client
   (ChatGPT, Gemini, Claude, Open WebUI, LibreChat, Cursor, desktop/CLI apps)
   **or** Synrex's built-in **BYO-API Command Workbench** inside the owner
   Web Console (supporting OpenAI-compatible, Anthropic, Gemini, and local
   Ollama/vLLM endpoints). Synrex never locks your workflows, machines, or state
   to one web-chat vendor.
2. **Execution Plane (owner-controlled):** Synrex owns workspace-scoped code
   tools, durable `systemd` tasks, compact log retrieval, isolated Git
   worktrees, local CLI agent delegation (Codex, Claude, Pi, OpenCode,
   Antigravity, Grok, ACP), external MCP mounts (`mcp_mount`), architecture
   conformance, and multi-host sticky routing.

**Boundary:** Domain-specific research pipelines, robotics controllers, and
external memory servers remain separate projects or optional adapters. They may
call generic Synrex tools or mount as local MCP servers without turning Synrex
Core into a domain monolith.

**Naming:** `Synrex` is the public brand. `devspace` remains a compatible legacy
CLI/config namespace so existing installations and scripts keep working without
breaking state or OAuth identities.

## Product principles

1. **Human-in-the-loop supervisory engineering.** Optimize for interactive
   planning, parallel multi-machine delegation, and independent evidence review
   rather than blind ticket-factory automation.
2. **Outcome-first & evidence-backed.** Optimize verified end-to-end task
   completion, clean diffs, and honest failure reporting. Never conflate a
   returned tool call or nonzero exit with task completion.
3. **Client-agnostic & vendor-proof.** Keep all state, workspaces, durable
   processes, and credentials on owner-controlled machines so switching models
   or AI frontends never breaks your execution mesh.
4. **Efficient by design.** Deduplicate project instructions, bound model-facing
   previews, and retain complete local logs under stable `runId` handles for
   on-demand inspection.
5. **Reliable continuity & fail-closed semantics.** Pin workspaces and tasks to
   their owning execution node. Never silently migrate or replay uncertain
   non-idempotent side effects when a peer disconnects or drains.
6. **Governed autonomy.** Allow ordinary work inside approved roots and
   isolated worktrees without approval spam; protect architecture boundaries,
   privileged host mutations, OAuth authority, and physical equipment with
   explicit, independently enforceable controls.
7. **Minimal and composable.** Reuse existing protocols (MCP, OAuth 2.1, Git
   worktrees, `systemd`, SQLite, local coding CLIs) instead of inventing
   proprietary lock-in layers.

**Decision precedence:** safety and explicit authority > correctness and
protected architecture > verified task completion > context/latency efficiency
> feature breadth.

## Governance tiers (policy intent, not kernel sandboxing)

| Tier | Example | Expected behavior |
| --- | --- | --- |
| L0 inspect | Read files, search, inspect logs, status, or diagnostics | Autonomously within approved scope |
| L1 ordinary work | Edit code, isolate worktree, build, test, delegate local CLI worker | Autonomously in the selected workspace; verify outcome |
| L2 protected change | Rewrite architecture contracts, privileged config, release promotion, OAuth/cross-node permissions | Require explicit operator intent, impact review, and tests |
| L3 high risk | Irreversible deletion, credential access, root host mutation, physical/hardware actuation | Fail closed absent independently enforceable authorization outside the model |

Shell tools (`exec_command`, `bash`) and mounted external MCP servers run with
the local OS user's permissions and are **not** a kernel sandbox. See
`docs/SECURITY_MODEL.md` for the full threat model and hardening checklist.

## Explicit non-goals

- Build a multi-tenant public SaaS or vendor-hosted control plane.
- Require Kubernetes, Terraform, or cloud VMs to run a personal multi-host mesh.
- Compete as a monolithic ticket-factory bot farm that hides failures behind
  opaque autonomous loops.
- Allow untrusted tool descriptions, learned notes, or model prompts to bypass
  owner-configured roots, OAuth gates, or root-owned host policies.
- Claim benchmark or security guarantees without reproducible evidence.

## Architecture decision rules

1. **Product value:** Every core addition must improve real multi-host execution,
   supervisory workflows, reliability, or operator observability.
2. **Correct layer:** Keep persistence (`src/db`), compact runtime
   (`src/compact-runtime`), workspace boundaries (`src/workspaces.ts`), and
   governance (`src/architecture*.ts`) decoupled from `src/server.ts`.
3. **Authority and facts:** Code, runtime state, tests, and persisted logs
   establish truth; summaries and memory never override stronger evidence.
4. **Execution locality:** Workspaces, Git worktrees, durable tasks, local CLIs,
   and external MCP mounts execute on the owning peer. The coordinator handles
   ingress, discovery, routing, and indices.
5. **Failure semantics:** Return stable handles, causal receipts, and explicit
   indeterminate states rather than blind retries on uncertain writes.
6. **Releases and compatibility:** Development checkouts and immutable pinned
   production releases stay separate, with reproducible builds, backups, and
   tested rollback.
