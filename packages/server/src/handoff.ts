// Finished work on a Gitea copy, for the user to take to the upstream on GitHub (`TaskHandoff`) and its patch. Both read
// the copy's record, not the task's settings, so they keep working once the task is done or the repository left it.
import { copyKey, GitHubRepoName, storedIntegrationKey, type TaskCopy, type TaskHandoff } from "@orch/protocol";
import type { AppDeps } from "./deps";
import { GiteaError } from "./gitea/api";
import { GITEA_NOT_CONFIGURED, giteaRepoError } from "./gitea/workspace";

export class HandoffError extends Error {
  /** `status`: the HTTP status of the response. */
  constructor(
    message: string,
    readonly status: 404 | 409 | 502 | 504,
  ) {
    super(message);
    this.name = "HandoffError";
  }
}

/** The task's copy of `upstream` (as a request names it) and its final pull request. */
function finishedCopy(deps: AppDeps, taskId: string, upstream: string | undefined): { copy: TaskCopy; finalPr: { number: number; url: string } } {
  const task = deps.tasks.get(taskId);
  if (!task) throw new HandoffError("Task not found", 404);
  const name = GitHubRepoName.safeParse(upstream);
  const key = name.success ? copyKey(name.data) : null;
  if (key === null || !Object.hasOwn(task.copies, key)) throw new HandoffError("The task has no copy of this repository", 404);
  const copy = task.copies[key]!;
  const integration = task.integration[storedIntegrationKey(task.integration, { host: "gitea", github: copy.repo, upstream: copy.upstream })];
  if (!integration?.finalPr) throw new HandoffError(`The work on ${copy.upstream} has no final pull request yet`, 409);
  return { copy, finalPr: integration.finalPr };
}

/** Short and unique per task, without anything that hints at the orchestrator: it ends up in a public fork. */
function idSuffix(taskId: string): string {
  return taskId.slice(-10).toLowerCase();
}

/** A plain file name whatever the upstream is called: it goes into a header and a shell command. */
function patchFileName(taskId: string, upstream: string): string {
  const slug = upstream
    .split("/")[1]!
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-/, "")
    .slice(0, 50)
    .replace(/-$/, "");
  return `${slug === "" ? "" : `${slug}-`}${idSuffix(taskId)}.patch`;
}

export function taskHandoff(deps: AppDeps, taskId: string, upstream: string | undefined): TaskHandoff {
  const { copy, finalPr } = finishedCopy(deps, taskId, upstream);
  const { handoff, baseSha, defaultBranch } = copy;
  if (!handoff || baseSha === undefined || defaultBranch === undefined) {
    throw new HandoffError(
      `The final pull request exists, but no title and description for ${copy.upstream} are stored. Ask the manager in the chat to call open_final_pr again.`,
      409,
    );
  }
  return {
    upstream: copy.upstream,
    title: handoff.title,
    body: handoff.body,
    baseSha,
    defaultBranch,
    branch: `change-${idSuffix(taskId)}`,
    patchFile: patchFileName(taskId, copy.upstream),
    prUrl: finalPr.url,
  };
}

/** The whole patch of the final pull request, whether that is still open or not. */
export async function handoffPatch(
  deps: AppDeps,
  taskId: string,
  upstream: string | undefined,
): Promise<{ patch: Uint8Array<ArrayBuffer>; patchFile: string }> {
  const { copy, finalPr } = finishedCopy(deps, taskId, upstream);
  const config = deps.config.gitea;
  if (!config || !deps.gitea) throw new HandoffError(GITEA_NOT_CONFIGURED, 502);
  const orgError = giteaRepoError(config, copy.repo);
  if (orgError !== null) throw new HandoffError(orgError, 502);
  let patch: Uint8Array<ArrayBuffer>;
  try {
    patch = await deps.gitea.getPullDiff(copy.repo, finalPr.number);
  } catch (err) {
    if (!(err instanceof GiteaError)) throw err;
    throw new HandoffError(err.message, err.code === "timeout" ? 504 : 502);
  }
  if (patch.length === 0) throw new HandoffError(`The final pull request ${finalPr.url} changes nothing`, 409);
  return { patch, patchFile: patchFileName(taskId, copy.upstream) };
}
