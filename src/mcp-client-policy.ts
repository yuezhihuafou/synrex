// This is a client-routing preference, not an identity/authentication mechanism.
// OAuth authenticates the caller; client names and user agents can be spoofed.
const CODEX_CLIENT_NAME = /(?:^|[^a-z0-9])(?:openai[ -]?)?codex(?:[^a-z0-9]|$)/i;

export function isCodexMcpClient(values: {
  registeredName?: string;
  userAgent?: string;
  initializeClientName?: string;
}): boolean {
  return [values.registeredName, values.userAgent, values.initializeClientName]
    .some((value) => typeof value === "string" && CODEX_CLIENT_NAME.test(value));
}

export const SYNREX_EXPLICIT_SELECTION_RULE =
  "In ordinary Chat, use Synrex normally for authorized tasks. In Codex or ChatGPT Work, " +
  "use official native tools for the current execution environment, not Synrex. " +
  "For another authorized Synrex network host, use Synrex when native tools cannot perform the operation there; " +
  "no separate Synrex opt-in is required. Do not guess the target host. ";
