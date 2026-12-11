# Synrex Documentation

Welcome to the Synrex documentation. Guides are grouped by audience so new users can get started quickly without digging through internal release history.

## Getting Started
- **[Quickstart](TRY_SYNREX.md)** — Try Synrex on a disposable repository or Docker sandbox in minutes.
- **[Connecting AI Clients](CLIENTS.md)** — Built-in BYO-API Command Workbench, Open WebUI, LibreChat, Claude Desktop, ChatGPT, and Gemini setup recipes.
- **[Setup Guide](setup.md)** — Full configuration for MCP endpoints and OAuth.
- **[Configuration Reference](configuration.md)** — Allowed roots, tool surfaces, retention, and node settings.
- **[Gotchas & FAQ](gotchas.md)** — Common pitfalls and environment tips.

## Core Architecture & Capabilities
- **[V2.4 Architecture & Context Specification](ARCHITECTURE_V2.4.md)** — Authoritative V2.4 subsystem map: Blind Multi-CLI Design Council, Chat-First Workspace, Safe Directory Browse, Reset-and-Retry, and Fleet Release Rules.
- **[Product Charter](PRODUCT_CHARTER.md)** — Design principles, governance tiers (L0–L3), and explicit non-goals.
- **[Multi-Node Architecture](multi-node-architecture.md)** — Coordinator + peer mesh, sticky routing, and protocol contracts.
- **[External MCP Mounts](MCP_MOUNTS.md)** — Mounting local `stdio` and Streamable HTTP MCP servers per execution node.
- **[Compact Runtime & Durable Tasks](compact-runtime.md)** — Bounded previews, `runId` logs, and `systemd` task runners.
- **[Persistent Coding Workflows](persistent-coding-workflows.md)** — Cross-turn checkpoints, recovery, and evidence tracking.
- **[Local Agent Daemon & Profiles](local-agent-daemon.md)** · **[Agent Profile Schema](agent-profile-schema.md)** — Delegating bounded work to Codex, Claude, Pi, OpenCode, Antigravity, Grok, and ACP.
- **[Architecture Governance](architecture-governance.md)** — Deterministic dependency conformance with `.devspace-architecture.json`.
- **[Development Learning Store](DEVELOPMENT_LEARNING.md)** — Recording and recalling verified root causes and lessons.
- **[Media & Sensor Inspection](MEDIA_READ.md)** · **[Artifact Exchange](artifact-exchange.md)** — Bounded image/video previews, optional ROS2 snapshots, and artifact transfers.

## Security, Deployment & Operations
- **[Security & Threat Model](SECURITY_MODEL.md)** — Trust boundaries, non-sandbox disclosure, and hardening checklist.
- **[OAuth Owner Enrollment](security/OAUTH_OWNER_ENROLLMENT.md)** · **[Security Notes](security.md)** — Single-owner OAuth lifecycle and recovery.
- **[Portable Deployment](PORTABLE_DEPLOYMENT.md)** — Immutable release staging, activation, and rollback across Linux, macOS, and Windows.
- **[Single-Owner Self-Hosted Operations](platform/SINGLE_OWNER_SELF_HOSTED.md)** — Production service layout, backups, and upgrades.
- **[Supported Platforms](platform/SUPPORTED_PLATFORMS.md)** — Release-gated vs compatibility platforms.
- **[Observability Runbook](OBSERVABILITY_RUNBOOK.md)** · **[Diagnostics](diagnostics.md)** · **[Tunnel Recovery](TUNNEL_RECOVERY.md)** — Troubleshooting MCP, Console, and network layers.

## Contributors & Release History
- **[Development Guide](development.md)** — Local dev state, focused verification, and test suites.
- **[Consolidation Audit (v0.5.0 prep)](CONSOLIDATION_AUDIT_v0.5.0.md)** — Branch integration summary and experimental feature status.
- **[Releases](releases/)** — Versioned release notes (`v0.4.1`–`v0.4.6`).
- **[Architecture Decision Records](decisions/)** — Key cross-cutting design ADRs.
- **[Archive](archive/)** — Historical cutover logs, release-evidence snapshots, and dated internal audits kept for provenance.
