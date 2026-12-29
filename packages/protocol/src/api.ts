// REST response shapes shared by the server (`/api/*`) and the web UI.
// Timestamps are epoch milliseconds.
import { z } from "zod";
import { RunEvent, type Finding, type PushedHead, RunStatus, type StepStatus } from "./events";
import { type FlowDefinition, HarnessModels } from "./flow";
import { type TaskCopies, TaskIntegration, TaskMessage, TaskModels, type TaskScratchRepo, TaskSettings, TaskStatus, TASK_MESSAGE_MAX, TASK_TITLE_MAX } from "./task";
import type { CatalogEntry, ModelEntry, RunnerCapabilities } from "./wire";

/** Origin of a stored flow. `user`: written in the UI; `manager`: created by a task's manager (`taskId` set). */
export type FlowOrigin = "user" | "manager";

/** A stored flow: editable, and startable with `POST /api/flows/:id/runs`. */
export interface FlowRow {
  id: string;
  name: string;
  version: number;
  definition: FlowDefinition;
  createdAt: number;
  updatedAt: number;
  origin: FlowOrigin;
  /** The task whose manager created the flow; null for user flows (and manager flows the user promoted). */
  taskId: string | null;
}

/**
 * A built-in flow's definition without what the task running it decides: its repository, its models and who starts it.
 * `bindings` may still name `harness.*` fields. A `github_pr` step becomes `gitea_pr` when the task's repository is on
 * Gitea.
 */
export type BuiltinFlowDefinition = Omit<FlowDefinition, "workspace" | "harness" | "trigger"> & {
  /** How runs mount the task's repository. */
  workspaceAccess: "ro" | "rw";
};

/** A flow shipped with the server (`isBuiltinFlowId`): read-only, and started only by a task's manager or the server. */
export interface BuiltinFlowRow {
  id: string;
  name: string;
  version: number;
  origin: "builtin";
  /** What it does and who starts it, for users. */
  description: string;
  definition: BuiltinFlowDefinition;
}

/** `GET /api/flows` (stored flows first) and `GET /api/flows/:id`; `origin` tells the two apart. */
export type FlowListItem = FlowRow | BuiltinFlowRow;

export interface RunGitHubInfo {
  installationId?: number;
  repo: string;
  number: number;
  headSha: string;
  baseSha: string;
  checkRunId?: number;
}

/** Where a run's code lives: host workspace path, orchestrator branch, origin repo (`owner/name`) on GitHub or Gitea. */
export interface WorkspaceInfo {
  path: string;
  branch?: string;
  repo?: string;
}

export interface RunRow {
  id: string;
  flowId: string;
  flowName: string;
  flowVersion: number;
  definition: FlowDefinition;
  inputs: Record<string, unknown>;
  status: RunStatus;
  trust: "owner" | "untrusted";
  runnerId: string | null;
  createdBy: string | null;
  triggerKind: "manual" | "github";
  /** Display name: set at creation, or agent-generated from the inputs (`autoName`) once assigned. */
  name: string | null;
  /** The run asked its runner's model for a name; `name` stays null until it reports one. */
  autoName: boolean;
  github: RunGitHubInfo | null;
  error: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** Host workspace (worktree or direct path) the runner prepared, set once the run starts. */
  workspace: WorkspaceInfo | null;
  /** The task the run belongs to: its manager run, or a child run the manager started. */
  taskId: string | null;
  role: "manager" | "worker" | null;
  /** Task child runs: who answers the run's interventions and permission requests. */
  interventionHandler: "user" | "manager" | null;
  /** Last commit the run pushed to its own branch, if any. */
  pushedHead: PushedHead | null;
}

/** `GET /api/runs` returns at most this many rows per page; a full page means there may be more. */
export const RUNS_PAGE_SIZE = 200;

/** Paging cursor for `GET /api/runs?before=`: the last row's sort key, `<createdAt>:<id>`. */
export function runsCursor(row: Pick<RunRow, "createdAt" | "id">): string {
  return `${row.createdAt}:${row.id}`;
}

/**
 * `GET /api/runs` query: `flowId`, `status` (comma list of run statuses), `before` (a `runsCursor`), `q`
 * (case-insensitive substring of the run name or id), `taskId`, and `handler` (`user`: runs whose requests the
 * user answers, i.e. not handled by a task manager, plus every `awaiting_approval` run, since only a person
 * approves; `manager`: runs whose requests a task manager answers). Empty values mean "no filter".
 */
