import { accessSync, constants, existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, resolve } from "node:path";
import {
  LOCAL_AGENT_PROVIDERS,
  type LocalAgentProvider,
} from "./local-agent-profiles.js";
import type { SubagentsConfig } from "./local-agent-config.js";

/** Offline hints only: file presence never proves that credentials are valid. */
export function preflightLocalAgentTarget(target: string, config: SubagentsConfig, env: NodeJS.ProcessEnv = process.env) {
  const entry = config.providers.find(p => p.id === target);
  const enabled = config.enabled && entry?.enabled === true;
  const availability = checkLocalAgentProviderAvailability(target, env, config);
  const home = env.HOME ?? homedir();
  const authFiles = target === "codex" ? [resolve(env.CODEX_HOME ?? resolve(home, ".codex"), "auth.json")]
    : target === "claude" ? [resolve(env.CLAUDE_CONFIG_DIR ?? resolve(home, ".claude"), ".credentials.json")] : [];
  const authState: "present" | "missing" | "unknown" = authFiles.length === 0 ? "unknown"
    : authFiles.some(file => existsSync(file)) ? "present" : "missing";
  return { ...availability, enabled, available: enabled && availability.available, authState,
    reason: !enabled ? "Provider disabled or target unresolved" : availability.reason,
    errorCode: !enabled ? "fatal" as const : !availability.available ? "missing_cli" as const : undefined,
    retryable: false, note: "Offline preflight only; authentication validity and protocol compatibility are checked on use." };
}

export interface LocalAgentProviderAvailability {
  name: LocalAgentProvider;
  available: boolean;
  reason?: string;
  note?: string;
}

export function getLocalAgentProviderAvailabilitySnapshot(
  env: NodeJS.ProcessEnv = process.env,
  config?: SubagentsConfig,
): LocalAgentProviderAvailability[] {
  const providers = new Set([...LOCAL_AGENT_PROVIDERS, ...(config?.providers.map((entry) => entry.id) ?? [])]);
  return [...providers].map((provider) => checkLocalAgentProviderAvailability(provider, env, config));
}

function checkLocalAgentProviderAvailability(
  provider: LocalAgentProvider,
  env: NodeJS.ProcessEnv = process.env,
  config?: SubagentsConfig,
): LocalAgentProviderAvailability {
  const cli = config?.providers.find((entry) => entry.id === provider)?.cli;
  if (cli) return commandAvailability(provider, cli.command, env);
  switch (provider) {
    case "codex":
      return codexAvailability(env);
    case "claude":
      return packageAvailability(provider, "@anthropic-ai/claude-agent-sdk");
    case "opencode":
      return packageAvailability(provider, "@opencode-ai/sdk/v2");
    case "pi":
      return packageAvailability(provider, "@earendil-works/pi-coding-agent");
    case "cursor":
      return commandAvailability(provider, env.CURSOR_COMMAND ?? "cursor-agent", env);
    case "copilot":
      return commandAvailability(provider, env.COPILOT_COMMAND ?? "copilot", env);
    case "grok":
      return commandAvailability(provider, env.GROK_COMMAND ?? "grok", env);
    case "antigravity":
      return commandAvailability(provider, env.ANTIGRAVITY_COMMAND ?? "agy", env);
    default:
      return { name: provider, available: false, reason: "Unknown CLI provider" };
  }
}

export function assertLocalAgentProviderAvailable(
  provider: LocalAgentProvider,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const availability = checkLocalAgentProviderAvailability(provider, env);
  if (availability.available) return;
  throw new Error(
    `${provider} provider is not available: ${availability.reason ?? "provider preflight failed"}`,
  );
}

function packageAvailability(
  provider: LocalAgentProvider,
  packageName: string,
): LocalAgentProviderAvailability {
  try {
    import.meta.resolve(packageName);
    return { name: provider, available: true };
  } catch {
    return {
      name: provider,
      available: false,
      reason: `${packageName} package not found`,
    };
  }
}

function codexAvailability(env: NodeJS.ProcessEnv): LocalAgentProviderAvailability {
  const availability = commandAvailability("codex", env.CODEX_COMMAND ?? "codex", env);
  return availability.available
    ? {
        ...availability,
        note: "executable found; runtime/network health is checked on use",
      }
    : availability;
}

function commandAvailability(
  provider: LocalAgentProvider,
  command: string,
  env: NodeJS.ProcessEnv,
): LocalAgentProviderAvailability {
  if (resolveCommand(command, env)) return { name: provider, available: true };
  return {
    name: provider,
    available: false,
    reason: `${command} executable not found`,
  };
}

function resolveCommand(command: string, env: NodeJS.ProcessEnv): string | undefined {
  if (command.includes("/") || command.includes("\\")) {
    return executableExists(command) ? command : undefined;
  }
  const path = env.PATH;
  if (!path) return undefined;
  const extensions = process.platform === "win32"
    ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""];
  for (const directory of path.split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const candidate = resolve(directory, `${command}${extension}`);
      if (executableExists(candidate)) return candidate;
    }
  }
  return undefined;
}

function executableExists(command: string): boolean {
  const mode = process.platform === "win32" ? constants.F_OK : constants.X_OK;
  try {
    accessSync(command, mode);
    return true;
  } catch {
    return false;
  }
}
