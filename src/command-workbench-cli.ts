import { accessSync, constants } from "node:fs";
import { randomBytes } from "node:crypto";
import { delimiter, isAbsolute, relative, resolve } from "node:path";
import type { ServerConfig } from "./config.js";
import { createLocalAgentDrivers } from "./local-agent-adapters.js";
import { getLocalAgentProviderAvailabilitySnapshot } from "./local-agent-availability.js";
import type { LocalAgentDriver } from "./local-agent-runtime.js";
import type {
  CommandCliProviderInfo,
  CommandCliRunInput,
  CommandCliRunResult,
  CommandCliRunner,
} from "./command-workbench-llm.js";

const CLI_LABELS: Record<string, string> = {
  codex: "Codex CLI",
  claude: "Claude Code",
  antigravity: "Antigravity (agy)",
  opencode: "OpenCode",
  pi: "Pi Agent",
  cursor: "Cursor Agent",
  copilot: "GitHub Copilot",
  grok: "Grok CLI",
};

const PREFERRED_ORDER = ["codex", "claude", "antigravity", "opencode", "pi", "cursor", "copilot", "grok"];

function hasExecutable(command: string, env: NodeJS.ProcessEnv): boolean {
  const check = (candidate: string) => {
    try {
      accessSync(candidate, process.platform === "win32" ? constants.F_OK : constants.X_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (command.includes("/") || command.includes("\\")) return check(command);
  const pathEnv = env.PATH;
  if (!pathEnv) return false;
  const exts = process.platform === "win32"
    ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)]
    : [""];
  for (const dir of pathEnv.split(delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      if (check(resolve(dir, `${command}${ext}`))) return true;
    }
  }
  return false;
}

function isWithinAllowedRoots(candidate: string, allowedRoots: string[]): boolean {
  const resolved = resolve(candidate);
  return allowedRoots.some((root) => {
    const resolvedRoot = resolve(root);
    const rel = relative(resolvedRoot, resolved);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
  });
}

export function createCommandCliRunner(
  config: ServerConfig,
  env: NodeJS.ProcessEnv = process.env,
): CommandCliRunner {
  const drivers: LocalAgentDriver[] = createLocalAgentDrivers({
    env,
    subagents: config.subagents,
    stateDir: config.stateDir,
  });
  const driverMap = new Map<string, LocalAgentDriver>(
    drivers.map((driver) => [driver.provider, driver]),
  );

  const allowedRoots = config.allowedRoots.length > 0 ? config.allowedRoots : [process.cwd()];

  function listProviders(): CommandCliProviderInfo[] {
    const snap = getLocalAgentProviderAvailabilitySnapshot(env, config.subagents);
    const configuredDefaults = new Map<string, string | undefined>(
      config.subagents.providers.map((entry) => [entry.id, entry.model]),
    );
    const list: CommandCliProviderInfo[] = snap
      .filter((item) => driverMap.has(item.name))
      .map((item) => {
        // For Claude, require the local claude executable as well as the SDK so
        // keyless subscription runs actually have a logged-in CLI binary.
        let available = item.available;
        let reason = item.reason;
        if (item.name === "claude" && available && !hasExecutable(env.CLAUDE_COMMAND ?? "claude", env)) {
          available = false;
          reason = "claude CLI binary not found on PATH";
        }
        if (item.name === "opencode" && available && !hasExecutable("opencode", env)) {
          available = false;
          reason = "opencode CLI binary not found on PATH";
        }
        if (item.name === "pi" && available && !hasExecutable("pi", env)) {
          available = false;
          reason = "pi CLI binary not found on PATH";
        }
        return {
          id: item.name,
          label: CLI_LABELS[item.name] ?? item.name,
          available,
          defaultModel: configuredDefaults.get(item.name),
          reason,
        };
      });
    return list.sort((a, b) => {
      if (a.available !== b.available) return a.available ? -1 : 1;
      const ai = PREFERRED_ORDER.indexOf(a.id);
      const bi = PREFERRED_ORDER.indexOf(b.id);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });
  }

  function defaultWorkspaceRoot(): string {
    return allowedRoots[0]!;
  }

  async function run(input: CommandCliRunInput): Promise<CommandCliRunResult> {
    if (input.signal?.aborted) {
      throw new Error("Turn cancelled by operator.");
    }
    const driver = driverMap.get(input.cliId);
    if (!driver) {
      throw new Error(`Unknown local CLI provider "${input.cliId}".`);
    }
    const providerInfo = listProviders().find((p) => p.id === input.cliId);
    if (providerInfo && !providerInfo.available) {
      throw new Error(`${providerInfo.label} is not available on this host: ${providerInfo.reason ?? "not installed"}`);
    }

    const workspaceRoot = input.workspaceRoot?.trim()
      ? resolve(input.workspaceRoot.trim())
      : defaultWorkspaceRoot();
    if (!isWithinAllowedRoots(workspaceRoot, allowedRoots)) {
      throw new Error(`Workspace path "${workspaceRoot}" is outside configured allowedRoots.`);
    }

    const effectiveModel = input.model?.trim() || providerInfo?.defaultModel;
    const context = {
      agentId: `wb_${randomBytes(6).toString("hex")}`,
      provider: driver.provider,
      workspaceRoot,
      providerSessionId: input.cliSessionId,
      writeMode: "allowed" as const,
      model: effectiveModel,
      agentDir: config.agentDir,
    };

    const created = await driver.createRuntime(context);
    if (created.isErr()) {
      throw new Error(created.error.message || `Failed to start ${driver.provider} CLI runtime.`);
    }
    const runtime = created.value;
    const onAbort = () => {
      void runtime.close().catch(() => {});
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      const outcome = await runtime.run(
        {
          prompt: input.prompt,
          workspaceRoot,
          providerSessionId: input.cliSessionId,
          writeMode: "allowed",
          model: effectiveModel,
          modelOverrideRequested: Boolean(input.model?.trim()),
        },
        {
          onSessionId: (sid) => {
            if (sid) input.onSessionId?.(sid);
          },
          onEvent: (ev) => {
            if (ev.label) input.onProgress?.(ev.label);
          },
        },
      );
      if (input.signal?.aborted) {
        throw new Error("Turn cancelled by operator.");
      }
      if (outcome.isErr()) {
        throw new Error(outcome.error.message || `${driver.provider} CLI run failed.`);
      }
      const value = outcome.value;
      return {
        text: value.finalResponse?.trim() || "(Completed with no text response.)",
        cliSessionId: value.providerSessionId ?? input.cliSessionId ?? null,
        usage: value.usage as Record<string, unknown> | undefined,
      };
    } finally {
      input.signal?.removeEventListener("abort", onAbort);
      await runtime.close().catch(() => {});
    }
  }

  return {
    listProviders,
    defaultWorkspaceRoot,
    allowedRoots: () => [...allowedRoots],
    run,
  };
}
