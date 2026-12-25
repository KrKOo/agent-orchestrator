// What the server tells a user about itself (`/api/me`, `/api/gitea`), shared with the user tools.
import type { GiteaInfo, MeResponse } from "@orch/protocol";
import type { AppDeps } from "./deps";

export function currentUser(deps: Pick<AppDeps, "config">, user: MeResponse["user"]): MeResponse {
  return { authMode: deps.config.auth.mode, user };
}

export function giteaInfo(deps: Pick<AppDeps, "config">): GiteaInfo | null {
  const { gitea } = deps.config;
  // Field by field: the config object also holds the token.
  return gitea ? { url: gitea.url, org: gitea.org } : null;
}
