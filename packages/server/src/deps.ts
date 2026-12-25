import type { Webhooks } from "@octokit/webhooks";
import type { AssistantService } from "./assistant/service";
import type { ServerConfig } from "./config";
import type { CopyService } from "./copies";
import type { Db } from "./db";
import type { GiteaApi } from "./gitea/api";
import type { GitHubApi } from "./github/api";
import type { CheckReporter } from "./github/checks";
import type { GitHubCredentials } from "./github/credentials";
import type { Hub } from "./hub";
import type { ManagerService } from "./manager";
import type { MatrixService } from "./matrix";
import type { RunService } from "./runs";
import type { Scheduler } from "./scheduler";
import type { ThemeStore } from "./themes";
import type { TaskService } from "./tasks";

/** Everything route and WebSocket handlers need; tests build it around an in-memory DB. */
export interface AppDeps {
  config: ServerConfig;
  db: Db;
  hub: Hub;
  runs: RunService;
  scheduler: Scheduler;
  credentials: GitHubCredentials;
  github: GitHubApi;
  /** Client of the configured Gitea instance; null without a `gitea` config. */
  gitea: GiteaApi | null;
  /** Check-run and review reporting for GitHub-triggered runs. */
  checks: CheckReporter;
  /** Webhook signature verifier; null unless a GitHub App is configured. */
  webhooks: Webhooks | null;
  /** Absolute path of the built web UI (`packages/web/dist`). */
  webDist: string;
  /** Built-in and admin (`ui.themesDir`) theme stylesheets. */
  themes: ThemeStore;
  /** Task chat + manager bookkeeping (issue #34). */
  tasks: TaskService;
  /** Gitea copies of upstream repositories; `main.ts` resumes and stops it. */
  copies: CopyService;
  /** Task projections and inbox delivery; attached to the hub by `createDeps`. */
  manager: ManagerService;
  /** The users' assistant chats; attached to the hub by `createDeps`, started and stopped by `main.ts`. */
  assistant: AssistantService;
  /** Matrix room bridge (issue #66); null without a `matrix` config. `main.ts` starts and stops it. */
  matrix: MatrixService | null;
}
