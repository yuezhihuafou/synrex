# Component release boundaries (incremental implementation)

The owner requested isolated gateway QA and independent upgrades without
overwriting concurrent work. Keep one canonical Git history and immutable
source identities; separate deployment selection from source integration.

Existing stable ingress, Core, task units and Console remain on their current
activation paths. Core promotion is intentionally a full verified package
from main; no partial Core file replacement is permitted. A component-only
release must declare its exact assets, contract version, source revision,
integrity hashes, activation scope, local authority, health check and rollback.
Do not infer compatible peers from matching Git hashes alone.

The first independent artifact is admin-linux (protocol 1). It contains no
Core, OAuth, ingress, Console, runner or user policy state. Its socket transport
is optional and locally authorized; Core remains unprivileged. Manifest
verification is not a substitute for release provenance or administrator
enrollment. Retain the existing V1 helper as a rollback path while validating
V1.1. Never silently authorize previously unapproved targets.

Next candidates, subject to actual dependency audits and platform QA:
Computer Use (independent runtime), Console (currently linked to Core's
verified companion assets), ingress (already independent activation),
provider adapters (versioned Core/provider contracts). Durable tasks need
recovery/compatibility checks before their runtime can be separately upgraded.
Prefer explicit per-component activation over a global auto-updater or a
second orchestrator. Windows admin requires native authorization and testing
on an online Windows node; do not ship a Linux adapter as Windows support.
