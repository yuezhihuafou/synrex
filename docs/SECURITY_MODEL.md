# Synrex Security & Threat Model

Synrex connects external AI clients to real repositories and real machines. Because shell execution and file mutations carry real risk, this document states **what Synrex enforces, what it does not sandbox, and how to deploy it safely**.

## 1. Deployment Model: Single-Owner Self-Hosted

- **One owner per installation.** Synrex is designed for an individual developer or operator running on their own hardware, domain, and OAuth credentials. It is **not** a multi-tenant SaaS.
- **Zero vendor hub.** No prompts, source files, logs, or tokens are relayed through a Synrex-operated cloud.

## 2. Explicit Non-Sandbox Disclosure

> **Shell commands (`exec_command`, `bash`) and mounted external MCP servers run with the permissions of the local OS user running Synrex.**

Synrex enforces **workspace scoping and governance boundaries**, not kernel-level isolation:
- Structured file tools (`read`, `apply_patch`, `write`, `edit`) enforce canonical path containment inside `allowedRoots` and advertised skill directories.
- Arbitrary shell commands can access anything the local OS user can access (environment variables, SSH keys, local files outside the repo, local network services).
- `AGENTS.md` instructions and model-side self-checks are **guidance, not security boundaries**.

## 3. Built-In Safeguards

1. **Single-Owner OAuth 2.1 + Controlled Enrollment**
   - Unauthenticated requests to `/mcp` fail closed with `401 Bearer`.
   - New OAuth client enrollment can be gated and reviewed directly from the owner Web Console (`docs/security/OAUTH_OWNER_ENROLLMENT.md`).
   - Refresh token replay windows are strictly bounded and cannot resurrect revoked tokens.
2. **Fail-Closed Multi-Node Routing & Non-Idempotent Safety**
   - Workspaces and durable tasks stay pinned to their owning execution node.
   - Offline or draining nodes reject new mutating work and **never silently reroute or replay** uncertain side effects to another machine.
   - Cross-workspace task access requires explicit owner-verified route grants (`canAccessTask`).
3. **Least-Privilege Opt-In Host Administration (`deploy/admin/`)**
   - Synrex Core runs unprivileged; never run `synrex serve` as `root`.
   - If you opt into system package or service management on Linux, `deploy/admin/` uses a separate root-owned policy file (`/etc/synrex/admin-policy.json`, default-deny) and optional `systemd` socket + `SO_PEERCRED` verification with full auth-journal auditing.
4. **Scoped External MCP Mounts (`mcp_mount`)**
   - Mount commands, URLs, headers, and environment secrets live strictly in local owner config — never accepted from model tool arguments and never echoed back in discovery output.
   - `stdio` children inherit a minimal baseline environment rather than leaking ambient API keys.
5. **Governance Tiers (L0–L3)**
   - **L0 Inspect**: read-only inspection within approved scope.
   - **L1 Ordinary Work**: code edits, isolated worktrees, builds, and tests inside the selected workspace.
   - **L2 Protected Change**: architecture contracts, release promotion, OAuth/network config, cross-node bindings — requires explicit operator intent and verification.
   - **L3 High Risk**: irreversible deletion, credential access, privileged system mutation, or physical/hardware actuation — fail closed absent independent, enforceable authorization outside the model.

## 4. Recommended Hardening Checklist

Before exposing Synrex to a remote AI client:
- [ ] **Run under a dedicated OS user** (or inside a container/VM) if you want strict separation from personal browser profiles, SSH keys, or password managers.
- [ ] **Keep `allowedRoots` narrow** — start with disposable or dedicated project folders rather than `$HOME` or `/`.
- [ ] **Use isolated Git worktrees** for concurrent sessions so parallel tasks never race on the same checkout.
- [ ] **Prefer private tunnels** (Tailscale Funnel / authenticated Cloudflare Tunnel) and bind Synrex Core to loopback (`127.0.0.1`).
- [ ] **Never deploy a mutable checkout** into a persistent service; use immutable staged releases with backups and tested rollback (`docs/PORTABLE_DEPLOYMENT.md`).
- [ ] **Audit external MCP mounts** before enabling them; remote tool descriptions are untrusted metadata and cannot override owner policy.

To report a security vulnerability, follow [`SECURITY.md`](../SECURITY.md).
