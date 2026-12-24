// Private Gitea copies of public GitHub repositories, for task repositories with `copy`: the server clones the upstream
// anonymously and pushes its branches and tags to a repository of the configured organization. `tasks.copies` holds the
// state (`TaskService` writes it); this service only does the work, so a first start, a retry and a restart of the
// server all run the same routine.
import { copyKey, isSafeBranch, type TaskCopy } from "@orch/protocol";
import { createHash } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GiteaConfig } from "./config";
import { GiteaError, type GiteaApi, type GiteaRepo } from "./gitea/api";
import { copyRepoName, GITEA_NOT_CONFIGURED, giteaRepoError } from "./gitea/workspace";
import { GitError, runGit, type GitOptions } from "./git";
import { OPEN_TASK_STATUSES, type CopyOutcome, type TaskService } from "./tasks";

/** Copies running at once; the others wait. */
export const MAX_PARALLEL_COPIES = 2;
/** Deadline of one copy, without the time it waited for others. */
const COPY_TIMEOUT_MS = 30 * 60_000;
/** Stored error length; what matters of git's output is at its end. */
const ERROR_MAX = 1_000;

export interface CopyOptions {
  /** Base URL upstreams are cloned from; always anonymously, so only public repositories work. */
  upstreamUrl: string;
  /** Base URL copies are pushed to; the configured Gitea's. */
  giteaUrl: string;
  protocols: string;
  timeoutMs: number;
  tmpDir: string;
}

export interface CopyServiceDeps {
  tasks: TaskService;
  config: GiteaConfig | null;
  gitea: GiteaApi | null;
  /** Tells this server's temp dirs from another one's on the same host. */
  dataDir: string;
  options: Partial<CopyOptions> & Pick<CopyOptions, "upstreamUrl">;
}

/** A failure whose message is written for the user. */
class CopyError extends Error {}

export class CopyService {
  private readonly options: CopyOptions;
  private readonly tmpPrefix: string;
  /** One job per task and upstream; a start for a listed one is a no-op, its job picks up the newer record itself. */
  private readonly active = new Map<string, Promise<void>>();
  private readonly waiting: (() => void)[] = [];
  private running = 0;
  private readonly stopping = new AbortController();

  constructor(private readonly deps: CopyServiceDeps) {
    this.options = {
      giteaUrl: deps.config?.url ?? "",
      protocols: "http:https",
      timeoutMs: COPY_TIMEOUT_MS,
      tmpDir: tmpdir(),
      ...deps.options,
    };
    this.tmpPrefix = `orch-copy-${createHash("sha256").update(deps.dataDir).digest("hex").slice(0, 10)}-`;
  }

  /** After a server start: removes what a crash left in the temp dir and continues the copies of open tasks. */
  resume(): void {
    // Listed before any copy starts, so a new one's directory is never among them.
    for (const name of readdirSync(this.options.tmpDir)) {
      if (name.startsWith(this.tmpPrefix)) void this.remove(join(this.options.tmpDir, name));
    }
    for (const task of this.deps.tasks.list(false)) {
      if (!OPEN_TASK_STATUSES.some((status) => status === task.status)) continue;
      for (const copy of Object.values(task.copies)) if (copy.status === "copying") this.start(task.id, copy.upstream);
    }
  }

  /** Works on the `copying` record of `upstream` in the background; the outcome goes to `TaskService.finishCopy`. */
  start(taskId: string, upstream: string): void {
    const key = `${taskId} ${copyKey(upstream)}`;
    if (this.stopping.signal.aborted || this.active.has(key)) return;
    // In a microtask: the job removes its entry when it ends, so the entry must exist before it runs.
    this.active.set(key, Promise.resolve().then(() => this.work(key, taskId, upstream)));
  }

  /** Kills the running copies and waits for their cleanup. Their records stay `copying`, so `resume` continues them. */
  async stop(): Promise<void> {
    this.stopping.abort();
    for (const wake of this.waiting.splice(0)) wake();
    await this.idle();
  }

  /** Resolves once no copy is running or waiting. */
  async idle(): Promise<void> {
    while (this.active.size > 0) await Promise.all(this.active.values());
  }

