import { homedir } from "node:os";
import { basename, dirname, join, isAbsolute, relative, resolve, sep } from "node:path";
import { realpathSync, readdirSync, existsSync, openSync, readSync, closeSync, statSync, fstatSync, constants } from "node:fs";

export class AccessDeniedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AccessDeniedError";
  }
}

function contained(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`));
}

export function canonicalizeAllowedRoots(allowedRoots: string[]): string[] {
  return [...new Set(allowedRoots.filter(Boolean).flatMap((root) => {
    try { const canonical = realpathSync(expandHomePath(root)); return statSync(canonical).isDirectory() ? [canonical] : []; }
    catch { return []; }
  }))].sort();
}

export function assertCanonicalAllowedPath(targetPath: string, allowedRoots: string[]): string {
  const roots = canonicalizeAllowedRoots(allowedRoots);
  const lexical = resolve(expandHomePath(targetPath));
  if (!targetPath || ![...roots, ...allowedRoots.filter(Boolean).map((r) => resolve(expandHomePath(r)))].some((root) => contained(lexical, root))) {
    throw new AccessDeniedError(`Path is outside allowed roots: ${targetPath}`);
  }
  const canonical = realpathSync(lexical);
  if (!roots.some((root) => contained(canonical, root))) throw new AccessDeniedError(`Path is outside allowed roots: ${targetPath}`);
  return canonical;
}

export interface WorkspaceBrowseEntry {
  path: string; name: string; root: string; relativePath: string; depth: number;
  isGitRepo: boolean; isRos2Pkg: boolean; hasChildren: boolean;
}
export interface WorkspaceBrowseResult {
  roots: string[]; currentRoot: string | null; parentPath: string | null;
  entries: WorkspaceBrowseEntry[]; truncated: boolean;
}

export function browseAllowedWorkspaces(options: { allowedRoots: string[]; root?: string; depth?: number; query?: string; maxEntries?: number; timeoutMs?: number }): WorkspaceBrowseResult {
  const roots = canonicalizeAllowedRoots(options.allowedRoots);
  const currentRoot = options.root === undefined ? null : assertCanonicalAllowedPath(options.root, options.allowedRoots);
  if (currentRoot && !statSync(currentRoot).isDirectory()) throw new Error("Browse root must be a directory.");
  const clamp = (value: number | undefined, fallback: number, max: number) => Number.isFinite(value) ? Math.max(1, Math.min(max, Math.trunc(value!))) : fallback;
  const depth = clamp(options.depth, 2, 2), limit = clamp(options.maxEntries, 120, 160);
  const deadline = Date.now() + clamp(options.timeoutMs, 1200, 1500);
  const parent = currentRoot ? dirname(currentRoot) : null;
  const result: WorkspaceBrowseResult = { roots, currentRoot, parentPath: parent && parent !== currentRoot && roots.some((r) => contained(parent, r)) ? parent : null, entries: [], truncated: false };
  const noisy = new Set(["node_modules", "dist", "dist-console", "dist-console-server", "build", "target", "venv", "__pycache__", "coverage"]);
  const query = options.query?.toLowerCase() ?? "";
  const seen = new Set<string>();
  const visit = (dir: string, root: string, level: number): void => {
    if (seen.has(dir) || result.truncated) return;
    if (Date.now() >= deadline) { result.truncated = true; return; }
    seen.add(dir);
    let children: string[];
    try { children = readdirSync(dir, { withFileTypes: true }).filter((d) => !d.isSymbolicLink() && d.isDirectory() && !d.name.startsWith(".") && !noisy.has(d.name)).map((d) => d.name).sort(); }
    catch { return; }
    const name = basename(dir), relativePath = relative(root, dir);
    if ([name, relativePath, dir].some((v) => v.toLowerCase().includes(query))) {
      if (result.entries.length >= limit) { result.truncated = true; return; }
      let isRos2Pkg = false;
      if (existsSync(join(dir, "package.xml"))) {
        let fd: number | undefined;
        try {
          fd = openSync(join(dir, "package.xml"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
          if (fstatSync(fd).isFile()) {
            const b = Buffer.alloc(4096);
            isRos2Pkg = b.subarray(0, readSync(fd, b, 0, b.length, 0)).toString().includes("<package");
          }
        }
        catch { /* unreadable metadata */ } finally { if (fd !== undefined) closeSync(fd); }
      }
      result.entries.push({ path: dir, name, root, relativePath, depth: level, isGitRepo: existsSync(join(dir, ".git")), isRos2Pkg, hasChildren: children.length > 0 });
    }
    if (level < depth) for (const child of children) visit(join(dir, child), root, level + 1);
  };
  for (const start of currentRoot ? [currentRoot] : roots) visit(start, roots.find((r) => contained(start, r))!, 0);
  const priority = (e: WorkspaceBrowseEntry) => roots.includes(e.path) ? 0 : e.isGitRepo ? 1 : e.isRos2Pkg ? 2 : 3;
  result.entries.sort((a, b) => priority(a) - priority(b) || a.path.localeCompare(b.path));
  return result;
}

export function expandHomePath(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return resolve(homedir(), path.slice(2));
  }

  return path;
}

export function isPathInsideRoot(path: string, root: string): boolean {
  const resolvedPath = resolve(expandHomePath(path));
  const resolvedRoot = resolve(expandHomePath(root));
  const relationship = relative(resolvedRoot, resolvedPath);

  return (
    relationship === "" ||
    (!isAbsolute(relationship) &&
      !relationship.startsWith("..") &&
      relationship !== ".." &&
      !relationship.includes(`..${sep}`))
  );
}

export function assertAllowedPath(path: string, allowedRoots: string[]): string {
  const resolvedPath = resolve(expandHomePath(path));
  if (allowedRoots.some((root) => isPathInsideRoot(resolvedPath, root))) {
    return resolvedPath;
  }

  throw new AccessDeniedError(`Path is outside allowed roots: ${path}`);
}

export function resolveAllowedPath(inputPath: string, cwd: string, allowedRoots: string[]): string {
  const absolutePath = resolve(cwd, inputPath);
  return assertAllowedPath(absolutePath, allowedRoots);
}
