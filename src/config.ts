import { resolve } from "node:path";
import type { ClusterRole } from "./multinode/topology.js";
import type { DevspaceConfig, McpConfig, NotificationsConfig, ToolMode } from "./config-schema.js";
import { expandHomePath } from "./roots.js";
import { readOwnerRootLeases } from "./owner-root-leases.js";
import type { LoggingConfig } from "./logger.js";
import type { OAuthConfig } from "./oauth-provider.js";
import { devspaceAgentsDir, devspaceSkillsDir, loadDevspaceFiles } from "./user-config.js";
import type { SubagentsConfig } from "./local-agent-config.js";

export type { ToolMode } from "./config-schema.js";

export interface ServerConfig {
  workflows?: DevspaceConfig["workflows"];
  configDir: string;
  allowCodexMcpClients: boolean;
  host: string;
  port: number;
  oauth: OAuthConfig;
  allowedRoots: string[];
  allowedHosts: string[];
  publicBaseUrl: string;
  node: {
    alias: string | null;
    labels: Record<string, string>;
  };
  cluster: {
    role: ClusterRole;
    gatewayUrl: string | null;
    gatewayFallbackUrl: string | null;
    requestTimeoutMs: number;
    pollWaitMs: number;
    heartbeatMs: number;
    suspectAfterMs: number;
    offlineAfterMs: number;
    placementRules: Array<{
      id: string;
      pathPrefix: string;
      mode: "require" | "prefer";
      node?: string;
      labels: Record<string, string>;
    }>;
    projectBindings: Array<{ project: string; node: string; pathPrefix: string }>;
    joinToken?: string;
    nodeToken?: string;
  };
  toolMode: ToolMode;
  mcp: McpConfig;
  notifications?: NotificationsConfig & { authHeader?: string };
  taskContinuity?: { enabled: boolean };
  uiEnabled: boolean;
  stateDir: string;
  metadataRetentionDays: number;
  worktreeRoot: string;
  artifactsEnabled: boolean;
  artifactMaxFileBytes: number;
  skillsEnabled: boolean;
  skillPaths: string[];
  devspaceSkillsDir: string;
  devspaceAgentsDir: string;
  subagents: SubagentsConfig;
  agentDir: string;
  logging: LoggingConfig;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const files = loadDevspaceFiles(env);
  const stored = files.config;
  const host = stored.server.host;
  const port = stored.server.port;
  const publicBaseUrl = parsePublicBaseUrl(
    stored.server.publicBaseUrl ?? localPublicBaseUrl(host, port),
  );
  const derivedAllowedHosts = [
    "localhost",
    "127.0.0.1",
    "::1",
    host,
    new URL(publicBaseUrl).hostname,
    ...stored.server.allowedHosts,
  ];

  const config: ServerConfig = {
    configDir: files.dir,
    // Authenticated Codex/Work clients can access remote Synrex nodes.
    // Owners can still explicitly disable direct Codex clients with 0.
    allowCodexMcpClients: env.DEVSPACE_ALLOW_CODEX_MCP_CLIENTS === undefined || env.DEVSPACE_ALLOW_CODEX_MCP_CLIENTS === "1",
    host,
    port,
    oauth: {
      ownerToken: parseRequiredSecret(
        env.DEVSPACE_OAUTH_OWNER_TOKEN ?? files.auth.ownerToken,
      ),
      accessTokenTtlSeconds: stored.oauth.accessTokenTtlSeconds,
      refreshTokenTtlSeconds: stored.oauth.refreshTokenTtlSeconds,
      scopes: stored.oauth.scopes,
      allowedResourceUrls: stored.oauth.allowedResourceUrls,
      allowedRedirectHosts: stored.oauth.allowedRedirectHosts,
    },
    allowedRoots: normalizePaths(stored.workspaces.allowedRoots, [process.cwd()]),
    allowedHosts: normalizeAllowedHosts(derivedAllowedHosts),
    publicBaseUrl,
    workflows: stored.workflows,
    node: stored.node,
    cluster: {
      ...stored.cluster,
      joinToken: env.DEVSPACE_NODE_JOIN_TOKEN ?? files.auth.nodeJoinToken,
      nodeToken: env.DEVSPACE_NODE_TOKEN ?? files.auth.nodeToken,
    },
    toolMode: stored.tools.mode,
    mcp: stored.mcp,
    notifications: {
      ...stored.notifications,
      enabled: stored.notifications.enabled || Boolean(env.SYNREX_NOTIFY_WEBHOOK_URL?.trim()),
      webhookUrl: env.SYNREX_NOTIFY_WEBHOOK_URL?.trim() || stored.notifications.webhookUrl,
      authHeader: env.SYNREX_NOTIFY_AUTH_HEADER?.trim() || undefined,
    },
    taskContinuity: stored.taskContinuity,
    uiEnabled: stored.ui.enabled,
    stateDir: normalizePath(stored.storage.stateDir),
    metadataRetentionDays: stored.storage.metadataRetentionDays,
    worktreeRoot: normalizePath(stored.workspaces.worktreeRoot),
    artifactsEnabled: stored.artifacts.enabled,
    artifactMaxFileBytes: stored.artifacts.maxFileBytes,
    skillsEnabled: stored.skills.enabled,
    skillPaths: stored.skills.paths,
    devspaceSkillsDir: devspaceSkillsDir(env),
    devspaceAgentsDir: devspaceAgentsDir(env),
    subagents: stored.subagents,
    agentDir: normalizePath(stored.skills.agentDir),
    logging: {
      ...stored.logging,
      trustProxy: stored.server.trustProxy,
    },
  };
  // Explicit opt-in at service startup. The policy itself is separately owned
  // by the Linux administrator, and is never writable through an MCP tool.
  if (env.SYNREX_ENABLE_OWNER_ROOT_LEASES === "1") {
    const configured = [...config.allowedRoots];
    const nodeAlias = config.node.alias;
    Object.defineProperty(config, "allowedRoots", {
      enumerable: true,
      configurable: false,
      get: () => [...new Set([...configured, ...readOwnerRootLeases(nodeAlias)])],
    });
  }
  return config;
}

function normalizePaths(paths: string[], fallback: string[] = []): string[] {
  return (paths.length > 0 ? paths : fallback).map(normalizePath);
}

function normalizePath(path: string): string {
  return resolve(expandHomePath(path));
}

function normalizeAllowedHosts(hosts: string[]): string[] {
  if (hosts.includes("*")) return ["*"];
  return Array.from(new Set(hosts.map((host) => host.trim()).filter(Boolean)));
}

function parseRequiredSecret(value: string | undefined): string {
  const secret = value?.trim();
  if (!secret) {
    throw new Error("OAuth owner token is required. Run: devspace init");
  }
  if (secret.length < 8) {
    throw new Error("OAuth owner token must be at least 8 characters long.");
  }
  return secret;
}

function parsePublicBaseUrl(value: string): string {
  const parsed = new URL(value);
  parsed.hash = "";
  parsed.search = "";
  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  return parsed.toString().replace(/\/$/, "");
}

function localPublicBaseUrl(host: string, port: number): string {
  const publicHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  const formattedHost = publicHost.includes(":") && !publicHost.startsWith("[")
    ? `[${publicHost}]`
    : publicHost;
  return `http://${formattedHost}:${port}`;
}
