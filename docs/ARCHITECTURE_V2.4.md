# Synrex V2.4 Architecture & Context Specification

> **Status:** Active production architecture (verified live on `swy1`, `pc`, and `gateway`, 2026-12-08).  
> **Scope:** Authoritative architectural reference for humans and AI agents (Codex, Antigravity/Gemini, Claude, ChatGPT) working on Synrex.

---

## 1. Product Positioning

**Synrex** is a **Single-Owner, Client-Agnostic Personal Agent Execution Runtime (V2.4)**.

It unifies two tightly coupled capabilities in a single lightweight Node.js + SQLite (`node:sqlite` / `better-sqlite3` WAL) process with **zero Redis, zero Python daemon, zero Kubernetes, and zero mandatory metered API keys**:

1. **Phase 0 — Blind Read-Only Multi-CLI Design Council (`src/design-council.ts`)**:  
   Lets multiple logged-in subscription CLIs (`codex`, `antigravity`, `claude`) independently inspect a problem in strict `read_only` mode, eliminates self-bias via cryptographic Fisher-Yates anonymization, surfaces explicit **Consensus (`unanimous`) vs Disagreements (`disagreements`)**, supports multi-round human follow-up steering, and freezes a tight `ExecutionContract`.
2. **Phase 1–3 — Governed Isolated Execution (`src/workflow-runtime.ts` + `src/guarded-coding.ts`)**:  
   Dispatches a single worker (default: `codex`) into a **managed isolated Git worktree** under hard guardrails (`allowedPaths`, `maxDiffFiles`, `maxDiffLines`, `allowTestEdits`), runs deterministic verification, runs **heterogeneous Critic review (`Worker ≠ Critic`, default: `antigravity`)**, recovers from scope drift via **Reset-and-Retry + Monotonic Diff-Growth Fuse**, and presents a colorized `DeliveryCard` for 1-tap L2 owner approval.

---

## 2. Layered System Architecture

```mermaid
flowchart TB
    subgraph Entry["Entry Plane (Replaceable Steering Wheels)"]
        Web["Chat-First Web Workspace (/console)<br/>Mobile & Desktop · Zero API Key"]
        MCP["External MCP Clients (/mcp)<br/>ChatGPT · Claude · Codex · Gemini (Coarse Dispatch)"]
        BYO["Optional BYO-API Tab (/console)<br/>OpenAI / Anthropic / Gemini / Ollama"]
    end

    subgraph Phase0["Phase 0 · Read-Only Design Council (src/design-council.ts)"]
        Browse["Safe Workspace Browser (src/roots.ts)<br/>realpathSync · No Symlink Escape · Git/ROS2 Auto-Discovery · Brainstorm Mode"]
        R1["Round 1: Blind Parallel Read-Only CLIs<br/>Live Incremental SQLite Upsert (.immediate())"]
        Anon["Fisher-Yates Shuffle (crypto.randomInt)<br/>Proposal A/B/C + blindText() Identity Scrubbing"]
        R2["Optional Peer Critique (debate) + Anonymous Chair Synthesis<br/>Unanimous vs Disagreements + Follow-up Rounds"]
    end

    subgraph Runtime["Phase 1–3 · Persistent WorkflowRuntime (src/workflow-runtime.ts)"]
        WT["Isolated Git Worktree Gate<br/>Fail-Closed on Git Repos · Never Mutates Main Checkout"]
        Work["Single Worker Execution (default: codex)<br/>Scope Guardrails · Reset-and-Retry · Diff Growth Fuse (>30%)"]
        Crit["Deterministic Verify + Heterogeneous Critic (Worker ≠ Critic)"]
        Gate["DeliveryCard + L2 Owner Approval (input_required -> completed)"]
    end

    subgraph Infra["Multi-Node Mesh & Local Executors"]
        Mesh["MultiNodeRouter + ControlPlaneStore (SQLite)<br/>Sticky Workspaces · Persistent Resource Leases"]
        AgentD["LocalAgentClient / devspace-agentd<br/>Subscription CLIs: codex · antigravity (agy 300s) · claude"]
        Durable["systemd --user Durable Tasks + External mcp_mount"]
    end

    Web & MCP --> Browse
    Web & MCP --> R1
    R1 --> Anon --> R2
    R2 -->|"1-Tap Freeze & Execute"| WT
    Web & MCP & BYO --> Mesh
    WT --> Work --> Crit --> Gate
    R1 & Work & Crit --> AgentD
    Mesh --> Durable
```

---

## 3. Key Subsystems & Source Map