  private record(taskId: string, upstream: string): TaskCopy | undefined {
    return this.deps.tasks.get(taskId)?.copies[copyKey(upstream)];
  }

  /** Whether `copy` is still wanted: not removed from the task, and not replaced by a newer attempt. */
  private isCurrent(taskId: string, copy: TaskCopy): boolean {
    const now = this.record(taskId, copy.upstream);
    return now?.status === "copying" && now.attempt === copy.attempt;
  }

  /** Copies until the record has no attempt left that this job did not work on (removed and added again meanwhile). */
  private async work(key: string, taskId: string, upstream: string): Promise<void> {
    try {
      for (let last: string | null = null; ; ) {
        const copy = this.record(taskId, upstream);
        if (copy?.status !== "copying" || copy.attempt === last) return;
        last = copy.attempt;
        await this.acquire();
        let outcome: CopyOutcome | null;
        try {
          outcome = await this.copy(taskId, copy);
        } finally {
          this.release();
        }
        if (this.stopping.signal.aborted) return;
        if (outcome) this.deps.tasks.finishCopy(taskId, copy, outcome);
      }
    } catch (err) {
      console.error(`[copies] task ${taskId}: ${upstream}:`, err);
    } finally {
      // In the same tick as the last look at the record, so no start in between is lost.
      this.active.delete(key);
    }
  }

  private async acquire(): Promise<void> {
    if (this.running < MAX_PARALLEL_COPIES) {
      this.running++;
      return;
    }
    // `release` hands its slot over without giving it up.
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiting.push(resolve);
    await promise;
  }

  private release(): void {
    const next = this.waiting.shift();
    if (next) next();
    else this.running--;
  }

