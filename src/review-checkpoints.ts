import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { git, getGitEligibility, safeWorkspaceRefSegment } from "./git.js";

export type ReviewSince = "last_shown" | "workspace_open";

export interface ReviewSummary {
  files: number;
  additions: number;
  removals: number;
}

export interface ReviewFile {
  path: string;
  previousPath?: string;
  type: "change" | "rename-pure" | "rename-changed" | "new" | "deleted";
  additions: number;
  removals: number;
}

export interface ReviewChangesResult {
  reviewRef: string;
  result: string;
  summary: ReviewSummary;
  files: ReviewFile[];
  patch: string;
}

export type ReviewAvailability =
  | { available: true; note?: string }
  | { available: false; reason: string };

interface WorkspaceReviewState {
  root: string;
  gitRoot?: string;
  openRef: string;
  baselineRef: string;
  openRefAvailable: boolean;
  baselineRefAvailable: boolean;
  diagnostic?: string;
  scopeNote?: string;
}

export interface ReviewCheckpointManager {
  initializeWorkspace(input: { workspaceId: string; root: string }): Promise<ReviewAvailability>;
  reviewChanges(input: {
    workspaceId: string;
    root: string;
    since?: ReviewSince;
    markReviewed?: boolean;
  }): Promise<ReviewChangesResult>;
  reviewByRef(input: {
    workspaceId: string;
    root: string;
    reviewRef: string;
  }): Promise<ReviewChangesResult>;
}

const REVIEW_REF_PREFIX = "refs/devspace/review";
const EXCLUDED_REPOSITORIES_TRAILER = "Synrex-Excluded-Unborn-Repositories: ";

export async function deleteWorkspaceReviewRefs(root: string, workspaceId: string): Promise<void> {
  const eligibility = await getGitEligibility(root);
  if (!eligibility.ok || !eligibility.gitRoot) return;
  const prefix = `${REVIEW_REF_PREFIX}/${safeWorkspaceRefSegment(workspaceId)}/`;
  const refs = (await git(eligibility.gitRoot, ["for-each-ref", "--format=%(refname)", prefix])).stdout.trim();
  await Promise.all(refs.split("\n").filter((ref) => ref.startsWith(prefix))
    .map((ref) => git(eligibility.gitRoot!, ["update-ref", "-d", ref])));
}