| Subsystem | Authoritative Source Files | Key Invariants |
| :--- | :--- | :--- |
| **Canonical Roots & Safe Directory Browse** | `src/roots.ts`, `src/roots.test.ts` | `assertCanonicalAllowedPath` enforces lexical + `realpathSync` containment. `browseAllowedWorkspaces` skips all symlinks, opens `package.xml` with `O_NOFOLLOW \| O_NONBLOCK`, never executes `git`, never creates directories, and enforces entry/depth/time caps. |
| **Persistent State Store** | `src/coding-workflows.ts` | Independent `coding-workflows.sqlite` (WAL, mode `0600`) separate from OAuth DB so rollbacks never break auth. Additive idempotent `ALTER TABLE` migrations preserve V2.2/V2.3 rows. `upsertCouncilProposal` and `beginCouncilFollowup` run in `.immediate()` SQLite transactions. `scopeMode="brainstorm"` stores `workspaceRoot=""` (never `path.resolve("")` → `cwd`). |
| **Blind Design Council Engine** | `src/design-council.ts`, `src/design-council.test.ts` | Strict `read_only` enforcement + before/after `git status` check. `anonymizeProposals` Fisher-Yates shuffles with `crypto.randomInt`; `blindText` strips vendor names from prose while preserving backtick paths/commands. Language lock (`zh`/`en`) + concise `planSteps[]` (3–5 bullets). Solo-chat (`1` participant) and single-survivor partial failures skip Round 2 automatically; failed Chair falls back to a healthy survivor. |
| **Governed Workflow Runtime** | `src/workflow-runtime.ts`, `src/guarded-coding.ts`, `src/workflow-runtime.test.ts` | Triple-verified `isManagedIsolatedWorktree` guard (`worktreeRoot` configured + strictly inside `worktreeRoot` + `.git` regular pointer file). Automatic `git reset --hard HEAD && git clean -fd` runs **only** inside verified isolated worktrees; non-isolated checkouts fail closed to `input_required`. Monotonic diff-growth fuse (>30% growth across rework rounds) trips `input_required`. |
| **Local CLI Drivers** | `src/workflow-agent-executor.ts`, `src/local-agent-antigravity.ts`, `src/local-agent-codex.ts` | Subscription-first execution via `devspace-agentd`. `antigravity` (`agy`) defaults to `Gemini 4 Carbon (Medium)` with `--print-timeout 300s` (`timeoutMs: 315_000`). |
| **HTTP Console API** | `src/console-router.ts`, `src/console-router.test.ts` | Single-owner HMAC cookie auth + `sameOrigin` CSRF on all mutations. Endpoints: `GET /console/api/workflows/browse`, `GET/POST /councils`, `GET /councils/:id`, `POST /councils/:id/followup` (`202` / `409`), `POST /councils/:id/cancel`, `POST /councils/:id/dispatch` (`201` / `400` brainstorm guard / `409` duplicate / `500` fail-closed if Git worktree creation fails), plus `/runs*` and `/leases`. |
| **MCP Tool Surface** | `src/coding-workflow-tools.ts`, `src/server.ts` | **Zero new top-level MCP tools**: Design Council (`start`, `status`, `list`, `cancel`, `followup`) is routed under existing `workflow_run(action="council")`. |
| **Chat-First Web Workspace** | `src/ui/workflow-cockpit.tsx`, `src/ui/console-app.tsx`, `src/ui/console-app.css` | **Zero new top-level tabs**: default tab (`对话工作台 / Workspace`) presents a unified mobile-first chat stream combining directory/brainstorm selection, solo or multi-AI blind discussion, incremental live replies, seamless bottom-input follow-ups, 1-click isolated execution, inline colorized diff preview, and L2 approval. Advanced guardrails/modes stay quietly collapsed behind optional toggles. |

---

## 4. Production Fleet Topology & Immutable Release Rules

### Current Node Roles
- **`swy1` (Coordinator & Primary Coding Host)**: Public HTTPS MCP/OAuth/Console ingress (`https://devspace.yuezhihuafou.dpdns.org/console`), core on `127.0.0.1:7677` behind `synrex-ingress` (`127.0.0.1:7676`) + `cloudflared-devspace.service`. Pinned via `~/.config/systemd/user/devspace.service.d/90-owner-pinned-release.conf`. Enabled local CLI workers: `codex` (default worker/chair) + `antigravity`.
- **`pc` (RTX 4090 Compute Peer + Independent Owner Instance)**:
  - `synrex-peer.service`: connected peer to `swy1`, activated via `/home/pc/services/synrex/current`.
  - `synrex-owner.service`: standalone owner instance (`127.0.0.1:8686`), pinned via `~/.config/systemd/user/synrex-owner.service.d/20-pinned-runtime.conf`.
- **`gateway` (Linux Execution Peer)**: Connected peer to `swy1`, pinned via `~/.config/systemd/user/devspace.service.d/90-pinned-peer-release.conf`.
- **Optional On-Demand Peers**: Windows peers (`win-laptop`, `gamer`) and Android native node (`oppo-x9-pro-native`, separate Android APK).

### Mandatory Immutable Release Packaging Checklist
Every Linux release directory (`releases/<release-id>/`) **MUST** include:
1. `dist/` (compiled server + `dist/ui/` Vite bundle + clean `dist/build-info.json` with `dirty: false`)
2. `dist-console/` and `dist-console-server/`
3. **`skills/`** (required by `syncManagedSubagentsSkill` when opening isolated Git worktrees!)
4. `package.json`
5. `node_modules` (installed or symlinked from a dependency-compatible immutable release when `package.json` deps are unchanged)

And when restarting a host with active local subagent workers over SSH, stop stale daemon processes cleanly using `pkill -f "[l]ocal-agent-daemon-main.js" || true` before `systemctl --user restart`.
