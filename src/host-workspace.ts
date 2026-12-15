/** Host workspaces select existing owner grants; this is not an authorization
 * grant, filesystem bypass, privilege escalation, or command sandbox. */
export function selectAdvertisedHostRoot(roots: readonly string[], requested?: string): string {
  const available = [...new Set(roots.filter(root => root.trim().length > 0))];
  if (available.length === 0) throw new Error("No owner-authorized workspace roots are available on this node.");
  if (requested === undefined) return available[0]!;
  // Select the exact advertised value. The execution peer remains responsible
  // for validating the actual path; do not infer permission from a prefix.
  if (!available.includes(requested)) throw new Error("Requested host workspace root is not an owner-authorized advertised root.");
  return requested;
}

export function hostWorkspaceResult(workspaceId: string, root: string, allowedRoots: readonly string[]) {
  const instruction = "Host workspace: reuse the workspaceId for ordinary work in the selected owner-authorized root. Select another advertised root explicitly when needed. No additional file grants or system privileges are provided. Existing shell execution is not sandboxed; sensitive operations require the existing owner-controlled security boundary.";
  return {
    content: [{ type: "text" as const, text: `Host workspace opened at ${root}. ${instruction}` }],
    structuredContent: {
      workspaceId, root, mode: "checkout" as const, scope: "host" as const,
      allowedRoots: [...new Set(allowedRoots)], shellSandboxed: false as const, instruction,
    },
  };
}
