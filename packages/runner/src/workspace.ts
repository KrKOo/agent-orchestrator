import { existsSync, statSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type AssignedRun,
  CONTEXT_DIR,
  type GitHubRepoWorkspace,
  type GitHubTokenParams,
  type GitHubTokenResult,
  type LocalPathWorkspace,
  PR_DIFF_PATH,
  fetchedBranchRef,
  hasBranchOverrides,
  orchBranch,
  type RunOverrides,
  SHA_RE,
} from "@orch/protocol";
import { ownedDirOverlap, type RunnerConfig } from "./config";
import { isWithinRoot } from "./fs-rpc";
import { fetchBranches, fetchShas, git, gitOk, originRepo, remoteBranchSha, remoteDefaultBranch } from "./git";
import type { Mount } from "./sandbox/types";

/** Default origin for PR checkouts; tests point it at a local `file://` dir. */
export const GITHUB_GIT_URL = "https://github.com";
/** History fetched per PR side; enough for the merge base of typical PRs. */
const CHECKOUT_DEPTH = 200;

export interface WorkspaceContext {
  runDir: string;
  rpc<T>(method: "github.token", params: GitHubTokenParams): Promise<T>;
  /** Git origin PR repos are fetched from (`<gitUrl>/<owner>/<name>.git`). */
  gitUrl: string;
  /** Diagnostic line for the run's `sandbox.log`. */
  log(text: string): void;
  signal?: AbortSignal;
}

export interface PreparedWorkspace {
  /** Host path the harness runs in (worktree, direct path, PR checkout, or run repo); mounted at the identical path. */
  hostPath: string;
  mounts: Mount[];
  branch?: string;
  repo?: { owner: string; name: string };
  /** Task child-run overrides in effect (worktree and run-repo runs only; absent on continuing resumes). */
  overrides?: RunOverrides;
  /** Env for host git reads of `hostPath` (git dir and work tree pinned, never discovered). */
  gitEnv?: Record<string, string>;
  /**
   * Host git must never write to this repo: its `.git` is sandbox-writable, and host git writes follow what the
   * sandbox planted there (a symlinked `index` or ref dir, a `commondir`, which git's ref store reads even with
   * `GIT_COMMON_DIR` set) out of the repo. `git_commit` runs inside the sandbox (`commitInSandbox`).
   */
  commitInSandbox?: true;
  /**
   * Host git must not read this repo's git dir either: `git_push` exports a bundle from inside the sandbox and
   * pushes it from a host-owned quarantine repo (`git.ts`), so a symlinked `HEAD`, `refs` or `objects` cannot make
   * the host publish another repository's objects with this repo's token.
   */
  pushInSandbox?: true;
  /**
   * Commits this run fetched into the repo cache (`PUSH_BASE_FILE`); set with `pushInSandbox`. The exported bundle
   * leaves out their history. Empty when no record exists: the bundle then carries all of HEAD's history.
   */
  pushBase?: string[];
  /**
   * A continuing `github_repo` resume whose run repo still has the pre-full-ULID branch checked out. Its `.git` is
   * sandbox-writable, so the host must not rename the branch; the runner does that inside the sandbox before the
   * first step (`migrateLegacyBranchInSandbox` in `job.ts`).
   */
  branchMigration?: { from: string; to: string };
}

/**
 * Realpaths `path` and enforces `allowedRoots`; the runner never trusts the server for this. A path inside or
 * containing a runner-owned dir of `dataDir` is refused even under an allowed root (`/data`, `~`): its sandbox would
 * reach other runs' repos, worktrees, run dirs or checkouts.
 */
export async function resolveAllowedPath(path: string, config: Pick<RunnerConfig, "allowedRoots" | "dataDir">): Promise<string> {
  let real: string;
  try {
    real = await realpath(path);
  } catch {
    throw new Error(`Workspace path does not exist: ${path}`);
  }
  if (!config.allowedRoots.some((root) => isWithinRoot(real, root))) throw new Error("Path outside allowedRoots");
  const owned = ownedDirOverlap(real, config.dataDir);
  if (owned) {
    throw new Error(`Workspace path ${real} ${owned.inside ? "is inside" : "contains"} the runner-owned ${owned.dir}, which is never a workspace`);
  }
  return real;
}

