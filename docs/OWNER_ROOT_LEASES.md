# Optional independently approved workspace leases (Linux candidate)

This feature reduces restarts for **temporary, separately administrator-approved
workspace entry**. It is disabled by default. It does not grant OS privileges,
change the ordinary configured roots, change the MCP approval rules, or provide
a kernel-level shell sandbox. No MCP/Console endpoint can create, approve or
edit this policy. Client statements, an OAuth token, and node advertisements
are not independent administrator approval.

## Authority and operation

An owner who has a trusted local administrator session may choose to enable
the feature for that node at the next normal service activation
(`SYNREX_ENABLE_OWNER_ROOT_LEASES=1`). The node must run as a non-root Linux user
with an explicit node alias. The independent administrator owns the fixed
policy file `/etc/synrex/workspace-root-leases.json` and its parent directories.
The entire path must be root-owned, directories not group/world writable,
and the file must be regular, non-symlink, single-linked, root-owned and not
group/world writable. No configurable policy file path is accepted.

The administrator supplies a narrow existing canonical directory beneath
the execution user's home, not the whole home, system directories, sibling
directories, or sensitive control/credential roots. The policy identifies the
node alias and the exact numeric UID; each lease has issue and expiration times
and lasts at most 24 hours. Example format (fictional values):

```json
{
  "version": 1,
  "nodeAlias": "lab-example",
  "uid": 1000,
  "leases": [
    {
      "root": "/home/example/.local/share/example-app/rules",
      "issuedAt": "2027-01-01T09:00:00Z",
      "expiresAt": "2027-01-01T11:00:00Z"
    }
  ]
}
```

The administrator updates the reviewed policy atomically from a trusted
local path. Removal or expiration of an entry removes the extra root without
a Core restart; invalid policy contributes no roots. Retain the independently
authorized change record in the administrator's normal audit trail. Never
give an enrolled agent account a generic or passwordless way to edit this
policy. No change is required for installations that do not opt in.
Do not authorize a directory containing unrelated sensitive material.

Cached checkout/worktree handles now recheck the current root policy before
use. Peer advertisements update using the existing authenticated registration
on the next heartbeat; coordinator-local metadata is refreshed on its
heartbeat interval. Advertisements are advisory, not grants: the peer
validates again at use. The diagnostic log records local advertisement
changes using node ID, counts and root-list digests, not raw contents.

Revocation denies new structured workspace operations and new commands through
the revoked workspace. It is not a cancellation mechanism for already
dispatched processes, and it cannot retract bytes already read. Static roots
remain authorized if they independently cover a leased directory. As
documented in the Security Model, shell execution runs with the execution
user's OS permissions and is not a kernel sandbox.

## Verification and rollout

Unit tests cover exact node/user binding, time validity, canonical directory
checks, nonadministrator/writable file metadata, cached workspace
revalidation, and authenticated peer registration refresh. A disposable,
network-disabled Ubuntu container on Gateway was additionally used to check
real root-owned policy activation and revocation against a non-root
WorkspaceRegistry in the same Node process, preservation of baseline roots,
and rejection of a valid policy with writable or nonadministrator ownership.
The live administrator approval writer/Console signing workflow is not
implemented by this candidate. A root-owned policy file and one-time opt-in
must still be independently authorized on each actual node; a successful
source test does not constitute that authorization or deployment.

```sh
node --import tsx --test --test-concurrency=1 src/owner-root-leases.test.ts src/workspaces.test.ts src/host-workspace.test.ts src/config.test.ts src/multinode/worker-client.test.ts src/multinode/mcp-routing.test.ts
pnpm typecheck
pnpm architecture:check
```
