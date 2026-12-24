// One interface over the two repository hosts, so callers (the manager tools above all) authorize a repository once and
// never branch on where it lives. It authorizes nothing itself, except that a Gitea repository must be in the
// configured organization.
import { REPO_RE, type CreateCommentResult, type CreatePullRequestResult, type RepoHost, type RepoRef } from "@orch/protocol";
import type { GiteaConfig } from "./config";
import type { AppDeps } from "./deps";
import { GiteaError, type GiteaIssue } from "./gitea/api";
import { GITEA_NOT_CONFIGURED, giteaRepoError } from "./gitea/workspace";
import { GitHubError, parseIssueUrl, type CreatePullRequest, type PullStatus } from "./github/api";
import type { TokenAccess } from "./github/credentials";

export interface RepoIssue {
  url: string;
  number: number;
  title: string;
  body: string;
  /** The conversation, oldest first; only Gitea's issue read includes it. */
  comments?: GiteaIssue["comments"];
}

/** The calls on one repository; see `GitHubApi` and `GiteaApi` for each. */
export interface RepoApi {
  getIssue(number: number): Promise<RepoIssue>;
  createIssue(issue: { title: string; body: string }): Promise<{ url: string; number: number }>;
  isPullRequest(number: number): Promise<boolean>;
  createIssueComment(number: number, body: string): Promise<CreateCommentResult>;
  getDefaultBranch(): Promise<string>;
  getBranchSha(branch: string): Promise<string | null>;
  createBranch(branch: string, sha: string): Promise<void>;
  getPullStatus(number: number): Promise<PullStatus>;
  /** `getPullStatus` for acting on a conflict: a `dirty` that may only be an unfinished check is read again first. */
  getSettledPullStatus(number: number): Promise<PullStatus>;
  mergePullRequest(number: number, opts: { method: "squash"; sha: string }): Promise<{ sha: string }>;
  findOpenPull(head: string, base: string): Promise<{ number: number; url: string } | null>;
  createPullRequest(pr: Omit<CreatePullRequest, "repo">): Promise<CreatePullRequestResult>;
}

/**
 * The client for `ref`, picked by its host. The GitHub token for `access` is fetched here, so a caller that re-checks
 * its authorization right before a write has no further wait between the check and the request. Gitea has one token for
 * everything, so `access` limits nothing there.
 */
export async function repoApi(
  deps: Pick<AppDeps, "config" | "credentials" | "github" | "gitea">,
  ref: RepoRef,
  access: TokenAccess,
): Promise<RepoApi> {
  return ref.host === "gitea" ? giteaRepoApi(deps, ref.repo) : githubRepoApi(deps, ref.repo, access);
}

/**
 * An issue of a copy's GitHub upstream, read anonymously. The only API call made there: the upstream is not the task's
 * repository, so no token may ever be asked for it.
 */
export function getUpstreamIssue(deps: Pick<AppDeps, "github">, upstream: string, number: number): Promise<RepoIssue> {
  return deps.github.getIssue({ repo: upstream, number }, null);
}

async function githubRepoApi(deps: Pick<AppDeps, "credentials" | "github">, repo: string, access: TokenAccess): Promise<RepoApi> {
  const { github } = deps;
  const token = await deps.credentials.tokenFor(repo, access);
  const getPullStatus = (number: number) => github.getPullStatus(token, repo, number);
  return {
    getIssue: (number) => github.getIssue({ repo, number }, token),
    createIssue: (issue) => github.createIssue(token, repo, issue),
    isPullRequest: (number) => github.isPullRequest(token, repo, number),
    createIssueComment: (number, body) => github.createIssueComment(token, repo, number, body),
    getDefaultBranch: () => github.getDefaultBranch(token, repo),
    getBranchSha: (branch) => github.getBranchSha(token, repo, branch),
    createBranch: (branch, sha) => github.createBranch(token, repo, branch, sha),
    getPullStatus,
    // GitHub reports a running check as `unknown`, never as `dirty`.
    getSettledPullStatus: getPullStatus,
    mergePullRequest: (number, opts) => github.mergePullRequest(token, repo, number, opts),
    findOpenPull: (head, base) => github.findOpenPull(token, repo, head, base),
    createPullRequest: (pr) => github.createPullRequest(token, { repo, ...pr }),
  };
}