  /** One attempt, or null when it is not wanted anymore. Never throws. */
  private async copy(taskId: string, copy: TaskCopy): Promise<CopyOutcome | null> {
    if (this.stopping.signal.aborted || !this.isCurrent(taskId, copy)) return null;
    console.log(`[copies] task ${taskId}: copying ${copy.upstream} to ${copy.repo}`);
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), this.options.timeoutMs);
    let dir: string | undefined;
    try {
      const gitea = this.usableGitea(taskId, copy);
      dir = await realpath(await mkdtemp(join(this.options.tmpDir, this.tmpPrefix)));
      const git: GitOptions = {
        dir,
        protocols: this.options.protocols,
        signal: AbortSignal.any([deadline.signal, this.stopping.signal]),
      };
      const { defaultBranch, baseSha } = await this.clone(copy.upstream, git);
      await this.prepareRepo(gitea.api, gitea.config.org, copy, defaultBranch);
      // The user may have removed the repository meanwhile, also to add it again.
      if (!this.isCurrent(taskId, copy)) return null;
      await this.push(copy.repo, defaultBranch, { ...git, token: gitea.config.token });
      console.log(`[copies] task ${taskId}: ${copy.repo} is ready`);
      return { status: "ready", defaultBranch, baseSha };
    } catch (err) {
      if (this.stopping.signal.aborted) return null;
      const error = deadline.signal.aborted
        ? `the copy took longer than ${Math.round(this.options.timeoutMs / 60_000)} minutes`
        : err instanceof Error
          ? err.message
          : String(err);
      console.warn(`[copies] task ${taskId}: ${copy.upstream} failed: ${error}`);
      return { status: "failed", error: error.length > ERROR_MAX ? `…${error.slice(-ERROR_MAX)}` : error };
    } finally {
      clearTimeout(timer);
      if (dir !== undefined) await this.remove(dir);
    }
  }

  /** The server config may have changed since the record was made: only this server's own repository is written to. */
  private usableGitea(taskId: string, copy: TaskCopy): { config: GiteaConfig; api: GiteaApi } {
    const { config, gitea } = this.deps;
    if (!config || !gitea) throw new CopyError(GITEA_NOT_CONFIGURED);
    const orgError = giteaRepoError(config, copy.repo);
    if (orgError !== null) throw new CopyError(orgError);
    if (copy.repo.split("/")[1] !== copyRepoName(taskId, copy.upstream)) throw new CopyError(`${copy.repo} is not the copy of ${copy.upstream}`);
    return { config, api: gitea };
  }

  /** Clones `upstream`'s branches and tags (`--bare`, not `--mirror`: Gitea rejects GitHub's `refs/pull/*`). */
  private async clone(upstream: string, git: GitOptions): Promise<{ defaultBranch: string; baseSha: string }> {
    try {
      await runGit(["clone", "--bare", "--quiet", "--template=", "--", `${this.options.upstreamUrl}/${upstream}.git`, CLONE_DIR], git);
    } catch (err) {
      if (!(err instanceof GitError) || err.kind !== "failed") throw err;
      if (/No space left on device/i.test(err.message)) throw new CopyError(`not enough disk space in ${this.options.tmpDir} on the server`);
      if (MISSING_REPO.test(err.message)) {
        throw new CopyError(`GitHub repository ${upstream} does not exist or is private; only public repositories can be copied`);
      }
      throw err;
    }
    const head = await runGit([`--git-dir=${CLONE_DIR}`, "symbolic-ref", "HEAD"], git);
    const defaultBranch = head.replace(/^refs\/heads\//, "");
    // Runs start from it, and it goes into argv.
    if (!isSafeBranch(defaultBranch)) throw new CopyError(`the default branch "${defaultBranch}" of ${upstream} has a name runs cannot use`);
    try {
      const baseSha = await runGit([`--git-dir=${CLONE_DIR}`, "rev-parse", "--verify", "--quiet", `refs/heads/${defaultBranch}^{commit}`], git);
      return { defaultBranch, baseSha };
    } catch (err) {
      if (!(err instanceof GitError) || err.kind !== "failed") throw err;
      throw new CopyError(`${upstream} has no commits on its default branch ${defaultBranch} (is it empty?)`);
    }
  }

  /** Creates the private repository, or takes the one an earlier attempt created: its name is derived from the task. */
  private async prepareRepo(api: GiteaApi, org: string, copy: TaskCopy, defaultBranch: string): Promise<void> {
    const name = copy.repo.split("/")[1]!;
    let repo: GiteaRepo;
    try {
      repo = await api.createOrgRepo(org, { name, private: true, autoInit: false, defaultBranch });
    } catch (err) {
      if (!(err instanceof GiteaError) || err.code !== "already_exists") throw err;
      repo = await api.getRepo(copy.repo);
    }
    // Task work goes there: whoever made it public, it must not be used.
    if (!repo.private) throw new CopyError(`Gitea repository ${copy.repo} is not private; make it private or delete it`);
    if (repo.defaultBranch !== defaultBranch) {
      throw new CopyError(
        `Gitea repository ${copy.repo} has the default branch "${repo.defaultBranch}", ${copy.upstream} has "${defaultBranch}"; change it or delete the repository`,
      );
    }
  }

  /** Makes the copy's branches and tags those of the clone; nothing works on the copy before this is done. */
  private async push(repo: string, defaultBranch: string, git: GitOptions): Promise<void> {
    const url = `${this.options.giteaUrl}/${repo}.git`;
    // Alone and first: Gitea may take the first branch pushed to an empty repository as its default branch.
    const branch = `+refs/heads/${defaultBranch}:refs/heads/${defaultBranch}`;
    await runGit([`--git-dir=${CLONE_DIR}`, "push", "--quiet", "--force", url, branch], git);
    // `--prune`: an earlier attempt may have pushed refs the upstream has deleted since.
    const all = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"];
    await runGit([`--git-dir=${CLONE_DIR}`, "push", "--quiet", "--force", "--prune", url, ...all], git);
  }

  private async remove(dir: string): Promise<void> {
    try {
      await rm(dir, { recursive: true, force: true });
    } catch (err) {
      console.warn(`[copies] removing ${dir} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

/** Name of the clone in a copy's temp dir. */
const CLONE_DIR = "repo.git";
/** GitHub answers a missing repository like a private one: it asks for a login. */
const MISSING_REPO = /could not read Username|Authentication failed|repository .*not found|does not appear to be a git repository/i;
