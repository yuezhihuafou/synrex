[![CI](https://github.com/yuezhihuafou/synrex/actions/workflows/ci.yml/badge.svg)](https://github.com/yuezhihuafou/synrex/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Release](https://github.com/yuezhihuafou/synrex/releases)](https://github.com/yuezhihuafou/synrex/releases)

# Synrex — Headless-First Personal Agent Execution Bus + Human-in-the-Loop Cockpit

External native AI hosts (**Antigravity / Codex / Claude / ChatGPT / Gemini**) are the primary brains and entrypoints. Ordinary small changes on one machine use the host's native fast path with no additional Synrex workflow friction. Synrex supplies cross-model blind review, isolated execution, verifiable evidence, persistent multi-machine scheduling, Codex ephemeral/auto-archive thread hygiene, and safe delivery.

The Web Console (`/console`) is the **Human-in-the-Loop approval and delivery Cockpit, cross-host engineering ledger, public-facing showcase, and mobile emergency entrypoint**. Existing discussion and BYO-API surfaces remain available; expanding a chat application is not the product direction. MCP returns trusted `consoleUrl` deep links such as `/console?run=wfr_...` or `/console?council=cnc_...`. Opening a link only selects and reads state; it never dispatches, approves, merges or cleans up.

**Status:** V3.0 is the target product direction. Wave 1 is a source/test-verified candidate, not a verified fleet deployment. This checkout is version `0.5.1`; see the [delivery truth table](docs/SYNREX_PRODUCT_ROADMAP.md).

**[Website](https://yuezhihuafou.github.io/synrex/)** · **[V2.4 Architecture](docs/ARCHITECTURE_V2.4.md)** · **[Quickstart](docs/TRY_SYNREX.md)** · **[Connect Any Client](docs/CLIENTS.md)** · **[Documentation Map](docs/README.md)** · **[Multi-Node Architecture](docs/multi-node-architecture.md)** · **[External MCP Mounts](docs/MCP_MOUNTS.md)** · **[Security Model](docs/SECURITY_MODEL.md)**

---

## Why Synrex?

Most coding agents today (Claude Code, Codex CLI, Gemini CLI, Cursor) are **single-machine, single-vendor, session-bound** tools. They shine when you are sitting at one laptop working linearly on one task.

Power users quickly hit a different workflow — **Supervisory Engineering**:
- Running **5–10 parallel workstreams** across a workstation, a GPU box, a Windows desktop, and remote servers.
- Discussing architecture, trade-offs, and debugging with a high-level reasoning session — then **dispatching bounded local workers** (Codex, Claude, OpenCode, Pi, Antigravity, ACP) in isolated Git worktrees to execute the edits.
- Launching long builds, benchmarks, or training runs that must **survive disconnects, browser refreshes, and closed terminals**.
- Reaching local `stdio` MCP tools (desktop GUI automation, internal databases, lab/hardware sensors) on the exact machine that owns them.
- Refusing to lock all of your machines, workflows, and state into a single AI vendor or web chat UI.

**Synrex is not another coding agent and not tied to one chat provider.** It is a **self-hosted, single-owner MCP & OAuth execution fabric** that owns durable state, workspaces, worktrees, multi-host routing, external MCP mounts, local agent delegation, and an independent Web Console — so any MCP-capable AI frontend (ChatGPT, Gemini, Claude, desktop clients, API frontends, or CLI tools) becomes a replaceable steering wheel.

```mermaid
flowchart LR
    subgraph Reasoning["Reasoning Plane (Any MCP Client)"]
        C1["ChatGPT / Gemini / Claude"]
        C2["Desktop / API / CLI Clients"]
    end

    subgraph Control["Synrex Coordinator + Web Console (Self-Hosted)"]
        Auth["Single-Owner OAuth 2.1 + MCP"]
        Router["Multi-Node Router & Sticky Leases"]
        Console["Standalone Web Console (Tasks, Traces, Metrics)"]
        Gov["Architecture Guardrails & Learning Store"]
    end

    subgraph Mesh["Your Execution Mesh"]
        N1["Linux Workstation\nWorktrees · systemd Tasks · Serena/LSP"]
        N2["GPU / Compute Node\nDurable Builds · Local Codex/Claude/Pi"]
        N3["Windows / Peer Nodes\nRemote MCP Mounts (agent-desktop, etc.)"]
    end

    C1 & C2 --> Auth
    Auth --> Router
    Router --> N1 & N2 & N3
    Console -. "Independent UI (no chat required)" .- Control
```

---

## Core Capabilities

### 1. Client-Agnostic MCP Control Plane
- Works with **ChatGPT**, **Gemini** (Connected Apps & Gemini MCP profile), **Claude**, and **Codex** over standard MCP with single-owner OAuth 2.1.
- Adapts tool surfaces per host while keeping all workspaces, durable tasks, worktrees, and receipts consistent underneath.

### 2. Multi-Node Execution Mesh
- Connect a primary coordinator with optional Linux, GPU, and Windows execution peers.
- **Sticky workspace and task pinning**: workspaces never silently migrate when a node goes `offline` or `draining`, preventing accidental replay of non-idempotent side effects.
- **Explicit host administration (`open_host`)**: inspect and operate authorized nodes without inventing a fake project path, with an opt-in least-privilege Linux administration adapter (`deploy/admin/`).

### 3. Durable Tasks & Compact Runtime
- **Crash-proof execution**: long-running commands detach into durable runners (Linux `systemd --user` transient units) with stable `taskId` / `runId` handles, bounded `task_wait`, and a Completion Mailbox.
- **Context-economical output**: bounded previews keep model context high-signal while full logs remain persisted on disk for on-demand `read`, `tail`, `grep`, and byte-range inspection.
- **Honest failure semantics**: nonzero shell exits are returned as structured data rather than disguised as transport crashes; interrupted writes surface as indeterminate instead of blindly replaying.

### 4. Isolated Git Worktrees & Local Agent Orchestration
- **Concurrent safety**: parallel sessions operate in isolated Git worktrees backed by `WorkspaceOperationGate` and single-shot aggregate diff checkpoints (`show_changes`).
- **Meta-harness for local CLIs**: delegate bounded multi-file work to local **Codex, Claude Agent SDK, Pi, OpenCode, Antigravity, Grok, or ACP** drivers with shared Context Packs, isolated writer boundaries, and SQLite-backed event/git evidence.

### 5. Remote External MCP Mounts (`mcp_mount`)
- Mount up to 16 local `stdio` or Streamable HTTP MCP servers per execution node (e.g., headless multi-agent `agent-desktop`, databases, internal tools).
- Synrex routes `mcp_mount` calls to the node that owns the active `workspaceId`, turning your personal mesh into a secure, owner-configured remote MCP gateway.

### 6. Human-in-the-Loop Cockpit & Custom Vibe Presets

Custom **Vibe Presets** are thin compositions of existing `WorkflowRunPolicy`, steps and guardrails, not a new state machine. Resolution order is **built-in preset < user configuration < per-run overrides**, subject to protected isolation, approval and strict-sandbox constraints. Configure `workflows.defaultPreset` / `workflows.presets`; use `preset` and `presetOverrides` for a run.

| Preset | Built-in policy | Council for a new plan | Critic | Command/verify sandbox |
| --- | --- | --- | --- | --- |
| `vibe-fast` | `direct` | Skip | None by default | `none` |
| `vibe-pro` | `guarded-coding` | `fast` | Heterogeneous | `none` |
| `vibe-strict` | `guarded-coding` | `full` | Heterogeneous | `bwrap-workspace-write` |

All three retain a single Codex Worker, verified isolated worktree and L2 delivery approval. An already frozen Council `ExecutionContract` skips repeated Council: dispatch its `councilId` via `workflow_run(action="council_dispatch")` or `action="start"`, with round/digest checks where supplied. A Council result alone does not start a Worker.

The delivery actions exposed by MCP `workflow_run` are only `delivery_preview` and `delivery_export_patch`; merge and cleanup are not MCP actions. L2/L3 approval gates reject `mcp_agent` with `APPROVAL_REQUIRES_HUMAN_CONSOLE` and a trusted Console Deep Link. Humans complete L2 approval and explicit fast-forward merge / conservative cleanup in the owner-authenticated, same-origin-checked Console. L3 still requires independently enforceable authorization; a Console link is not that authorization.

`sandboxProfile` covers command/verification steps, **not the entire CLI Worker**. `vibe-fast` / `vibe-pro` default to `none`; `vibe-strict` defaults to `bwrap-workspace-write`, fails closed when unavailable, and cannot be downgraded by a preset override.

The Cockpit retains operational visibility, diffs and delivery evidence across hosts. Existing Council and optional BYO-API views are supporting interfaces.

---

## When to Use Synrex (Honest Comparison)

| Tool / Approach | Best For | Where Synrex Fits Differently |
| :--- | :--- | :--- |
| **Claude Code / Codex CLI / Gemini CLI** | Fast, zero-setup coding in a local terminal on a single machine | Synrex is **not** a replacement for local CLIs — it sits **above** them to orchestrate multiple machines, run durable `systemd` jobs, isolate concurrent workstreams, and connect any cloud/desktop AI client |
| **Paperclip / OpenAI Symphony / Composio `agent-orchestrator`** | Ticket-driven autonomous PR factories (Linear/Jira → bot queues → PRs) | Synrex is built for **interactive human-in-the-loop supervision across real machines** (Linux + GPU + Windows + lab hardware), not blind ticket factories |
| **Coder** | Enterprise Terraform/Kubernetes cloud dev environments | Synrex is a **single lightweight Node.js binary** for your real personal machines — zero Kubernetes, zero Terraform |
| **OpenClaw / Autonomous Agent Runtimes** | Always-on autonomous personal assistants running their own API-billed agent loop via IM channels | Synrex is **engineering-first**: isolated Git worktrees, `show_changes` diff cards, architecture guardrails, and fail-closed non-idempotent task receipts |
| **Plain MCP Shell / Single-Host MCP Gateways** | Exposing quick local tools on one machine | Synrex adds **multi-node sticky routing**, durable crash-proof processes, compact log retrieval, local subagent orchestration, and an independent observability Console |
| **Upstream `Waishnav/devspace`** | Minimal, lightweight single-host MCP coding bridge | Synrex preserves MIT attribution and compatible `devspace` CLI aliases while extending into multi-node routing, durable tasks, `mcp_mount`, Gemini support, governance, and Console |

> **If you only code linearly on one laptop inside one CLI, stick with Claude Code or Codex CLI.** Reach for Synrex when you manage multiple machines, parallel supervisory sessions, long-running jobs, local MCP tools across hosts, or multiple AI clients.

---

## Quickstart

### Try the disposable Docker demo

From a fresh directory with Docker Compose v2 or later:

```bash
git clone https://github.com/yuezhihuafou/synrex.git
cd synrex
docker compose -f docker-compose.demo.yml up --build -d --wait
docker compose -f docker-compose.demo.yml exec -T synrex-demo node scripts/demo.mjs password
```

Open [the local console](http://127.0.0.1:7676/console) and use the generated password. Keep it private. The container has a disposable Git fixture, no host project mounts and no inherited model keys. Set `SYNREX_DEMO_PORT` before starting if port 7676 is busy. Use that port when opening the console. Remove the demo with `docker compose -f docker-compose.demo.yml down`.

### Build from source

Use Node.js 22.19+ on the 22.x line or Node.js 24, Git, npm and a Bash-compatible shell. The build uses pnpm 11.25.0. If native prebuilds are unavailable, install Python 3 and your platform's C++ build tools.

```bash
git clone https://github.com/yuezhihuafou/synrex.git
cd synrex
npx --yes pnpm@11.25.0 install --frozen-lockfile
npx --yes pnpm@11.25.0 build
node dist/cli.js --version
node dist/cli.js init
node dist/cli.js serve
```

For a local trial, choose ChatGPT, set the allowed root to a disposable project, and use `http://127.0.0.1:7676` as the base URL. Keep the generated password private. Check `node dist/cli.js doctor --connect` in a second terminal. Cloud clients require a separate HTTPS setup. To put the `synrex` and legacy `devspace` commands on your PATH, run `npm link` from the built checkout.

### Install an immutable release

From a checkout of the published tag, the installer reads the version from that checkout's package.json. It needs Node.js, npm/npx, Git, curl and tar. No source build is required.

```bash
git clone --depth 1 --branch v0.5.1 https://github.com/yuezhihuafou/synrex.git synrex-release
cd synrex-release
node deploy/portable-install.mjs --plan
node deploy/portable-install.mjs --stage
node deploy/portable-install.mjs --activate
```

Use the launcher in the printed prefix's `bin` directory for `init`, `serve` and `doctor --connect`. Activation selects the portable version without restarting a running service.

See [Quickstart Guide](docs/TRY_SYNREX.md), [Setup Guide](docs/setup.md), and [Portable Deployment](docs/PORTABLE_DEPLOYMENT.md) for local testing, remote HTTPS exposure (Cloudflare Tunnel / Tailscale Funnel), persistent `systemd --user` services, and multi-node enrollment.

---

## Security & Trust Boundaries

Synrex is **single-owner, self-hosted software** — there is no vendor cloud, shared hub, or telemetry server.

- **Important:** Workspace shell commands (`exec_command` / `bash`) run with your local OS user's permissions and are **not** a kernel sandbox. Treat allowed project roots and execution accounts accordingly.
- **Built-in safeguards:** Single-owner OAuth 2.1 with explicit enrollment controls, `allowedRoots` path enforcement, fail-closed non-idempotent task semantics, root-owned opt-in least-privilege Linux admin policy (`deploy/admin/`), and read-only default diagnostics.

Read the full threat model and hardening checklist in **[docs/SECURITY_MODEL.md](docs/SECURITY_MODEL.md)** before exposing an endpoint to the internet.

---

## Development & Verification

```bash
pnpm install --frozen-lockfile
pnpm dev:seed            # Isolated checkout-local dev state
pnpm typecheck
pnpm test
pnpm architecture:check
pnpm build
```

See [docs/development.md](docs/development.md) and [docs/README.md](docs/README.md) for the full documentation map.

---

## Relationship to Upstream & License

Synrex is an independently maintained MIT-licensed derivative of [Waishnav/devspace](https://github.com/Waishnav/devspace), preserving original copyright notices in [`LICENSE`](LICENSE) and provenance in [`NOTICE`](NOTICE). It is not an official DevSpace release.
