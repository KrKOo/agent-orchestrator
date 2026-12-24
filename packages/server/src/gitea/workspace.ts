import { copyKey, sameRepo, type TaskScratchRepo, type WorkspaceSpec } from "@orch/protocol";
import { createHash } from "node:crypto";
import type { GiteaConfig } from "../config";

export const GITEA_NOT_CONFIGURED = 'Gitea is not configured on this server (server config "gitea")';

/**
 * Why a run with workspace `ws` cannot use this server's Gitea, or null when it can or does not need it. `ws` must
 * be the materialized workspace, since an input can set its repository. Flows are saved without this check: only
 * runs need the instance.
 */
export function giteaWorkspaceError(config: GiteaConfig | null, ws: WorkspaceSpec): string | null {
  if (ws.kind !== "github_repo" || ws.host !== "gitea") return null;
  if (!config) return GITEA_NOT_CONFIGURED;
  const error = giteaRepoError(config, ws.repo);
  return error === null ? null : `workspace.repo: ${error}`;
}

/** Why the server must not touch `repo` (`owner/name`) on its Gitea, or null when it is in the configured organization. */
export function giteaRepoError(config: GiteaConfig, repo: string): string | null {
  // Gitea names are case-insensitive.
  if (repo.split("/")[0]!.toLowerCase() === config.org.toLowerCase()) return null;
  return `"${repo}" is not in the configured Gitea organization "${config.org}"`;
}

/**
 * Name of task `taskId`'s copy of `upstream` in the configured organization. Derived, so a retry finds the repository
 * an earlier attempt created, and at most 93 characters (Gitea allows 100). The slug is for people; the hash tells
 * apart upstreams with the same slug.
 */
export function copyRepoName(taskId: string, upstream: string): string {
  const key = copyKey(upstream);
  const slug = key.replace(/[^a-z0-9]+/g, "-").replace(/^-/, "").slice(0, 50).replace(/-$/, "");
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 10);
  return `copy-${taskId.toLowerCase()}-${slug}-${hash}`;
}

/** Whether `repo` (`owner/name`) is named like some task's copy (`copyRepoName`). */
export function isCopyRepoName(repo: string): boolean {
  return /\/copy-[0-9a-z]{26}-[a-z0-9-]+-[0-9a-f]{10}$/i.test(repo);
}

/**
 * True when `ws` is the scratch repository of `task`: with the task's own Gitea repositories, the only Gitea workspace
 * a task run may use. `ws` must be the materialized workspace when a run is judged, since an input can set its
 * repository.
 */
export function isTaskScratchWorkspace(task: { scratchRepo: TaskScratchRepo | null }, ws: WorkspaceSpec): boolean {
  if (task.scratchRepo === null || ws.kind !== "github_repo") return false;
  return sameRepo(ws, { host: "gitea", repo: task.scratchRepo.repo });
}