export function createReviewCheckpointManager(): ReviewCheckpointManager {
  const states = new Map<string, WorkspaceReviewState>();
  const initializations = new Map<string, Promise<void>>();

  return {
    async initializeWorkspace({ workspaceId, root }) {
      const existingState = states.get(workspaceId);
      assertWorkspaceRoot(existingState, workspaceId, root);
      if (existingState?.root === root && existingState.gitRoot !== undefined) {
        return reviewAvailability(existingState);
      }

      const pending = initializations.get(workspaceId);
      if (pending) {
        await pending;
        const initializedState = states.get(workspaceId);
        assertWorkspaceRoot(initializedState, workspaceId, root);
        return reviewAvailability(initializedState);
      }

      const initialize = initializeWorkspaceState(states, workspaceId, root);
      initializations.set(workspaceId, initialize);
      try {
        await initialize;
      } finally {
        if (initializations.get(workspaceId) === initialize) {
          initializations.delete(workspaceId);
        }
      }
      return reviewAvailability(states.get(workspaceId));
    },

    async reviewChanges({ workspaceId, root, since = "last_shown", markReviewed = true }) {
      let state = states.get(workspaceId);
      assertWorkspaceRoot(state, workspaceId, root);
      if (!isReadyState(state)) {
        await this.initializeWorkspace({ workspaceId, root });
        state = states.get(workspaceId);
      }
      assertWorkspaceRoot(state, workspaceId, root);

      if (!state?.gitRoot) {
        throw new Error(state?.diagnostic ?? "show_changes requires a Git workspace in this version.");
      }

      let effectiveSince = since;
      let usedWorkspaceOpenFallback = false;
      if (since === "last_shown" && !state.baselineRefAvailable) {
        if (!state.openRefAvailable) {
          throw new Error("Review checkpoints are missing; show_changes cannot reconstruct that history safely.");
        }
        effectiveSince = "workspace_open";
        usedWorkspaceOpenFallback = true;
      } else if (since === "workspace_open" && !state.openRefAvailable) {
        throw new Error(
          "The workspace-open review checkpoint is missing; show_changes cannot reconstruct that history safely.",
        );
      }

      const baselineRef = effectiveSince === "workspace_open" ? state.openRef : state.baselineRef;
      const baseline = (await git(state.gitRoot, ["rev-parse", "--verify", `${baselineRef}^{commit}`])).stdout.trim();
      const snapshot = await createWorkingTreeSnapshot(state.gitRoot, baseline, root);
      const current = snapshot.commit;
      const review = await readReviewBetween(state.gitRoot, baseline, current, root);
      state.scopeNote = snapshotScopeNote(snapshot.excludedRepositories);

      if (markReviewed) {
        await git(state.gitRoot, ["update-ref", state.baselineRef, current]);
        state.baselineRefAvailable = true;
      } else {
        // Keep returned snapshots reachable even when validation prevents
        // advancing the accepted baseline. Retention removes this namespace.
        await git(state.gitRoot, ["update-ref", retainedReviewRef(workspaceId, current), current]);
      }

      const fallbackNote = usedWorkspaceOpenFallback
        ? ` The last-shown checkpoint was missing, so changes were compared from workspace open${markReviewed ? " and the baseline was re-established" : ""}.`
        : "";
      return {
        reviewRef: current,
        result: `${
          review.summary.files === 0
            ? `No changes since ${effectiveSince === "workspace_open" ? "workspace open" : "last shown changes"}.`
            : formatChangedFiles(review.summary)
        }${fallbackNote}${state.scopeNote ? ` ${state.scopeNote}` : ""}`,
        ...review,
      };
    },

    async reviewByRef({ workspaceId, root, reviewRef }) {
      let state = states.get(workspaceId);
      assertWorkspaceRoot(state, workspaceId, root);
      if (!isReadyState(state)) {
        await this.initializeWorkspace({ workspaceId, root });
        state = states.get(workspaceId);
      }
      assertWorkspaceRoot(state, workspaceId, root);

      if (!state?.gitRoot) {
        throw new Error(state?.diagnostic ?? "show_changes requires a Git workspace in this version.");
      }

      const [openCommit, baselineCommit, reviewCommit] = await Promise.all([
        commitForRef(state.gitRoot, state.openRef),
        commitForRef(state.gitRoot, state.baselineRef),
        resolveReviewCommitOrUndefined(state.gitRoot, reviewRef),
      ]);
      if (
        !openCommit
        || !reviewCommit
        || reviewCommit === openCommit
      ) {
        throw new Error(`Unknown review reference for workspace ${workspaceId}: ${reviewRef}`);
      }

      const [isAfterOpen, isBeforeBaseline, retainedCommit] = await Promise.all([
        isAncestor(state.gitRoot, openCommit, reviewCommit),
        baselineCommit ? isAncestor(state.gitRoot, reviewCommit, baselineCommit) : false,
        commitForRef(state.gitRoot, retainedReviewRef(workspaceId, reviewCommit)),
      ]);
      if (!isAfterOpen || (!isBeforeBaseline && retainedCommit !== reviewCommit)) {
        throw new Error(`Unknown review reference for workspace ${workspaceId}: ${reviewRef}`);
      }

      return readReviewCommit(state.gitRoot, reviewCommit, root);
    },
  };
}

export async function readReviewRef(root: string, reviewRef: string): Promise<ReviewChangesResult> {
  const eligibility = await getGitEligibility(root);
  if (!eligibility.ok || !eligibility.gitRoot) {
    throw new Error(eligibility.message ?? "show-changes requires a Git workspace.");
  }

  const commit = await resolveReviewCommit(eligibility.gitRoot, reviewRef);
  if (!await isKnownReviewCommit(eligibility.gitRoot, commit)) {
    throw new Error(`Unknown Synrex review reference: ${reviewRef}`);
  }
  return readReviewCommit(eligibility.gitRoot, commit, root);
}

function assertWorkspaceRoot(
  state: WorkspaceReviewState | undefined,
  workspaceId: string,
  root: string,
): void {
  if (state && state.root !== root) {
    throw new Error(`Review checkpoint workspace root mismatch for ${workspaceId}.`);
  }
}

