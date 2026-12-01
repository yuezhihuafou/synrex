# Candidate ADR: bounded local administration

The owner requested low-intervention administration through the existing
Synrex nodes, first on gateway, then production. The existing shell must not
be elevated wholesale. Keep MCP/OAuth, tool discovery and the normal task
runner unchanged. An optional OS-installed adapter receives only typed
actions and fixed arguments; it is never launched from a writable workspace
as root. Existing exec_command can invoke the installed adapter and preserve
the existing task receipt and node routing. This first Linux candidate
supports exact allowlisted repository package installs and service restarts.
No arbitrary command, file write, package path, service definition, reboot,
credential access, or robot motion action is exposed.

Local root owns both adapter and policy. An administrator must deliberately
review the package origins and service definitions and approve each target:
package maintainer scripts and restarting privileged services are themselves
privileged effects. The default policy allows nothing. Do not authorize
services loading user-writable executables/configuration or controlling
physical equipment. The candidate rejects malformed or writable policies,
uses absolute executables, a fixed working directory and a minimal environment,
and records accepted and denied requests in the local auth journal.

Installation is intentionally not automatic: review and install the exact
tested immutable artifact under a root-owned directory, install the policy
under /etc/synrex, and use visudo to grant only the installed adapter to the
locally authorized account. Do not grant generic sudo, disable UAC, use
Docker as an authorization workaround, or create a network-facing root shell.
Revoke the narrow sudoers grant before removing the adapter and policy.

Gateway acceptance requires a real local administrator enrollment, a denied
unlisted operation and one explicitly approved reversible operation through
the actual Synrex path, with journal evidence and rollback/revocation
verification. Mocked tests are not privileged integration tests. Windows
requires its own independently tested local authorization adapter; this
Linux candidate is not a Windows implementation. Do not publish/promote
until the required real gateway acceptance and existing release gates pass.
