# Synrex v0.5.0 Public Preparation — Consolidation & Audit Record

This document records the exact code consolidation performed on branch `synrex/v0.5.0-public` prior to public promotion.

## 1. Integrated Sources

| Source | Revision / Location | Status | Summary |
| :--- | :--- | :--- | :--- |
| `origin/stable-release-closure` | `bf77ff4a` (13 commits ahead of `origin/main` `12eb23e0`) | **Base branch** | Windows durable task & Console log boundary fixes, Docker socket masking in Antigravity sandbox, isolated authenticated release probes, dependency advisory closure, checkout reopen task receipt recovery |
| `coordinator:DevSpace-3415c70f` | 5 modified files (uncommitted WIP) | **Integrated** | Project-local `.agents/skills` precedence over global user skills; Chinese read-only brief classification in `local-agent-router.ts` |
| `coordinator:DevSpace-861cd5ba` | 18 modified + 4 new files (uncommitted WIP) | **Integrated** | Owner-verified `canAccessTask` / `grantTaskWorkspace` cross-conversation task recovery; structured `result-identities.ts` rewriting; `compactPreviewWithMetadata` line-truncation accuracy; `ProcessRunLogger` raw `Buffer` writes; nested unborn repo isolation in `review-checkpoints.ts`; OAuth refresh replay revocation & TTL hardening |
| De-personalization & Docs | This branch | **Applied** | Removed hardcoded `coordinator` / `gateway` node selectors from `src/ui/console-app.tsx` & `console-legacy-diagnostics.tsx`; removed hardcoded `ur5_ros2_humble_dev` container default from `src/ros2-camera-read.ts`; archived dated internal audit logs to `docs/archive/`; rewrote `README.md`, `docs/README.md`, `docs/TRY_SYNREX.md`, and added `docs/SECURITY_MODEL.md` |

## 2. Intentionally Kept Out of Core `main` (Experimental / Separate)

The following prototypes exist in separate worktrees or staging directories and are intentionally kept out of the core v0.5.0 baseline until independently graduated:

- **Native Android Peer (`mobile/android`, v0.7.0 candidate)**: Currently developed in an isolated worktree. Recommend releasing as an explicit `experimental/mobile-android` package or sibling repository once unattended OTA recovery and real-device acceptance close.
- **Linux Admin Socket Broker V1.1 (`synrex-admin-staging-*`)**: Root-owned systemd socket + `SO_PEERCRED` broker candidate; keep behind independent root-installation verification before merging into default deploy flows.
- **Personal Multi-Host Ops Scripts (`deploy/devspace-coordinator-*.service`, `deploy/rollback-peer-cutover-*.sh`)**: Kept untouched in this pass to avoid breaking existing personal deployment references; migrate to a private ops repository before cutting the public tag.

## 3. Conflict Resolution Note

One merge conflict occurred in `src/multinode/mcp-routing.ts` between `c491d3b` (reopen receipt reads) and `DevSpace-861cd5ba` (`canAccessTask` owner-verified grants):
- **Remote nodes**: strictly enforce `options.store.canAccessTask(taskRoute.taskId, workspaceId, route.nodeId)` so unauthorized cross-root requests never reach remote peers.
- **Local node**: permit either `canAccessTask(...)` or same-node `isTaskReceiptRead(...)` so local migrated coordinator sessions preserve workspace-root verification inside the local task handler.