async function initializeWorkspaceState(
  states: Map<string, WorkspaceReviewState>,
  workspaceId: string,
  root: string,
): Promise<void> {
  const refs = reviewRefs(workspaceId);
  const state: WorkspaceReviewState = {
    root,
    ...refs,
    openRefAvailable: false,
    baselineRefAvailable: false,
  };

  try {
    const eligibility = await getGitEligibility(root);
    if (!eligibility.ok || !eligibility.gitRoot) {
      state.diagnostic = eligibility.message ?? "show_changes requires a Git workspace in this version.";
      return;
    }

    const [openCommit, baselineCommit] = await Promise.all([
      commitForRef(eligibility.gitRoot, state.openRef),
      commitForRef(eligibility.gitRoot, state.baselineRef),
    ]);

    if (!openCommit && !baselineCommit) {
      const head = (await git(eligibility.gitRoot, ["rev-parse", "--verify", "HEAD^{commit}"])).stdout.trim();
      const initial = await createWorkingTreeSnapshot(eligibility.gitRoot, head, root);
      await git(eligibility.gitRoot, ["update-ref", state.openRef, initial.commit]);
      await git(eligibility.gitRoot, ["update-ref", state.baselineRef, initial.commit]);
      state.scopeNote = snapshotScopeNote(initial.excludedRepositories);
      state.openRefAvailable = true;
      state.baselineRefAvailable = true;
    } else {
      state.openRefAvailable = openCommit !== undefined;
      state.baselineRefAvailable = baselineCommit !== undefined;
      state.scopeNote = await readSnapshotScopeNote(eligibility.gitRoot, baselineCommit ?? openCommit!);
    }

    state.gitRoot = eligibility.gitRoot;
  } catch (error) {
    state.diagnostic = error instanceof Error ? error.message : String(error);
  } finally {
    states.set(workspaceId, state);
  }
}

function reviewAvailability(state: WorkspaceReviewState | undefined): ReviewAvailability {
  return state?.gitRoot
    ? { available: true, ...(state.scopeNote ? { note: state.scopeNote } : {}) }
    : {
        available: false,
        reason: state?.diagnostic ?? "show_changes is unavailable for this workspace.",
      };
}

function isReadyState(state: WorkspaceReviewState | undefined): boolean {
  return state?.gitRoot !== undefined;
}

async function commitForRef(gitRoot: string, ref: string): Promise<string | undefined> {
  try {
    return (await git(gitRoot, ["rev-parse", "--verify", `${ref}^{commit}`])).stdout.trim();
  } catch {
    return undefined;
  }
}

function reviewRefs(
  workspaceId: string,
): Pick<WorkspaceReviewState, "openRef" | "baselineRef"> {
  const segment = safeWorkspaceRefSegment(workspaceId);
  return {
    openRef: `${REVIEW_REF_PREFIX}/${segment}/open`,
    baselineRef: `${REVIEW_REF_PREFIX}/${segment}/baseline`,
  };
}

function retainedReviewRef(workspaceId: string, commit: string): string {
  return `${REVIEW_REF_PREFIX}/${safeWorkspaceRefSegment(workspaceId)}/unreviewed/${commit}`;
}

