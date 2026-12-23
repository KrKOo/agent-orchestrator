import type { TaskScratchRepo, WorkspaceSpec } from "@orch/protocol";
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
  // Gitea names are case-insensitive.
  if (ws.repo.split("/")[0]!.toLowerCase() === config.org.toLowerCase()) return null;
  return `workspace.repo: "${ws.repo}" is not in the configured Gitea organization "${config.org}"`;
}

/**
 * True when `ws` is the scratch repository of `task`: the only `github_repo` workspace a task run may use. `ws` must be
 * the materialized workspace when a run is judged, since an input can set its repository.
 */
export function isTaskScratchWorkspace(task: { scratchRepo: TaskScratchRepo | null }, ws: WorkspaceSpec): boolean {
  if (task.scratchRepo === null || ws.kind !== "github_repo" || ws.host !== "gitea") return false;
  return ws.repo.toLowerCase() === task.scratchRepo.repo.toLowerCase();
}