function giteaRepoApi(deps: Pick<AppDeps, "config" | "gitea">, repo: string): RepoApi {
  const { gitea } = deps;
  const config = deps.config.gitea;
  if (!config || !gitea) throw new GiteaError(GITEA_NOT_CONFIGURED, 400);
  const orgError = giteaRepoError(config, repo);
  if (orgError !== null) throw new GiteaError(orgError, 400);
  // Links on the configured URL: Gitea builds its own from ROOT_URL, which may differ, and an issue link must parse
  // again as a run input (`parseIssueRef`).
  const at = <T extends { number: number; url: string }>(kind: "issues" | "pulls", item: T): T => ({
    ...item,
    url: `${config.url}/${repo}/${kind}/${item.number}`,
  });
  return {
    getIssue: async (number) => at("issues", await gitea.getIssue({ repo, number })),
    createIssue: async (issue) => at("issues", await gitea.createIssue(repo, issue)),
    isPullRequest: (number) => gitea.isPullRequest(repo, number),
    createIssueComment: async (number, body) => {
      const { url } = await gitea.createIssueComment(repo, number, body);
      // Gitea redirects `/issues/<n>` of a pull request to it; the browser keeps the fragment.
      return { url: at("issues", { number, url }).url + new URL(url).hash };
    },
    getDefaultBranch: () => gitea.getDefaultBranch(repo),
    getBranchSha: (branch) => gitea.getBranchSha(repo, branch),
    createBranch: (branch, sha) => gitea.createBranch(repo, branch, sha),
    getPullStatus: async (number) => at("pulls", await gitea.getPullStatus(repo, number)),
    getSettledPullStatus: async (number) => at("pulls", await gitea.getSettledPullStatus(repo, number)),
    mergePullRequest: (number, opts) => gitea.mergePullRequest(repo, number, opts),
    findOpenPull: async (head, base) => {
      const open = await gitea.findOpenPull(repo, head, base);
      return open && at("pulls", open);
    },
    createPullRequest: async (pr) => at("pulls", await gitea.createPullRequest({ repo, ...pr })),
  };
}

/**
 * `createPullRequest`, except that an open pull request from the same head into the same base is returned as it is
 * instead of failing: a run retried from its first step has opened its own already.
 */
export async function ensurePullRequest(api: RepoApi, pr: Parameters<RepoApi["createPullRequest"]>[0]): Promise<CreatePullRequestResult> {
  // Resolved here, not by the client, so creation and lookup use the same base for a single request.
  const base = pr.base ?? (await api.getDefaultBranch());
  try {
    return await api.createPullRequest({ ...pr, base });
  } catch (err) {
    // GitHub's 422 also stands for other validation errors, so only a pull request that is found makes it a duplicate.
    const maybeDuplicate = (err instanceof GitHubError && err.status === 422) || (err instanceof GiteaError && err.status === 409);
    const open = maybeDuplicate ? await api.findOpenPull(pr.head, base).catch(() => null) : null;
    if (open) return open;
    throw err;
  }
}

/** The host refused a merge: 405 for an unmergeable pull request, 409 for a conflict or a head that moved. */
export function isMergeRefusal(err: unknown): err is GitHubError | GiteaError {
  return (err instanceof GitHubError || err instanceof GiteaError) && (err.status === 405 || err.status === 409);
}

/** The issue behind a github.com URL or one under the configured Gitea's URL, or null. */
export function parseIssueRef(gitea: GiteaConfig | null, url: string): { host: RepoHost; repo: string; number: number } | null {
  const github = parseIssueUrl(url);
  if (github) return { host: "github", ...github };
  const text = url.trim();
  if (!gitea || !text.startsWith(`${gitea.url}/`)) return null;
  const m = /^([^/?#]+\/[^/?#]+)\/issues\/(\d+)(?:[/?#].*)?$/.exec(text.slice(gitea.url.length + 1));
  return m && REPO_RE.test(m[1]!) ? { host: "gitea", repo: m[1]!, number: Number(m[2]) } : null;
}

/**
 * Number of the pull request in `repo` a `gitea_pr` step's output names, or null. Only path and number count: the host
 * in it may be Gitea's own ROOT_URL.
 */
export function giteaPullNumber(url: string, repo: string): number | null {
  const m = /\/([^/?#]+\/[^/?#]+)\/pulls\/(\d+)$/.exec(url.trim());
  return m && m[1]!.toLowerCase() === repo.toLowerCase() ? Number(m[2]) : null;
}