/**
 * `resolveAllowedPath` plus, for task child runs, containment in the task repo `workspaceRoot`: both sides are
 * realpathed here, so a `..` or a symlink in the flow's path cannot reach outside the task's repos even though the
 * server only checked the text.
 */
export async function resolveWorkspacePath(path: string, config: Pick<RunnerConfig, "allowedRoots" | "dataDir">, workspaceRoot?: string): Promise<string> {
  const real = await resolveAllowedPath(path, config);
  if (workspaceRoot === undefined) return real;
  let root: string;
  try {
    root = await realpath(workspaceRoot);
  } catch {
    throw new Error(`Task repository path does not exist: ${workspaceRoot}`);
  }
  if (!isWithinRoot(real, root)) throw new Error("Workspace path outside the task repository");
  return real;
}

/**
 * The run branch name used before branches carried the whole ULID: its first 10 characters are the creation
 * millisecond. Kept only to adopt worktrees and branches created by older runners.
 */
function legacyOrchBranch(runId: string): string {
  return `orch/${runId.slice(0, 10).toLowerCase()}`;
}

/** Whether `refs/heads/${branch}` exists in the repo at `path`. */
async function hasBranch(path: string, branch: string): Promise<boolean> {
  return (await git(path, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`])).code === 0;
}

/**
 * Older runners named run branches `orch/<first 10 chars>`. Adopt one only when it is checked out in this run's
 * own worktree: that worktree is keyed by the full run id, so the branch belongs to this run. A legacy branch
 * elsewhere (or not checked out) may belong to a run created in the same millisecond; renaming it would move that
 * run's worktree HEAD or take over its branch.
 */
async function adoptLegacyBranch(repoPath: string, worktree: string, runId: string, branch: string): Promise<void> {
  const legacy = legacyOrchBranch(runId);
  if ((await hasBranch(repoPath, branch)) || !(await hasBranch(repoPath, legacy))) return;
  const head = await git(worktree, ["symbolic-ref", "--quiet", "HEAD"]);
  if (head.code !== 0 || head.stdout.trim() !== `refs/heads/${legacy}`) return;
  await gitOk(repoPath, ["branch", "-m", legacy, branch]);
}

/** Read-only overlays that stop the sandbox from planting hooks or `core.fsmonitor` in the host repo. */
async function gitOverlays(gitDir: string, createHooks: boolean): Promise<Mount[]> {
  const hooks = join(gitDir, "hooks");
  if (createHooks && !existsSync(hooks)) await mkdir(hooks, { recursive: true });
  const mounts: Mount[] = [];
  for (const p of [hooks, join(gitDir, "config")]) {
    if (existsSync(p)) mounts.push({ hostPath: p, containerPath: p, readonly: true });
  }
  return mounts;
}

/** Host dir of a run's PR checkout; deleted after the run. */
export function checkoutDir(config: RunnerConfig, runId: string): string {
  return join(config.dataDir, "checkouts", runId);
}

export async function prepareWorkspace(run: AssignedRun, config: RunnerConfig, wctx: WorkspaceContext): Promise<PreparedWorkspace> {
  const ws = run.definition.workspace;
  if (ws.kind === "github_checkout") return prepareCheckout(run, config, wctx);
  if (ws.kind === "github_repo") return prepareGitHubRepo(run, ws, config, wctx);
  return prepareLocalPath(run, ws, config, wctx);
}

/**
 * Fetches the PR head and base on the host (never in the sandbox) with a read-only installation
 * token, checks out the head detached, and writes the PR diff into `<runDir>/context`.
 * Both are mounted read-only.
 */
async function prepareCheckout(run: AssignedRun, config: RunnerConfig, wctx: WorkspaceContext): Promise<PreparedWorkspace> {
  const gh = run.github;
  if (!gh) throw new Error("github_checkout requires a pull request run");
  const { signal } = wctx;
  const { token } = await wctx.rpc<GitHubTokenResult>("github.token", { runId: run.runId, repo: gh.repo, access: "read" });
  const dir = checkoutDir(config, run.runId);
  await mkdir(dir, { recursive: true });
  await gitOk(dir, ["init", "--quiet"], { signal });
  await fetchShas(dir, `${wctx.gitUrl}/${gh.repo}.git`, [gh.headSha, gh.baseSha], token, CHECKOUT_DEPTH, signal);
  await gitOk(dir, ["checkout", "--quiet", "--detach", gh.headSha], { signal });

  let diff = await git(dir, ["diff", `${gh.baseSha}...${gh.headSha}`], { signal });
  if (diff.code !== 0) {
    wctx.log(`PR merge base not in the fetched history (depth ${CHECKOUT_DEPTH}); pr.diff is a two-dot diff base..head`);
    diff = await git(dir, ["diff", gh.baseSha, gh.headSha], { signal });
    if (diff.code !== 0) throw new Error(`git diff failed: ${diff.stderr.trim() || `exit ${diff.code}`}`);
  }
  const contextDir = join(wctx.runDir, "context");
  await mkdir(contextDir, { recursive: true });
  await writeFile(join(contextDir, basename(PR_DIFF_PATH)), diff.stdout);
  const [owner, name] = gh.repo.split("/") as [string, string];
  return {
    hostPath: dir,
    repo: { owner, name },
    mounts: [
      { hostPath: dir, containerPath: dir, readonly: true },
      { hostPath: contextDir, containerPath: CONTEXT_DIR, readonly: true },
    ],
  };
}

/**
 * Host-only record of the push target as this run found it: its `forcePush` lease, in the run dir (whose root no
 * sandbox mounts; only subdirs like `sessions/` are). Not a ref: the repo's git dir is mounted read-write into
 * worktree sandboxes, so the agent could move any ref there (or another run's fetch moves the shared
 * `refs/orch/remote/<branch>`) and the lease would accept remote work this run never saw. A file, not memory: a
 * continuing resume on the same runner (it holds the worktree) still leases against the original fetch.
 */
const PUSH_LEASE_FILE = "push-lease.json";

/**
 * The `--force-with-lease` expectation for the push of the run whose run dir is `runDir`: the push target's sha
 * as the run found it, or null (the remote branch must not exist) when it recorded none or the branch was missing.
 */
export async function forcePushLease(runDir: string): Promise<string | null> {
  try {
    const { sha } = JSON.parse(await readFile(join(runDir, PUSH_LEASE_FILE), "utf8")) as { sha: string | null };
    return sha;
  } catch {
    return null;
  }
}

/**
 * Host-only record of the commit this run last pushed to its own branch (`push-head.json`, in the run dir whose
 * root no sandbox mounts). A retry from step 0 recreates the run repo with a new commit, so its push must replace
 * the branch this run itself created — leased against this sha, never an unconditional `--force`. The server keeps
 * its own copy (`run.pushed` → `AssignedRun.pushedSha`) for retries on another runner; see {@link ownBranchPushLease}.
 */
const PUSH_HEAD_FILE = "push-head.json";

/** The sha this run last pushed to `branch`, or null when it has not pushed it (the branch must not exist). */
export async function pushedBranchSha(runDir: string, branch: string): Promise<string | null> {
  try {
    const { branch: recorded, sha } = JSON.parse(await readFile(join(runDir, PUSH_HEAD_FILE), "utf8")) as {
      branch?: unknown;
      sha?: unknown;
    };
    return recorded === branch && typeof sha === "string" && SHA_RE.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/** Records a successful push of the run's own branch; see {@link pushedBranchSha}. */
export async function recordPushedBranch(runDir: string, branch: string, sha: string): Promise<void> {
  await mkdir(runDir, { recursive: true });
  await writeFile(join(runDir, PUSH_HEAD_FILE), JSON.stringify({ branch, sha }));
}

/**
 * Host-only record of the shas a `github_repo` run fetched into the repo cache (base and override branches), in the
 * run dir whose root no sandbox mounts. Never read back from the run repo's `refs/orch/remote/*`: the sandbox can
 * write those.
 */
const PUSH_BASE_FILE = "push-base.json";

/** The recorded base shas, or none when the file is missing or invalid (the push then exports the full history). */
async function readPushBase(runDir: string): Promise<string[]> {
  try {
    const { shas } = JSON.parse(await readFile(join(runDir, PUSH_BASE_FILE), "utf8")) as { shas?: unknown };
    return Array.isArray(shas) && shas.every((s) => typeof s === "string" && SHA_RE.test(s)) ? shas : [];
  } catch {
    return [];
  }
}

/**
 * The lease for a push of the run's own branch: a commit this run is recorded to have pushed there, so a retry from
 * step 0 replaces only its own recreated branch. Either record can be the stale one: `push-head.json` after a retry on
 * another runner pushed again, the server's `pushedSha` when the runner was lost before `run.pushed` was stored. The
 * one at the remote tip is the lease; when neither is, someone else moved the branch and the push is refused, since
 * the lease is always a recorded sha, never the one just read from the remote. When the remote branch has since been
 * deleted (PR branch cleanup, a manual delete), an empty expectation lets the push recreate it; it still refuses to
 * overwrite a branch another writer created in the meantime. No recorded push also means the branch must not exist.
 */
export async function ownBranchPushLease(
  runDir: string,
  url: string,
  branch: string,
  pushedSha: string | undefined,
  token: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const local = await pushedBranchSha(runDir, branch);
  const recorded = local ?? pushedSha;
  if (recorded === undefined) return null;
  const remote = await remoteBranchSha(runDir, url, branch, token, signal);
  if (remote === null) return null;
  return remote === pushedSha ? pushedSha : recorded;
}

/**
 * Fetches remote branches `branches` from `url` on the host (never in the sandbox) with a read-only token, each into
 * `refs/orch/remote/<branch>` of the repo at `dir`, so the user's `refs/remotes/*` stay untouched. With `forcePush`,
 * the push target's remote sha is recorded first (`PUSH_LEASE_FILE`): read before the fetch, it is never newer than
 * the push target the run fetched and works from, so a push after a remote move is refused rather than overwriting it.
 */
async function fetchRemoteBranches(
  overrides: RunOverrides | undefined,
  url: string,
  dir: string,
  branches: string[],
  token: string,
  wctx: WorkspaceContext,
): Promise<void> {
  if (overrides?.forcePush && overrides.pushBranch !== undefined) {
    const sha = await remoteBranchSha(dir, url, overrides.pushBranch, token, wctx.signal);
    await mkdir(wctx.runDir, { recursive: true });
    await writeFile(join(wctx.runDir, PUSH_LEASE_FILE), JSON.stringify({ sha }));
  }
  await fetchBranches(dir, url, [...new Set(branches)], token, wctx.signal);
}

/** The remote branches a task child run's overrides name (start point, extra fetches, push target). */
function overrideBranches(ov: RunOverrides | undefined): string[] {
  if (!ov) return [];
  return [ov.baseBranch, ...(ov.fetchBranches ?? []), ov.pushBranch].filter((b): b is string => b !== undefined);
}

/**
 * Fetches the override branches of a task child run into the local repo at `path`; the GitHub repo comes from its
 * parsed `origin` remote (`<gitUrl>/<owner>/<name>.git`).
 */
async function fetchOverrides(run: AssignedRun, repo: { owner: string; name: string }, path: string, wctx: WorkspaceContext): Promise<void> {
  const branches = overrideBranches(run.overrides);
  if (branches.length === 0) return;
  const url = `${wctx.gitUrl}/${repo.owner}/${repo.name}.git`;
  const { token } = await wctx.rpc<GitHubTokenResult>("github.token", { runId: run.runId, repo: `${repo.owner}/${repo.name}`, access: "read" });
  await fetchRemoteBranches(run.overrides, url, path, branches, token, wctx);
}

/** `git_snapshot` steps write their diffs into `<runDir>/context`, which the sandbox reads at CONTEXT_DIR. */
async function snapshotContextMounts(run: AssignedRun, wctx: WorkspaceContext): Promise<Mount[]> {
  if (!run.definition.steps.some((s) => s.kind === "git_snapshot")) return [];
  const contextDir = join(wctx.runDir, "context");
  await mkdir(contextDir, { recursive: true });
  return [{ hostPath: contextDir, containerPath: CONTEXT_DIR, readonly: true }];
}

async function prepareLocalPath(run: AssignedRun, ws: LocalPathWorkspace, config: RunnerConfig, wctx: WorkspaceContext): Promise<PreparedWorkspace> {
  if (run.trust !== "owner") throw new Error("Untrusted runs cannot mount local paths");
  const path = await resolveWorkspacePath(ws.path, config, run.overrides?.workspaceRoot);
  const gitDir = join(path, ".git");
  const repo = (await originRepo(path)) ?? undefined;
  const contextMounts = await snapshotContextMounts(run, wctx);

  if (ws.isolation === "worktree") {
    if (!existsSync(gitDir) || !statSync(gitDir).isDirectory()) throw new Error("worktree isolation requires a git repository");
    // Branch overrides only apply to fresh starts: a continuing resume keeps the previous attempt's tree
    // (fetching now could yank the push target out from under a mid-run force-with-lease).
    const overrides = run.overrides && hasBranchOverrides(run.overrides) && !run.resume?.fromStepIdx ? run.overrides : undefined;
    if (overrides && !repo) throw new Error("Overrides require a GitHub origin remote");
    if (overrides) await fetchOverrides(run, repo!, path, wctx);
    // `baseBranch` reroutes only the start point; the worktree branch stays the run's own.
    const baseRef = overrides?.baseBranch ? fetchedBranchRef(overrides.baseBranch) : ws.baseRef;
    const branch = orchBranch(run.runId);
    const worktree = join(config.dataDir, "worktrees", run.runId);
    await mkdir(join(config.dataDir, "worktrees"), { recursive: true });
    const continuing = (run.resume?.fromStepIdx ?? 0) > 0;
    if (existsSync(worktree)) {
      // `--show-toplevel`, not just `--git-dir`: a plain dir inside some other repo is not our worktree.
      const top = await git(worktree, ["rev-parse", "--show-toplevel"]);
      if (top.code !== 0 || (await realpath(top.stdout.trim())) !== (await realpath(worktree))) {
        throw new Error(`${worktree} exists but is not a git worktree; move it away to run this workspace`);
      }
      await adoptLegacyBranch(path, worktree, run.runId, branch);
      const head = await gitOk(worktree, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (continuing) {
        // Resume mid-run: keep the previous attempt's tree as-is — continuing where it stopped is the point.
        if (head !== branch) console.warn(`[workspace] resuming ${run.runId} in ${worktree} on ${head}, not ${branch}`);
      } else {
        // Fresh run or resume from step 0: restart clean from the base ref.
        if (head !== branch) await gitOk(worktree, ["checkout", "--force", branch]);
        await gitOk(worktree, ["reset", "--hard", baseRef]);
        await gitOk(worktree, ["clean", "-fd"]);
      }
    } else if (continuing) {
      throw new Error(`The previous attempt's worktree (${worktree}) is not on this runner; retry from the first step instead`);
    } else {
      // Drop stale registrations (worktree dir deleted) so the branch can be checked out again.
      await gitOk(path, ["worktree", "prune"]);
      if (await hasBranch(path, branch)) {
        await gitOk(path, ["worktree", "add", worktree, branch]);
        await gitOk(worktree, ["reset", "--hard", baseRef]);
      } else {
        await gitOk(path, ["worktree", "add", "-b", branch, worktree, baseRef]);
      }
    }
    return {
      hostPath: worktree,
      branch,
      repo,
      ...(overrides !== undefined ? { overrides } : {}),
      mounts: [
        { hostPath: worktree, containerPath: worktree, readonly: false },
        // Commits made in the worktree write objects and refs into the common dir.
        { hostPath: gitDir, containerPath: gitDir, readonly: false },
        ...(await gitOverlays(gitDir, true)),
        ...contextMounts,
      ],
    };
  }

  const readonly = ws.access === "ro";
  const mounts: Mount[] = [{ hostPath: path, containerPath: path, readonly }, ...contextMounts];
  if (!readonly && existsSync(gitDir) && statSync(gitDir).isDirectory()) mounts.push(...(await gitOverlays(gitDir, false)));
  return { hostPath: path, mounts, repo };
}

/*
 * `github_repo` workspaces. Two pieces on the runner, both under `dataDir`:
 *
 * - The repo cache `repos/<owner>/<name>.git`: a bare repo shared by every run of that repository, holding fetched
 *   branches as `refs/orch/remote/<branch>` (no remote configured, no token on disk). Only host `git fetch` writes to
 *   it, under `withRepoLock`; every sandbox mounts it read-only. It is never gc'd or pruned (`gc.auto=0`,
 *   `maintenance.auto=false`): live run repos borrow its objects through alternates, and an object dropped from it
 *   would corrupt them.
 * - The run repo `worktrees/<runId>`: an independent repo (`git init`, not a worktree of the cache) whose
 *   `.git/objects/info/alternates` names the cache's objects. The sandbox writes its own objects and refs there; the
 *   cache stays untouched. The host writes it only while no sandbox runs (built fresh before the run, never on a
 *   continuing resume). `git_commit` runs inside the sandbox (`PreparedWorkspace.commitInSandbox`); `git_push` exports
 *   a bundle from inside and pushes it from the host-only quarantine repo (`PreparedWorkspace.pushInSandbox`): host
 *   git reads or writes would follow a `.git/commondir` or a symlinked `index`/ref dir the agent planted into the
 *   cache or anywhere else on the host. The bundle holds only the commits beyond the shas this run fetched
 *   (`PUSH_BASE_FILE`); the quarantine finds the rest in the cache, through alternates the host writes.
 */

/** Bare repo cache of `repo` ("owner/name"), lowercased (GitHub names are case-insensitive). */
export function repoCacheDir(config: RunnerConfig, repo: string): string {
  const [owner, name] = repo.split("/") as [string, string];
  const root = join(config.dataDir, "repos");
  const dir = join(root, owner.toLowerCase(), `${name.toLowerCase()}.git`);
  // The schema already rejects `.`/`..` segments; the runner does not rely on that.
  if (dir === root || !isWithinRoot(dir, root)) throw new Error(`Invalid repository: ${repo}`);
  return dir;
}

const repoLocks = new Map<string, Promise<void>>();

/** Runs `fn` alone among the runner's callers with the same `key` (a repo cache dir), in call order. */
export async function withRepoLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = repoLocks.get(key) ?? Promise.resolve();
  const result = prev.then(fn);
  const tail = result.then(
    () => {},
    () => {},
  );
  repoLocks.set(key, tail);
  try {
    return await result;
  } finally {
    if (repoLocks.get(key) === tail) repoLocks.delete(key);
  }
}

/** Host git env for the run repo at `dir`: git dir and work tree pinned, never discovered (reads only, see above). */
export function runRepoEnv(dir: string): Record<string, string> {
  const gitDir = join(dir, ".git");
  return { GIT_DIR: gitDir, GIT_COMMON_DIR: gitDir, GIT_WORK_TREE: dir };
}

async function prepareGitHubRepo(run: AssignedRun, ws: GitHubRepoWorkspace, config: RunnerConfig, wctx: WorkspaceContext): Promise<PreparedWorkspace> {
  if (run.trust !== "owner") throw new Error("Untrusted runs cannot use a github_repo workspace");
  const { signal } = wctx;
  const cache = repoCacheDir(config, ws.repo);
  const dir = join(config.dataDir, "worktrees", run.runId);
  const gitDir = join(dir, ".git");
  const gitEnv = runRepoEnv(dir);
  const [owner, name] = ws.repo.split("/") as [string, string];
  const rw = ws.access === "rw";
  const branch = orchBranch(run.runId);
  const contextMounts = await snapshotContextMounts(run, wctx);
  let overrides: RunOverrides | undefined;
  let branchMigration: { from: string; to: string } | undefined;
  let pushBase: string[];

  // The mount source of the run repo's `objects/info/alternates`. Never the in-tree file: `.git/objects` is
  // sandbox-writable, so a previous attempt could have swapped it for a symlink that a resume's bind mount (Docker) or
  // subPath (Kubernetes) would follow to any host or PVC file. The run dir is host-only.
  const alternates = join(wctx.runDir, "alternates");
  if ((run.resume?.fromStepIdx ?? 0) > 0) {
    // Resume mid-run: keep the previous attempt's repo as-is, no fetch (as for a `local_path` worktree). `lstat`: a
    // `.git` the sandbox swapped for a symlink is not the repo this runner built.
    const st = await lstat(gitDir).catch(() => null);
    if (!st?.isDirectory() || (rw && !existsSync(alternates))) {
      throw new Error(`The previous attempt's worktree (${dir}) is not on this runner; retry from the first step instead`);
    }
    const head = await gitOk(dir, ["rev-parse", "--abbrev-ref", "HEAD"], { signal, env: gitEnv });
    // Older runners named the branch `orch/<first 10>`. A same-ms run may own that name, so adopt it only when this
    // run's own repo has it checked out. The host cannot rename it: `.git` is sandbox-writable, so the job does the
    // rename inside the sandbox before its first step.
    const legacy = legacyOrchBranch(run.runId);
    branchMigration = rw && head === legacy ? { from: legacy, to: branch } : undefined;
    if (rw && head !== branch && head !== legacy) {
      console.warn(`[workspace] resuming ${run.runId} in ${dir} on ${head}, not ${branch}`);
    }
    pushBase = await readPushBase(wctx.runDir);
  } else {
    overrides = run.overrides && hasBranchOverrides(run.overrides) ? run.overrides : undefined;
    const url = `${wctx.gitUrl}/${ws.repo}.git`;
    const { token } = await wctx.rpc<GitHubTokenResult>("github.token", { runId: run.runId, repo: ws.repo, access: "read" });
    // Everything that reads or writes the cache's refs runs under the lock, so the shas are the ones this run fetched.
    const { base, shas } = await withRepoLock(cache, async () => {
      if (!existsSync(join(cache, "HEAD"))) {
        await mkdir(cache, { recursive: true });
        await gitOk(cache, ["init", "--bare", "--quiet"], { signal });
      }
      await gitOk(cache, ["config", "gc.auto", "0"], { signal });
      await gitOk(cache, ["config", "maintenance.auto", "false"], { signal });
      const base = overrides?.baseBranch ?? ws.baseRef ?? (await remoteDefaultBranch(cache, url, token, signal));
      const branches = [...new Set([base, ...overrideBranches(overrides)])];
      await fetchRemoteBranches(overrides, url, cache, branches, token, wctx);
      const shas = new Map<string, string>();
      for (const b of branches) shas.set(b, await gitOk(cache, ["rev-parse", "--verify", `${fetchedBranchRef(b)}^{commit}`], { signal }));
      return { base, shas };
    });

    // A fresh repo every time, even on a retry from step 0: objects the previous attempt's sandbox wrote into the run
    // repo would take precedence over the cache's for the same sha.
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    await gitOk(dir, ["init", "--quiet"], { signal, env: gitEnv });
    const alternatesText = `${join(cache, "objects")}\n`;
    // In-tree for host git reads (and `ro` runs, whose tree the sandbox cannot write); the sandbox gets `alternates`.
    await writeFile(join(gitDir, "objects", "info", "alternates"), alternatesText);
    await mkdir(wctx.runDir, { recursive: true });
    await writeFile(alternates, alternatesText);
    pushBase = [...new Set(shas.values())];
    await writeFile(join(wctx.runDir, PUSH_BASE_FILE), JSON.stringify({ shas: pushBase }));
    for (const [b, sha] of shas) await gitOk(dir, ["update-ref", fetchedBranchRef(b), sha], { signal, env: gitEnv });
    const baseSha = shas.get(base)!;
    if (rw) await gitOk(dir, ["checkout", "--quiet", "-b", branch, baseSha], { signal, env: gitEnv });
    else await gitOk(dir, ["checkout", "--quiet", "--detach", baseSha], { signal, env: gitEnv });
  }

  const cacheMount: Mount = { hostPath: cache, containerPath: cache, readonly: true };
  const mounts: Mount[] = rw
    ? [
        { hostPath: dir, containerPath: dir, readonly: false },
        // Its own mount point: the sandbox can write into `.git` but cannot rename or replace it.
        { hostPath: gitDir, containerPath: gitDir, readonly: false },
        ...(await gitOverlays(gitDir, true)),
        { hostPath: alternates, containerPath: join(gitDir, "objects", "info", "alternates"), readonly: true },
        cacheMount,
        ...contextMounts,
      ]
    : [{ hostPath: dir, containerPath: dir, readonly: true }, cacheMount, ...contextMounts];
  return {
    hostPath: dir,
    ...(rw ? { branch } : {}),
    repo: { owner, name },
    ...(overrides !== undefined ? { overrides } : {}),
    gitEnv,
    commitInSandbox: true,
    // Only rw has a branch to push; its `.git` is sandbox-writable, so the push leaves through a bundle.
    ...(rw ? { pushInSandbox: true as const, pushBase } : {}),
    ...(branchMigration ? { branchMigration } : {}),
    mounts,
  };
}