export const RunsQuery = z.object({
  flowId: z.string().optional(),
  status: z
    .string()
    .optional()
    .transform((s) => (s ? s.split(",").filter(Boolean) : []))
    .pipe(z.array(RunStatus))
    .transform((list) => (list.length ? list : undefined)),
  before: z
    .string()
    .optional()
    .transform((s, ctx) => {
      if (!s) return undefined;
      const m = /^(\d+):(.+)$/.exec(s);
      if (!m) {
        ctx.addIssue({ code: "custom", message: "expected <createdAt>:<id>" });
        return z.NEVER;
      }
      return { createdAt: Number(m[1]), id: m[2]! };
    }),
  q: z
    .string()
    .optional()
    .transform((s) => s?.trim() || undefined),
  taskId: z
    .string()
    .optional()
    .transform((s) => s || undefined),
  handler: z
    .enum(["user", "manager", ""])
    .optional()
    .transform((s) => s || undefined),
});
export type RunsQuery = z.infer<typeof RunsQuery>;

/** `PUT /api/runs/:id/handler`: hand a task child run's requests to the user ("Take over") or back to the manager. */
export const SetRunHandlerBody = z.object({ handler: z.enum(["user", "manager"]) });
export type SetRunHandlerBody = z.infer<typeof SetRunHandlerBody>;

/** `PUT /api/runs/:id/models`: the run's new harness models (all roles; replaces the previous set). */
export const SetRunModelsBody = HarnessModels;
export type SetRunModelsBody = z.infer<typeof SetRunModelsBody>;

export interface StepRow {
  runId: string;
  stepId: string;
  idx: number;
  status: StepStatus;
  output: string | null;
  structured: unknown;
  startedAt: number | null;
  finishedAt: number | null;
}

export interface FindingRow extends Finding {
  id: number;
  runId: string;
  stepId: string;
}

export interface RunDetail {
  run: RunRow;
  steps: StepRow[];
  findings: FindingRow[];
}

export interface RunnerRow {
  id: string;
  name: string;
  labels: string[];
  ownerUserId: string | null;
  capabilities: RunnerCapabilities | null;
  lastSeenAt: number | null;
  online: boolean;
  runningJobs: number;
}

export interface CatalogItem extends CatalogEntry {
  runnerIds: string[];
}

export interface Catalog {
  skills: CatalogItem[];
  commands: CatalogItem[];
  /** Gateway models of online runners, merged by id. */
  models: ModelEntry[];
}

/** Error body: `{error}` for single failures, `{errors}` for validation failures. */
export interface ApiError {
  error?: string;
  errors?: string[];
}

/** `GET /api/me`. With `authMode: "none"` there is no user. */
export interface MeResponse {
  authMode: "none" | "github" | "password";
  user: { id: string; login: string } | null;
}

export const MCP_TOKEN_NAME_MAX = 100;
export const MCP_TOKEN_EXPIRY_DAYS_MAX = 3650;

/** `GET /api/mcp-tokens`: the caller's MCP access tokens, newest first; never the token or its hash. */
export const McpTokenRow = z.object({
  id: z.string(),
  name: z.string(),
  createdAt: z.number(),
  /** Written at most once a minute; null until the first use. */
  lastUsedAt: z.number().nullable(),
  /** Null: never expires. */
  expiresAt: z.number().nullable(),
});
export type McpTokenRow = z.infer<typeof McpTokenRow>;

/** `POST /api/mcp-tokens`; without `expiresInDays` the token never expires. */
export const CreateMcpTokenBody = z.object({
  name: z.string().trim().min(1).max(MCP_TOKEN_NAME_MAX),
  expiresInDays: z.number().int().min(1).max(MCP_TOKEN_EXPIRY_DAYS_MAX).optional(),
});
export type CreateMcpTokenBody = z.infer<typeof CreateMcpTokenBody>;

/** Answer to `POST /api/mcp-tokens`: the only time the server returns the plaintext `token`. */
export const CreateMcpTokenResponse = McpTokenRow.extend({ token: z.string() });
export type CreateMcpTokenResponse = z.infer<typeof CreateMcpTokenResponse>;

/**
 * `GET /api/gitea`: the server's Gitea, null when none is configured. Only what the UI needs for links and the
 * workspace picker; the access token never leaves the server.
 */
export interface GiteaInfo {
  /** Base URL without a trailing slash; may carry a path prefix. */
  url: string;
  /** Organization every workspace repository belongs to. */
  org: string;
}

/** `POST /auth/login` (password auth mode); answered with `MeResponse` on success, 401 otherwise. */
export const LoginBody = z.object({ username: z.string(), password: z.string() });
export type LoginBody = z.infer<typeof LoginBody>;

/** Per-browser theme override; the server reads it when serving `/theme.css`. Absent = server default. */
export const THEME_COOKIE = "orch_theme";

/** `GET /api/themes`: theme names (sorted) and the server default (`ui.theme`); null default = follow the OS. */
export interface ThemesResponse {
  themes: string[];
  defaultTheme: string | null;
}

