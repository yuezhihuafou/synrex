/** IDs are opaque. Links use only the configured server origin. */
export function workflowConsoleUrl(publicBaseUrl: string, id: string): string {
  const base = new URL(publicBaseUrl);
  if (!["http:", "https:"].includes(base.protocol) || base.username || base.password) {
    throw new Error("Invalid trusted Console base URL");
  }
  const key = /^wfr_[a-f0-9]{24}$/.test(id) ? "run" : /^cnc_[a-f0-9]{24}$/.test(id) ? "council" : undefined;
  if (!key) throw new Error("Invalid workflow or council ID");
  return `${base.origin}/console?${key}=${id}`;
}

export function parseWorkflowConsoleSelection(search: string): { id?: string; error?: string } {
  const params = new URLSearchParams(search);
  if (!params.has("run") && !params.has("council")) return {};
  const run = params.getAll("run"), council = params.getAll("council");
  if (run.length + council.length !== 1) return { error: "Invalid workflow link: select one run or council." };
  const id = run[0] ?? council[0]!;
  if (!(run.length ? /^wfr_[a-f0-9]{24}$/ : /^cnc_[a-f0-9]{24}$/).test(id)) return { error: "Invalid workflow or council ID." };
  return { id };
}
