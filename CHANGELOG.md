# Changelog

Synrex's version numbers are independent of the upstream DevSpace project.
Only verified release artifacts, tags and running manifests identify deployed
versions; a changelog entry alone does not prove that a release was published.

## 0.5.2 — independent temporary workspace leases

- Optional, default-disabled Linux workspace leases from separately administrator-owned policy.
- Revalidate cached workspace handles against current root authorization and refresh peer directory advertisements without restarting active tasks.
- Retains ordinary configured roots, OS privilege boundaries and the owner-only approval boundary. No model-controlled grant API or automatic enrollment.
- See [scope and operator notes](docs/OWNER_ROOT_LEASES.md); the feature is Linux-only and still requires separately authorized local enrollment.

## 0.5.1 — first install and portable distribution

- Refresh the source, Docker and tagged-release setup paths.
- Use a disposable local demo password and the current configuration format.
- Limit the packaged files to the runtime, portable tools and selected public guides.
- Update semver, Vite and the locked node-forge dependency.

## 0.5.0 — execution runtime and release convergence

- Consolidates durable workflows, verified isolated worktrees, Console
  delivery controls, configurable presets and bounded execution evidence.
- Preserves peer compatibility, existing OAuth identity and restart-safe
  task receipts. Qualifies the portable native package and release lock.
- Verifies the isolated authenticated release, stable ingress and both
  supported Console login locales. See [release notes](docs/releases/v0.5.0.md).

## 0.4.4 — first-use and Windows service reliability candidate (2026-11-18)

- First-run setup now uses a single Enter-confirmed usage choice. Coding
  Agents are only configured when requested; project paths are trimmed before
  resolution so empty comma fields cannot expand into the install directory.
- Adds persistent project-root add/remove/list commands without reinitializing
  the Owner password or OAuth database, and prompts to create missing roots.
- Adds read-only local/public MCP and OAuth discovery diagnostics. An
  unauthenticated 401 Bearer challenge is correctly treated as healthy.
- Extends existing Windows portable Task Scheduler generation with hidden
  logging, bounded restart policy and Unicode-safe launcher encoding.
- Adds native Windows scheduled-task and setup acceptance to the existing
  release gate without adding another service manager or modifying Cloudflare.

This entry describes source-level changes, not proof of published artifacts or
an upgrade to any running instance.

## 0.4.2 — Windows portable installer repair (2026-11-17)

- Fixed pnpm Junction links becoming invalid when an already installed Windows
  `node_modules` tree was moved from a temporary staging directory.
  Dependency installation now runs only **after** verified archive extraction
  has been moved to its final, versioned path.
- Require the packaged CLI to run from its final location before staging,
  activation, or rollback can succeed. Incomplete new installs are cleaned up
  without changing the active release or any existing installation.
- Include the native command exit code and bounded stdout/stderr in install
  failures; add regression tests for moved absolute Junctions and failures.
- Verified the fix on a real Windows x64 peer with Node.js v24.13.0 using the
  official v0.4.1 archive in an isolated prefix; production Owner and existing
  Windows peer services were not modified by that installer regression test.

## 0.4.1 — dependency security and reproducible release candidate (2026-11-15)

- Refreshed the direct and transitive package dependency graph, updating the
  MCP SDK, HTTP parsing, IP/proxy validation, sandbox and transport dependencies
  with a pnpm 11 workspace-level override policy.
- Changed portable release installation to use the **published exact pnpm lock**
  rather than unsafe npm transitive re-resolution. Archive content and digest
  are checked before extraction or installation.
- Added blocking release security and native macOS/Windows packaging gates,
  CycloneDX SBOM, SHA-256 release checksums and provenance attestation.
- Added vulnerability reporting policy, release notes and platform/upgrade
  support limits. Existing OAuth/SQLite, CLI aliases and production service
  identity are intentionally preserved.

The changes are not a claim that the optional legacy Windows peer or offline
gateway was upgraded, or that a terminated ChatGPT UI conversation resumes
model inference automatically.

## 0.4.0 — historical-feature consolidation candidate (2026-11-14)

- Incorporated the previously isolated workspace lifecycle P1–P4 into the
  current Core: cross-conversation workflow-to-worktree recovery, bounded
  leases, read-only worktree state/detail and conservative Git-safe retention.
- Replaced experimental startup/periodic GC with read-only startup inspection.
  Browser GC is **preview-only**; actual pruning requires an explicit local
  `synrex worktrees prune --execute` and proven completed workflow ownership.
  Legacy unknown/dirty/active worktrees remain protected, never mass-reset.
- Detects a stale Console snapshot which claims an older immutable Core
  release, independently of snapshot freshness timestamps.
- Ensures separately activated Console instances display the newly verified
  release identity rather than retaining an obsolete label.
- Adds read-only local disk-capacity warning/critical status in independent
  Console; never infers remote disk state or deletes files.
- Adds Git history/worktree read-only audit, a feature decision ledger and
  mocked multiline Antigravity compatibility regression.

This is **not** a claim that all optional host environments are identical or
that an offline gateway/macOS host has passed live acceptance. The pinned
production receipt and published tag are the source of truth for deployment.

## 0.3.0 — consolidated portable-release candidate (2026-11-13)

- Replayed the independently deployed Console's eight verified monitoring,
  SSH peer metrics, SQLite backfill, node-status and Tunnel incident commits
  on top of the existing v0.2.0 Core without downgrading it.
- Builds and packages independent Console static assets and server alongside
  Core from the same source revision, while retaining separate processes,
  authentication and failure domains.
- Adds a dedicated, guarded Console activation path for an already-running
  pinned Owner Core, with a consistent monitor SQLite backup and rollback.
- Carries forward the bounded optional Cloudflare Tunnel watchdog and tests;
  it is never a mandatory dependency of Core or the portable installer.
- Adds a cross-platform user-local, side-by-side installation tool, explicit
  version activation/rollback, and additive Linux/macOS/Windows service
  definition generation without replacing existing services.
- Adds Linux/Windows-native portable installer tests and package-content
  verification. macOS runtime remains to be separately verified.
- Documents development/production integration decisions while retaining
  older worktrees and unpublished experiments for review.

The v0.3.0 line is **not** an implicit promise of fully supported macOS or
Windows deployments. CI, actual tagged release and production manifest
establish which builds passed which gates.

## 0.2.0 — public-preview release candidate (2026-11-13)

- Consolidated the single-owner, GPT-led coding product scope and public
  installation, first-run and demonstration guidance.
- Added a guard preventing the first-install helper from overwriting an
  existing live or configured `devspace.service`. Existing pinned-release
  deployments must use the reviewed backup/verification/rollback path.
- Added a standalone, deliberately failing example to demonstrate a real
  ChatGPT → Synrex → test → review workflow.
- Fixed provider-mock tests that depended on a developer's private login;
  image tests now explicitly identify missing optional `ffmpeg` as a skip.
- Carries forward verified main-branch developments since the earlier public
  preview, including durable execution, workspace recovery, multi-node and
  authenticated Console capabilities. Individual capability support depends on
  the exact installed release and client tool surface.

**Limits:** single-owner/self-hosted; Linux primary; Windows best-effort;
external HTTPS/OAuth setup required for remote ChatGPT; no autonomous
continuation of ChatGPT reasoning after a disconnected chat. No comparative
performance or reliability superiority is claimed without controlled evidence.

## 0.1.0 — first public preview (2026-10-23)

- Initial independent Synrex public-preview release with retained upstream
  DevSpace attribution and MIT licensing.