export interface TaskRow {
  id: string;
  title: string;
  status: TaskStatus;
  createdBy: string | null;
  settings: TaskSettings;
  integration: TaskIntegration;
  /** The task's Gitea scratch repository; null until the manager creates it. */
  scratchRepo: TaskScratchRepo | null;
  /** Gitea copies of upstream repositories the server makes for the task (`TaskRepo.copy`), and their state. */
  copies: TaskCopies;
  /** The current (or last) manager run; null before the first one. */
  managerRunId: string | null;
  /** Highest task message seq the manager consumed. */
  inboxAckedSeq: number;
  createdAt: number;
  updatedAt: number;
}

/** `GET /api/tasks/:id`: the task, its whole chat log and its runs (manager runs included), newest first. */
export interface TaskDetail {
  task: TaskRow;
  messages: TaskMessage[];
  runs: RunRow[];
}

/** `POST /api/tasks`: the task and the user's first message (the manager's first inbox item). */
export const CreateTaskBody = z.object({
  title: z.string().trim().min(1).max(TASK_TITLE_MAX).describe("Short title"),
  message: z.string().trim().min(1).max(TASK_MESSAGE_MAX).describe("First chat message: what the manager agent is to do"),
  settings: TaskSettings.describe("Repositories, models and rules of the task"),
});
export type CreateTaskBody = z.infer<typeof CreateTaskBody>;

/** `PATCH /api/tasks/:id`: rename, replace settings, or set the status (`done`/`archived` stop the manager). */
export const UpdateTaskBody = z.object({
  title: z.string().trim().min(1).max(TASK_TITLE_MAX).optional().describe("New title"),
  settings: TaskSettings.optional().describe("Complete new settings; they replace the old ones"),
  /** Applied to the settings as stored then (or to `settings`), so it never undoes a change made meanwhile (`import_repo`). */
  models: TaskModels.optional().describe(
    "Change only managerModels and modelPolicy (left out: no limits) and keep all other settings; a live manager switches models now (or at its next agent turn when its harness must restart), and the policy applies to runs started or retried from now on",
  ),
  status: z.enum(["active", "done", "archived"]).optional().describe("done and archived stop the manager; active reopens the task"),
});
export type UpdateTaskBody = z.infer<typeof UpdateTaskBody>;

/** `POST /api/tasks/:id/messages`: a chat message, or the answer to an `ask_user` question (`answerTo` + `choice`). */
export const PostTaskMessageBody = z
  .object({
    text: z.string().max(TASK_MESSAGE_MAX).default("").describe("The message; leave it out when picking a choice"),
    choice: z.string().min(1).optional().describe("Id of the picked choice of the manager's question; needs answerTo"),
    answerTo: z.number().int().min(1).optional().describe("seq of the question message that choice answers"),
  })
  .refine((b) => b.text.trim() !== "" || b.choice !== undefined, { message: "write a message or pick a choice", path: ["text"] })
  .refine((b) => (b.choice === undefined) === (b.answerTo === undefined), {
    message: "choice and answerTo go together",
    path: ["choice"],
  });
export type PostTaskMessageBody = z.infer<typeof PostTaskMessageBody>;
/** What a client sends: `text` may be left out (it defaults to `""`) for a choice answer. */
export type PostTaskMessageInput = z.input<typeof PostTaskMessageBody>;

/**
 * Items of the task stream `WS /api/tasks/:id/stream?afterSeq=N`; every frame is a JSON array of them.
 * The backlog (messages after `afterSeq`, the task, its runs) comes first, then live items:
 * - `message`: a new chat message (dedupe by `seq`);
 * - `task`: the task row changed (status, settings, manager run, integration);
 * - `run`: a run of the task changed (created or status), as its current row;
 * - `manager`: a live `acp.update` of the current manager run (its working transcript; not replayed).
 */
export const TaskStreamItem = z.discriminatedUnion("t", [
  z.object({ t: z.literal("message"), message: TaskMessage }),
  z.object({ t: z.literal("task"), task: z.custom<TaskRow>((v) => typeof v === "object" && v !== null) }),
  z.object({ t: z.literal("run"), run: z.custom<RunRow>((v) => typeof v === "object" && v !== null) }),
  z.object({ t: z.literal("manager"), event: RunEvent }),
]);
export type TaskStreamItem = z.infer<typeof TaskStreamItem>;

/** `POST /api/runners` `{name, labels?}` → the token is shown once. */
export interface CreateRunnerTokenResponse {
  runnerId: string;
  token: string;
}

/** Raw legacy per-profile guidance preserved by the #163 migration; `guidance` is the original stored JSON value. */
export interface LegacyModelGuidanceRow {
  profileId: string;
  guidance: unknown;
  createdAt: number;
  updatedAt: number;
}

/**
 * `GET /api/model-guidance/legacy`: one bounded page of preserved legacy rows, oldest first. A `guidance` value cut for
 * size carries a cut marker naming the `read_text` source/pointer for its exact value.
 */
export interface LegacyModelGuidancePage {
  items: LegacyModelGuidanceRow[];
  more: boolean;
  next?: { after: string };
}
