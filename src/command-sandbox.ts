import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, realpathSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";

export type CommandSandboxProfile = "none" | "bwrap-readonly" | "bwrap-workspace-write";
export interface CommandSandboxProbe { available: boolean; reason?: string; bwrapPath?: string }
export interface CommandSandboxEvidence {
  profile: CommandSandboxProfile; network: "none" | "host"; workspaceRoot: string;
  configDigest: string; sandboxed: boolean;
}
export class SandboxUnavailableError extends Error {
  readonly errorCode = "sandbox_unavailable";
  readonly retryable = false;
  constructor(message: string) { super(message); this.name = "SandboxUnavailableError"; }
}

export function probeCommandSandbox(profile: CommandSandboxProfile): CommandSandboxProbe {
  if (profile === "none") return { available: true };
  if (process.platform !== "linux") return { available: false, reason: "bwrap requires Linux" };
  const bwrapPath = (process.env.PATH ?? "").split(delimiter).filter(Boolean)
    .map(dir => resolve(dir, "bwrap")).find(file => {
      try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; }
    });
  if (!bwrapPath) return { available: false, reason: "bwrap executable not found" };
  const result = spawnSync(bwrapPath, ["--die-with-parent", "--unshare-pid", "--unshare-net", "--ro-bind", "/", "/", "--proc", "/proc", "--", "/bin/true"],
    { timeout: 5_000, encoding: "utf8", maxBuffer: 16_384 });
  return result.status === 0 ? { available: true, bwrapPath }
    : { available: false, bwrapPath, reason: `bwrap namespace probe failed: ${result.error?.message ?? result.stderr?.trim() ?? result.status}` };
}

export interface CommandSandboxOptions {
  command: string; args: string[]; workspaceRoot: string; cwd?: string;
  profile?: CommandSandboxProfile; network?: "none" | "host"; allowGitWrite?: boolean;
  env?: NodeJS.ProcessEnv;
  /** Test seams; production uses the real capability probe and platform. */
  probe?: (profile: CommandSandboxProfile) => CommandSandboxProbe;
  platform?: NodeJS.Platform;
}

export function prepareSandboxedCommand(options: CommandSandboxOptions) {
  const profile = options.profile ?? "none";
  const network = options.network ?? "none";
  const env = options.env ?? process.env;
  const cleanup = () => {}; // Private storage is namespace-owned tmpfs.
  const evidence = (workspaceRoot: string, sandboxed: boolean, config: unknown): CommandSandboxEvidence => ({
    profile, network, workspaceRoot, sandboxed,
    configDigest: createHash("sha256").update(JSON.stringify(config)).digest("hex"),
  });
  if (profile === "none") return { command: options.command, args: options.args, env, sandboxed: false,
    evidence: evidence(options.workspaceRoot, false, { profile }), cleanup };
  if (!["bwrap-readonly", "bwrap-workspace-write"].includes(profile)) throw new SandboxUnavailableError("Unknown sandbox profile");
  if ((options.platform ?? process.platform) !== "linux") throw new SandboxUnavailableError("bwrap requires Linux");
  try {
    const root = realpathSync(options.workspaceRoot);
    const cwd = realpathSync(options.cwd ?? root);
    const contains = (parent: string, child: string) => { const r = relative(parent, child); return r === "" || (!r.startsWith("..") && !isAbsolute(r)); };
    const homes = [...new Set([userInfo().homedir, homedir(), env.HOME].filter((v): v is string => Boolean(v)))].filter(existsSync).map(p => realpathSync(p));
    if (!statSync(root).isDirectory() || homes.some(home => contains(root, home)) || root === "/") throw new Error("Unsafe sandbox workspace root");
    if (!contains(root, cwd)) throw new Error("Sandbox cwd must be inside workspace");
    if (["/proc", "/dev", "/run"].some(p => contains(p, root))) throw new Error("Unsafe sandbox workspace mount");
    const probe = (options.probe ?? probeCommandSandbox)(profile);
    if (!probe.available || !probe.bwrapPath) throw new Error(probe.reason ?? "bwrap unavailable");
    const safeEnv: NodeJS.ProcessEnv = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp/synrex-home" };
    for (const key of ["LANG", "LC_ALL", "TERM", "TZ"]) if (env[key]) safeEnv[key] = env[key];
    const args = ["--die-with-parent", "--new-session", "--unshare-pid"];
    if (network === "none") args.push("--unshare-net");
    args.push("--ro-bind", "/", "/", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp");
    if (existsSync("/run")) args.push("--tmpfs", "/run");
    for (const home of homes) args.push("--tmpfs", home);
    const dockerSocket = env.DOCKER_HOST?.startsWith("unix://") ? env.DOCKER_HOST.slice(7) : undefined;
    args.push(profile === "bwrap-readonly" ? "--ro-bind" : "--bind", root, root);
    if (dockerSocket && existsSync(dockerSocket)) args.push("--ro-bind", "/dev/null", realpathSync(dockerSocket));
    const git = join(root, ".git");
    if (!options.allowGitWrite && existsSync(git)) {
      const canonicalGit = realpathSync(git);
      args.push("--ro-bind", canonicalGit, canonicalGit);
    }
    args.push("--dir", safeEnv.HOME!, "--clearenv");
    for (const [key, value] of Object.entries(safeEnv)) args.push("--setenv", key, value!);
    args.push("--chdir", cwd, "--", options.command, ...options.args);
    return { command: probe.bwrapPath, args, env: safeEnv, sandboxed: true,
      evidence: evidence(root, true, { profile, network, root, cwd, allowGitWrite: options.allowGitWrite ?? false, args, env: safeEnv }), cleanup };
  } catch (error) { throw new SandboxUnavailableError(error instanceof Error ? error.message : String(error)); }
}

/** Serialize the same plan for shell-only durable task transports. */
export function sandboxCommandLine(plan: ReturnType<typeof prepareSandboxedCommand>): string {
  const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
  return ["/usr/bin/env", "-i", ...Object.entries(plan.env).filter((e): e is [string, string] => e[1] !== undefined).map(([k, v]) => `${k}=${v}`), plan.command, ...plan.args].map(quote).join(" ");
}
