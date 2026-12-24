// Pure helpers for where a flow's repository lives: GitHub or the server's own Gitea.
import {
  copyUpstream,
  type FlowDefinition,
  type GiteaInfo,
  GitHubRepoName,
  type GitHubRepoWorkspace,
  type RepoHost,
  STEP_KINDS,
  type StepKind,
  type TaskRepo,
} from "@orch/protocol";

type Workspace = FlowDefinition["workspace"];
type GiteaWorkspace = GitHubRepoWorkspace & { host: "gitea" };

/** Tests for `gitea`, never for "not github": definitions stored before Gitea support have no `host`. */
export function isGitea(ws: Workspace): ws is GiteaWorkspace {
  return ws.kind === "github_repo" && ws.host === "gitea";
}

/** `gitea: org/app` / `github: acme/app`. */
export function workspaceLabel(ws: GitHubRepoWorkspace): string {
  return `${isGitea(ws) ? "gitea" : "github"}: ${ws.repo}`;
}

/** Step kinds offered for the workspace: each host only takes its own pull request step. */
export function stepKindsFor(ws: Workspace): StepKind[] {
  const foreign: StepKind = isGitea(ws) ? "github_pr" : "gitea_pr";
  return STEP_KINDS.filter((kind) => kind !== foreign);
}

/** The workspace kind select's values: the two repository hosts share the kind `github_repo`. */
export type WorkspaceChoice = "local_path" | "github" | "gitea";

export function workspaceChoice(ws: GitHubRepoWorkspace | { kind: "local_path" | "github_checkout" }): WorkspaceChoice {
  if (ws.kind !== "github_repo") return "local_path";
  return isGitea(ws) ? "gitea" : "github";
}

/**
 * Options of the workspace kind select. Gitea is offered when the server has one, and always when the flow already
 * uses it, or the select would show another value. `gitea` is undefined while loading and after a failed request:
 * only null means "not configured".
 */
export function hostOptions(gitea: GiteaInfo | null | undefined, ws: Workspace): { value: WorkspaceChoice; label: string }[] {
  const options: { value: WorkspaceChoice; label: string }[] = [
    { value: "local_path", label: "Local path (on the runner)" },
    { value: "github", label: "GitHub repository (cloned by the runner)" },
  ];
  if (gitea || isGitea(ws)) {
    options.push({ value: "gitea", label: `Gitea repository (${gitea === null ? "not configured on this server" : "cloned by the runner"})` });
  }
  return options;
}

/**
 * Turns the pull request steps of `after` into the kind its host takes when the edit `before` → `after` moved the
 * flow onto or off Gitea. The two kinds have the same fields, so id, fields and bindings stay.
 */
export function convertPrSteps(before: FlowDefinition, after: FlowDefinition): FlowDefinition {
  const toGitea = isGitea(after.workspace);
  if (isGitea(before.workspace) === toGitea) return after;
  return {
    ...after,
    steps: after.steps.map((step) => {
      if (toGitea) return step.kind === "github_pr" ? { ...step, kind: "gitea_pr" } : step;
      return step.kind === "gitea_pr" ? { ...step, kind: "github_pr" } : step;
    }),
  };
}

/** `repo` moved to `host`. Only GitHub repositories have a local clone or can be copied, so both settings go on Gitea. */
export function withRepoHost(repo: TaskRepo, host: RepoHost): TaskRepo {
  if (host !== "gitea") return { ...repo, host };
  const { localPath: _path, copy: _copy, ...rest } = repo;
  return { ...rest, host };
}

/** `repo` with work on a private copy turned on or off. The runner clones the copy itself, so a local clone's path goes. */
export function withCopy(repo: TaskRepo, on: boolean): TaskRepo {
  const { copy: _copy, ...plain } = repo;
  if (!on) return plain;
  const { localPath: _path, ...rest } = plain;
  return { ...rest, copy: true };
}

/** Name of a task's repository in lists: a copy goes by its upstream. */
export function taskRepoLabel(repo: TaskRepo): string {
  return copyUpstream(repo) ?? (repo.host === "gitea" ? `gitea: ${repo.github}` : repo.github);
}

/** `url` when a browser may open it as a link (http(s)), else null: never a `javascript:` href. */
export function httpUrl(url: string): string | null {
  // Not `URL.parse`: it is newer than the oldest browsers the UI supports (README, "Themes").
  const protocol = URL.canParse(url) ? new URL(url).protocol : null;
  return protocol === "http:" || protocol === "https:" ? url : null;
}

export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Page of `name` (`owner/name`) on GitHub; null when it is no repository name. */
export function githubRepoUrl(name: string): string | null {
  return GitHubRepoName.safeParse(name).success ? `https://github.com/${encodePath(name)}` : null;
}

/** Page (and, with `.git`, clone URL) of `repo` (`owner/name`) on the server's Gitea; null without one. */
export function repoUrl(gitea: GiteaInfo | null | undefined, repo: string): string | null {
  const base = gitea && httpUrl(gitea.url);
  return base ? `${base.replace(/\/+$/, "")}/${encodePath(repo)}` : null;
}

export function branchUrl(gitea: GiteaInfo | null | undefined, repo: string, branch: string): string | null {
  const url = repoUrl(gitea, repo);
  return url && `${url}/src/branch/${encodePath(branch)}`;
}

/** Number of the pull request a `gitea_pr` step opened; its output is the PR's URL. */
export function pullNumber(output: string): number | null {
  const match = /\/pulls\/(\d+)$/.exec(output.trim());
  return match ? Number(match[1]) : null;
}

/**
 * Link to a pull request on the configured Gitea. Built from the number alone: the step output's host is Gitea's own
 * `ROOT_URL`, which is run data here and may not be the URL browsers use.
 */
export function pullUrl(gitea: GiteaInfo | null | undefined, repo: string, number: number): string | null {
  const url = repoUrl(gitea, repo);
  return url && `${url}/pulls/${number}`;
}