async function createWorkingTreeSnapshot(
  gitRoot: string,
  parent: string,
  root: string,
): Promise<{ commit: string; excludedRepositories: number }> {
  const { pathspec } = reviewScope(gitRoot, root);
  const tempDir = await mkdtemp(join(tmpdir(), "devspace-review-index-"));
  const indexPath = join(tempDir, "index");
  const env = checkpointEnv(indexPath);
  const resetIndex = async (): Promise<void> => {
    // Keep siblings at the prior snapshot, but take the workspace's tracked
    // paths from HEAD. Earlier untracked snapshot files must not bypass new
    // ignore rules by becoming permanently tracked in this temporary index.
    await git(gitRoot, ["read-tree", pathspec === "." ? "HEAD" : parent], { env });
    if (pathspec !== ".") await git(gitRoot, ["reset", "--quiet", "HEAD", "--", pathspec], { env });
  };

  try {
    await resetIndex();
    const excluded: string[] = [];
    try {
      await git(gitRoot, ["add", "-A", "--", pathspec], { env });
    } catch (error) {
      // Git treats an untracked nested repository as a gitlink, but cannot
      // stage it before its first commit. Do not traverse its private files
      // or let it disable review of unrelated parent files. Keep the usual
      // fast path and only inspect Git's atomic directory entries on failure.
      const untracked = (await git(gitRoot, ["ls-files", "--others", "--exclude-standard", "-z", "--", pathspec], { env })).stdout;
      for (const entry of untracked.split("\0")) {
        if (!entry.endsWith("/")) continue;
        const eligibility = await getGitEligibility(join(gitRoot, entry));
        if (eligibility.reason === "no_head") excluded.push(entry.slice(0, -1));
      }
      if (excluded.length === 0) throw error;
      // A failed add may have partially updated the temporary index.
      await resetIndex();
      await git(gitRoot, ["add", "-A", "--", pathspec, ...excluded.map((entry) => `:(top,literal,exclude)${entry}`)], { env });
    }
    const tree = (await git(gitRoot, ["write-tree"], { env })).stdout.trim();
    const message = "Synrex review snapshot"
      + (excluded.length ? `\n\n${EXCLUDED_REPOSITORIES_TRAILER}${excluded.length}` : "");
    const commit = (await git(gitRoot, ["commit-tree", tree, "-p", parent, "-m", message], { env })).stdout.trim();
    return { commit, excludedRepositories: excluded.length };
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
}

function snapshotScopeNote(excludedRepositories: number): string | undefined {
  return excludedRepositories > 0
    ? `Review excludes ${excludedRepositories} untracked nested Git ${excludedRepositories === 1 ? "repository" : "repositories"} without a HEAD commit; review their contents separately after their first commit.`
    : undefined;
}

async function readSnapshotScopeNote(gitRoot: string, commit: string): Promise<string | undefined> {
  const message = (await git(gitRoot, ["show", "-s", "--format=%B", commit])).stdout;
  const trailer = message.split("\n").find((line) => line.startsWith(EXCLUDED_REPOSITORIES_TRAILER));
  return snapshotScopeNote(Number(trailer?.slice(EXCLUDED_REPOSITORIES_TRAILER.length) ?? 0));
}

async function readReviewCommit(gitRoot: string, reviewRef: string, root: string): Promise<ReviewChangesResult> {
  const parent = (await git(gitRoot, ["rev-parse", "--verify", `${reviewRef}^1`])).stdout.trim();
  const review = await readReviewBetween(gitRoot, parent, reviewRef, root);
  const scopeNote = await readSnapshotScopeNote(gitRoot, reviewRef);
  return {
    reviewRef,
    result: (review.summary.files === 0 ? "No changes in this review." : formatChangedFiles(review.summary))
      + (scopeNote ? ` ${scopeNote}` : ""),
    ...review,
  };
}

async function readReviewBetween(
  gitRoot: string,
  before: string,
  after: string,
  root: string,
): Promise<Pick<ReviewChangesResult, "summary" | "files" | "patch">> {
  const { pathspec, prefix } = reviewScope(gitRoot, root);
  // Filter every read, including legacy snapshots created before subdirectory
  // scoping. The patch and file metadata share the same workspace-relative view.
  const scopeArgs = [`--relative=${prefix}`, before, after, "--", pathspec];
  const patch = (await git(gitRoot, ["diff", "--binary", "--no-color", ...scopeArgs], {
    maxBuffer: 50 * 1024 * 1024,
  })).stdout;
  const numstat = (await git(gitRoot, ["diff", "--numstat", "-z", ...scopeArgs], {
    maxBuffer: 50 * 1024 * 1024,
  })).stdout;
  const files = parseNumstat(numstat);
  return {
    summary: summarizeFiles(files),
    files,
    patch,
  };
}

function reviewScope(gitRoot: string, root: string): { pathspec: string; prefix: string } {
  const subdirectory = relative(gitRoot, root);
  if (isAbsolute(subdirectory) || subdirectory === ".." || subdirectory.startsWith(`..${sep}`)) {
    throw new Error("Review workspace must remain inside its Git repository.");
  }
  const prefix = subdirectory ? `${subdirectory.split(sep).join("/")}/` : "";
  return { pathspec: prefix ? `:(top,literal)${prefix}` : ".", prefix };
}

async function resolveReviewCommit(gitRoot: string, reviewRef: string): Promise<string> {
  if (!isReviewRef(reviewRef)) {
    throw new Error(`Invalid review reference: ${reviewRef}`);
  }
  return (await git(gitRoot, ["rev-parse", "--verify", `${reviewRef}^{commit}`])).stdout.trim();
}

async function resolveReviewCommitOrUndefined(
  gitRoot: string,
  reviewRef: string,
): Promise<string | undefined> {
  try {
    return await resolveReviewCommit(gitRoot, reviewRef);
  } catch {
    return undefined;
  }
}

async function isAncestor(gitRoot: string, ancestor: string, descendant: string): Promise<boolean> {
  try {
    await git(gitRoot, ["merge-base", "--is-ancestor", ancestor, descendant]);
    return true;
  } catch {
    return false;
  }
}

async function isKnownReviewCommit(gitRoot: string, reviewCommit: string): Promise<boolean> {
  const refs = (await git(gitRoot, [
    "for-each-ref",
    "--format=%(refname)\t%(objectname)",
    REVIEW_REF_PREFIX,
  ])).stdout.trim();
  if (!refs) return false;

  const histories = new Map<string, { open?: string; baseline?: string; retained?: boolean }>();
  for (const line of refs.split("\n")) {
    const [ref, commit] = line.split("\t");
    if (!ref || !commit) continue;

    const match = ref.match(/^refs\/devspace\/review\/([^/]+)\/(open|baseline|unreviewed\/([0-9a-f]{40,64}))$/);
    if (!match) continue;
    const [, workspace, kind] = match;
    if (!workspace || !kind) continue;

    const history = histories.get(workspace) ?? {};
    if (kind === "open" || kind === "baseline") history[kind] = commit;
    else if (match[3] === reviewCommit && commit === reviewCommit) history.retained = true;
    histories.set(workspace, history);
  }

  const memberships = await Promise.all(
    [...histories.values()].map(async ({ open, baseline, retained }) => {
      if (!open || reviewCommit === open) return false;
      const [isAfterOpen, isBeforeBaseline] = await Promise.all([
        isAncestor(gitRoot, open, reviewCommit),
        baseline ? isAncestor(gitRoot, reviewCommit, baseline) : false,
      ]);
      return isAfterOpen && (isBeforeBaseline || retained === true);
    }),
  );
  return memberships.some(Boolean);
}

function isReviewRef(value: string): boolean {
  return /^[0-9a-f]{40,64}$/.test(value);
}

function formatChangedFiles(summary: ReviewSummary): string {
  return `Changed ${summary.files} ${summary.files === 1 ? "file" : "files"} (+${summary.additions} -${summary.removals}).`;
}

function checkpointEnv(indexPath: string): NodeJS.ProcessEnv {
  return {
    GIT_INDEX_FILE: indexPath,
    GIT_AUTHOR_NAME: "Synrex",
    GIT_AUTHOR_EMAIL: "devspace@users.noreply.local",
    GIT_COMMITTER_NAME: "Synrex",
    GIT_COMMITTER_EMAIL: "devspace@users.noreply.local",
  };
}

function parseNumstat(output: string): ReviewFile[] {
  const fields = output.split("\0").filter((field) => field.length > 0);
  const files: ReviewFile[] = [];

  for (let index = 0; index < fields.length;) {
    const header = fields[index++] ?? "";
    const parts = header.split("\t");
    const additions = parseStatNumber(parts[0]);
    const removals = parseStatNumber(parts[1]);

    if (parts.length >= 3) {
      const path = parts[2] ?? "";
      if (path) files.push({ path, type: fileType(path, undefined, additions, removals), additions, removals });
      continue;
    }

    const previousPath = fields[index++];
    const path = fields[index++];
    if (!path) continue;

    files.push({
      path,
      previousPath,
      type: fileType(path, previousPath, additions, removals),
      additions,
      removals,
    });
  }

  return files;
}

function parseStatNumber(value: string | undefined): number {
  if (!value || value === "-") return 0;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function fileType(
  path: string,
  previousPath: string | undefined,
  additions: number,
  removals: number,
): ReviewFile["type"] {
  if (previousPath) return additions === 0 && removals === 0 ? "rename-pure" : "rename-changed";
  if (additions > 0 && removals === 0) return "new";
  if (additions === 0 && removals > 0) return "deleted";
  return "change";
}

function summarizeFiles(files: ReviewFile[]): ReviewSummary {
  return files.reduce<ReviewSummary>(
    (summary, file) => ({
      files: summary.files + 1,
      additions: summary.additions + file.additions,
      removals: summary.removals + file.removals,
    }),
    { files: 0, additions: 0, removals: 0 },
  );
}
