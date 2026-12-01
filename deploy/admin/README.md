# Linux administration adapter (gateway candidate)

This is an opt-in candidate, not an automatically enabled privilege or a
replacement for the Synrex shell. Existing MCP clients can run the installed
adapter with exec_command on the selected node. Its local administrator
enrollment is independent of MCP client approval and of all other nodes.

## Local administrator enrollment

Review the exact candidate source and its hash before installing. Perform
these steps from a trusted local terminal as an administrator, not via an
untrusted AI shell. Never store the administrator password in a prompt,
configuration file, or command line. Do not overwrite any existing policy
or helper: inspect them and use a separate reviewed upgrade procedure.

1. Install the reviewed helper, owned by root and not writable by the node
   account, at /usr/local/libexec/synrex-admin. Confirm every parent directory
   is root-owned and not group/world writable. Use the OS install command to
   copy the verified file, with owner root, group root, and mode 0755.
2. Create /etc/synrex, owner root, group root, mode 0755. Install the reviewed
   admin-policy.example.json as admin-policy.json, owner root, group root,
   mode 0644. The initial policy grants no mutations.
3. Using visudo, add an exact command grant in a separate sudoers.d file for
   the local authorized node account. Example for gateway account swy:

       swy ALL=(root) NOPASSWD: /usr/local/libexec/synrex-admin status

   Verify the complete sudoers configuration with visudo -c. Do not grant
   arbitrary root shell access, SETENV, a writable interpreter/script, or
   generic apt/systemctl permissions.
4. From the actual non-root Synrex node, run:

       sudo -n -- /usr/local/libexec/synrex-admin status

   Expect the exact installed adapter's JSON response with empty lists.
5. To test a mutation, explicitly approve a trusted distro package or a
   harmless root-owned test service. Add only that target to the root-owned
   policy and add its exact command to the sudoers grant with visudo.
   A package-install ripgrep example is only appropriate if the administrator
   reviewed its origin and dependency effects. A dedicated root-owned inert
   test service is preferred for the reversible smoke. Never use an arbitrary
   unit name chosen by the model; check its executable, drop-ins and
   dependencies for user-writable paths and physical equipment effects.
   Test both the approved and unapproved action from Synrex, inspect the
   system auth journal for start/finish/denial evidence, and verify the actual
   outcome. A sudoers-level rejection is logged by sudo rather than the adapter.

The adapter allows exact conservative package names only, no local package
paths, versions, repository changes or apt options. Package installation can
still install or upgrade dependencies, and package scripts run as root.
Do not terminate a package transaction just to reduce latency; inspect the
package manager and audit receipts after an uncertain disconnect.

## Revocation

Use visudo to remove the narrow grant, validate sudoers, then verify from
the node that a new non-interactive status request is rejected. Wait for
any authorized ongoing mutation to finish; revocation is not a cancellation
mechanism. Remove the adapter and its policy only after checking no other
local consumers depend on them. No MCP credentials or services are changed.

## Verification

    PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s deploy/admin -v

This suite verifies input restrictions, default-deny, ownership checks and
subprocess/audit contracts with mocked execution. It does not prove root
enrollment, real package/service operations, Windows behavior, release or
deployment. Those are explicit gates in the candidate ADR.
