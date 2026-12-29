import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * Optional Linux administrator-owned policy. No MCP or Console tool writes it.
 * It grants only workspace entry, never OS privilege or a kernel sandbox.
 * Invalid, absent, expired, or untrusted policy contributes no roots.
 */
const POLICY_PATH = "/etc/synrex/workspace-root-leases.json";
const MAX_BYTES = 64 * 1024;
const MAX_LEASE_MS = 24 * 60 * 60 * 1000;

type Ownership = { uid: number; mode: number };
export function isTrustedOwnerPolicyMetadata(file: Ownership): boolean {
  return file.uid === 0 && (file.mode & 0o022) === 0;
}

export interface OwnerLeaseContext {
  nodeAlias: string;
  uid: number;
  home: string;
  now: number;
}
type RootDirectory = (path: string) => string | undefined;
function canonicalDirectory(path: string): string | undefined {
  try {
    const canonical = realpathSync(path);
    return statSync(canonical).isDirectory() ? canonical : undefined;
  } catch {
    return undefined;
  }
}

/** Pure policy interpretation. The production reader supplies a trusted file and real filesystem. */
export function evaluateOwnerRootLeases(
  raw: unknown, context: OwnerLeaseContext, directory: RootDirectory = canonicalDirectory,
): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Number.isInteger(context.uid) || context.uid <= 0 || !Number.isFinite(context.now)) return [];
  const data = raw as Record<string, unknown>;
  if (data.version !== 1 || data.nodeAlias !== context.nodeAlias || data.uid !== context.uid ||
      !Array.isArray(data.leases) || data.leases.length > 64) return [];
  const home = directory(context.home);
  if (!home) return [];
  const result = new Set<string>();
  for (const item of data.leases) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return [];
    const lease = item as Record<string, unknown>;
    if (typeof lease.root !== "string" || typeof lease.issuedAt !== "string" || typeof lease.expiresAt !== "string") return [];
    const issued = Date.parse(lease.issuedAt), expires = Date.parse(lease.expiresAt);
    if (!Number.isFinite(issued) || !Number.isFinite(expires) || expires <= issued ||
        expires - issued > MAX_LEASE_MS || !isAbsolute(lease.root) || resolve(lease.root) !== lease.root) return [];
    if (issued > context.now || expires <= context.now) continue;
    const actual = directory(lease.root);
    if (actual !== lease.root) return []; // No symlink alias or nonexistent directory.
    const inside = relative(home, actual);
    // No home-wide, system-root, or sibling grants. Sensitive app data still requires owner review.
    if (!inside || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) return [];
    const components = inside.split(sep);
    const top = components[0];
    if ([".ssh", ".gnupg", ".devspace", ".codex", ".config", ".aws", ".kube", ".pki"].includes(top ?? "") ||
        (top === ".local" && components.length < 3)) return [];
    result.add(actual);
  }
  return [...result].sort();
}

/** Fixed path and trusted parents; no env-controlled filename, symlink, or writable manifest. */
export function readOwnerRootLeases(nodeAlias: string | null): string[] {
  if (process.platform !== "linux" || !nodeAlias || !process.getuid || process.getuid() === 0) return [];
  let fd: number | undefined;
  try {
    for (const parent of ["/", "/etc", "/etc/synrex"]) {
      const stat = lstatSync(parent);
      if (!stat.isDirectory() || !isTrustedOwnerPolicyMetadata(stat)) return [];
    }
    fd = openSync(POLICY_PATH, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || !isTrustedOwnerPolicyMetadata(stat) || stat.nlink !== 1 ||
        stat.size < 1 || stat.size > MAX_BYTES) return [];
    const bytes = readFileSync(fd);
    if (bytes.length > MAX_BYTES) return [];
    return evaluateOwnerRootLeases(JSON.parse(bytes.toString("utf8")), {
      nodeAlias, uid: process.getuid(), home: homedir(), now: Date.now(),
    });
  } catch {
    return [];
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
