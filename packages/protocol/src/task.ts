// Tasks: a chat with a long-lived manager agent that plans work and drives child runs (issue #34).
// The manager never implements anything itself: its workspace is read-only and every change it makes
// goes through the scoped manager tools below (MCP in the sandbox → `manager.tool` RPC → server).
import { z } from "zod";
import {
  BranchName,
  GitHubRepoName,
  HarnessModels,
  harnessModelErrors,
  INTERVENTION_MESSAGE_ISSUE,
  InterventionAnswer,
  InterventionChoice,
  interventionMessageValid,
  REPO_RE,
  RepoHost,
  type RepoRef,
  sameRepo,
  wrapUntrustedText,
} from "./flow";
import { ModelPolicy } from "./model-policy";

/** `needs_input`: the manager asked the user something (`ask_user`) or stopped; `done`: completed by the manager or user. */
export const TASK_STATUSES = ["active", "needs_input", "done", "archived"] as const;
export const TaskStatus = z.enum(TASK_STATUSES);
export type TaskStatus = z.infer<typeof TaskStatus>;

/** Max task title length (UTF-16 code units). */
export const TASK_TITLE_MAX = 200;
/** Max length of one chat message the user posts. */
export const TASK_MESSAGE_MAX = 20_000;

/** Most attachments one task can be created with (`CreateTaskBody.attachmentIds`); a distinct limit from the staging API's. */
export const TASK_ATTACHMENT_IDS_MAX = 20;

/** Prefix of every branch the orchestrator owns; the only branches it merges from or force-pushes. */
export const ORCH_BRANCH_PREFIX = "orch/";

/**
 * The integration branch of task `taskId` (one per task and repo, same name in every repo). The whole lowercased
 * ULID: its first 10 characters are only the creation millisecond, so a prefix could be shared by two tasks.
 */
export function integrationBranch(taskId: string): string {
  return `${ORCH_BRANCH_PREFIX}task-${taskId.toLowerCase()}`;
}

/** Name of task `taskId`'s scratch repository in the configured Gitea organization; fixed, so a lost create is found again. */
export function scratchRepoName(taskId: string): string {
  return `scratch-${taskId.toLowerCase()}`;
}

/**
 * One repository of a task. Its runs work on it in exactly one way: in the local clone at `localPath`, or, without
 * one, in a `github_repo` workspace the runner clones itself. On Gitea only the latter: a `local_path` run takes its
 * repository from the clone's `origin` and pushes it with GitHub credentials, and `gitea.token` is tied to the run's
 * `github_repo` workspace, so nothing would authorize (or safely perform) a push from a local clone.
 *
 * A public GitHub repository nobody here may push to is worked on through a private copy on the server's Gitea: a client
 * sends it with `copy: true`, and the server stores the Gitea repository it copies it to, with `upstream` set.
 */
export const TaskRepo = z
  .object({
    /** Where the repository lives. Stored settings are read back unparsed and older ones lack it: compare with `sameRepo`. */
    host: RepoHost.default("github").describe("Where the repository lives: github.com or the server's configured Gitea"),
    /** Repository `owner/name` on `host`; the field predates `host` and keeps its name. */
    github: z
      .string()
      .regex(REPO_RE, 'github must be "owner/name"')
      .refine((r) => r.split("/").every((s) => s !== "." && s !== ".."), "invalid repository")
      .describe('Repository on host, "owner/name"'),
    /** Absolute host path of the local clone on the task owner's runner (must be under its `allowedRoots`). GitHub only. */
    localPath: z
      .string()
      .refine((p) => p.startsWith("/"), "localPath must be absolute")
      .optional()
      .describe("Absolute path of a local clone on the runner's host, inside its allowedRoots; unset: the runner clones the repository. GitHub only"),
    /** Request only, never stored: work on a private Gitea copy of this public GitHub repository. */
    copy: z
      .boolean()
      .optional()
      .describe("Work on a private Gitea copy of this public GitHub repository, so nothing is written to it. The server replaces the entry by the copy"),
    /** The GitHub repository this Gitea one is the task's copy of. Set by the server; clients only send it back. */
    upstream: GitHubRepoName.optional().describe("The GitHub repository this entry is the task's copy of; set by the server, send it back unchanged"),
  })
  .refine((r) => r.host !== "gitea" || r.localPath === undefined, {
    path: ["localPath"],
    message: "a Gitea repository cannot have a localPath; leave it out, the runner clones the repository itself",
  })
  .refine((r) => !r.copy || r.host !== "gitea", { path: ["copy"], message: "only a GitHub repository can be copied" })
  .refine((r) => !r.copy || r.localPath === undefined, {
    path: ["localPath"],
    message: "a repository to copy cannot have a localPath; the runner clones the copy itself",
  })
  .refine((r) => r.upstream === undefined || r.host === "gitea", {
    path: ["upstream"],
    message: "only a copy on Gitea has an upstream; to copy a GitHub repository, set copy instead",
  });
export type TaskRepo = z.infer<typeof TaskRepo>;

export function taskRepoRef(repo: TaskRepo): RepoRef {
  return { host: repo.host === "gitea" ? "gitea" : "github", repo: repo.github };
}

/** The GitHub repository `repo` is (or, with `copy`, will be) a Gitea copy of; null when it is no copy. */
export function copyUpstream(repo: TaskRepo): string | null {
  return repo.upstream ?? (repo.copy ? repo.github : null);
}

/** Key of `upstream`'s entry in `TaskCopies`: GitHub names are case-insensitive. */
export function copyKey(upstream: string): string {
  return upstream.toLowerCase();
}

/**
 * Key of `repo` in `TaskIntegration`: the plain `owner/name` for GitHub, as stored before tasks knew hosts, and
 * `gitea:owner/name` for Gitea (`:` is not possible in a name).
 */
export function integrationKey(repo: TaskRepo): string {
  return repo.host === "gitea" ? `gitea:${repo.github}` : repo.github;
}

/**
 * The key `repo`'s entry in `integration` is (or would be) stored under. Names are case-insensitive (`sameRepo`), and
 * new settings may spell one differently than when the entry was made; the exact spelling wins when both exist.
 */
export function storedIntegrationKey(integration: TaskIntegration, repo: TaskRepo): string {
  const key = integrationKey(repo);
  if (Object.hasOwn(integration, key)) return key;
  return Object.keys(integration).find((k) => k.toLowerCase() === key.toLowerCase()) ?? key;
}

export const NetworkMode = z.enum(["gateway_only", "allowlist", "open"]);

/** Most repositories one task may have. */
export const TASK_REPOS_MAX = 10;

/** The models of a task: what a model profile sets (`taskModelsOf`). */
export const TaskModels = z.object({
  /**
   * Models of the manager agent, and the default models of the built-in flows it starts. Checked like a flow's
   * `harness` models here, so invalid roles are a 400 on the task, not a failure to start its manager.
   */
  managerModels: HarnessModels.superRefine((models, ctx) => {
    for (const message of harnessModelErrors(models, "")) ctx.addIssue({ code: "custom", message });
  }).describe("Models of the manager agent, and the defaults of the built-in flows it starts"),
  /** Models the runs the manager starts may use; without it, any. Runs the user starts are never restricted. */
  modelPolicy: ModelPolicy.optional().describe("Fixed and allowed models of the runs the manager starts; unset: no limits"),
});
export type TaskModels = z.infer<typeof TaskModels>;

export const TaskSettings = z.object({
  /** Repositories the task may touch; the first one is the manager's (read-only) workspace. */
  repos: z
    .array(TaskRepo)
    .min(1, "list at least one repository")
    .max(TASK_REPOS_MAX)
    .superRefine((repos, ctx) => {
      // Two entries of one repository could give it two modes. Several local clones of one were always accepted.
      for (const [i, repo] of repos.entries()) {
        const upstream = copyUpstream(repo);
        if (upstream !== null) {
          // Also next to the upstream itself: work would be split between it and the copy.
          const same = (other: TaskRepo) => {
            const source = copyUpstream(other) ?? (other.host === "gitea" ? null : other.github);
            return source !== null && copyKey(source) === copyKey(upstream);
          };
          if (repos.some((other, j) => j !== i && same(other))) {
            ctx.addIssue({ code: "custom", path: [i], message: `${upstream} is listed more than once; a repository with a copy can only be listed once` });
            continue;
          }
        }
        if (repo.localPath !== undefined) continue;
        if (repos.some((other, j) => j !== i && sameRepo(taskRepoRef(other), taskRepoRef(repo)))) {
          ctx.addIssue({ code: "custom", path: [i], message: `${repo.github} is listed more than once; a repository without localPath can only be listed once` });
        }
      }
    })
    .describe("Repositories the task may work on; the manager reads the first one"),
  /** Who answers child runs' interventions and permission requests by default. */
  interventions: z.enum(["manager", "user"]).default("manager").describe("Who answers the interventions and permission requests of the task's runs"),
  /**
   * `integration`: workers PR into the task's integration branch, the manager merges those and opens one final PR.
   * `direct`: worker PRs go to the default branch. `auto`: the manager picks per `start_run` (`base`).
   */
  merge: z
    .enum(["auto", "integration", "direct"])
    .default("auto")
    .describe(
      "integration: pull requests go into the task's integration branch and one final one into the default branch; direct: into the default branch; auto: the manager picks per run",
    ),
  /** Let the manager merge PRs into the default branch (the final PR). Off: the user merges it. */
  autoMergeFinal: z.boolean().default(false).describe("Let the manager merge the final pull request into the default branch"),
  ...TaskModels.shape,
  /** Network modes the built-in flows and the flows the manager creates may use. */
  allowNetworkModes: z
    .array(NetworkMode)
    .min(1)
    .default(["gateway_only", "allowlist"])
    .describe("Sandbox network modes the built-in flows and the manager's own flows may use"),
  /** Child runs of the task that may be non-terminal at once. */
  maxParallelRuns: z.number().int().min(1).max(20).default(3).describe("Most unfinished runs of the task at once"),
});
export type TaskSettings = z.infer<typeof TaskSettings>;
export type TaskSettingsInput = z.input<typeof TaskSettings>;

/** Per task repo (`integrationKey`): its integration branch once created, and the final PR once opened. */
export const TaskIntegration = z.record(
  z.string(),
  z.object({ branch: z.string(), finalPr: z.object({ number: z.number().int(), url: z.string() }).optional() }),
);
export type TaskIntegration = z.infer<typeof TaskIntegration>;

/** The task's scratch repository on the server's Gitea (`create_scratch_repo`); `repo` is `owner/name`, `url` its page. */
export const TaskScratchRepo = z.object({ repo: z.string(), url: z.string(), defaultBranch: z.string() });
export type TaskScratchRepo = z.infer<typeof TaskScratchRepo>;

const CommitSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/, "invalid commit sha");

/** The private Gitea copy of one upstream; no run works on it before it is `ready`. */
export const TaskCopy = z.object({
  /** `owner/name` on GitHub. */
  upstream: z.string(),
  /** `owner/name` on the server's Gitea. */
  repo: z.string(),
  status: z.enum(["copying", "ready", "failed"]),
  /** New each time copying starts over, so the outcome of an earlier attempt is not taken for this one's. */
  attempt: z.string(),
  /** `failed`: why. May quote git and the hosts. */
  error: z.string().optional(),
  /** `ready`: the default branch, and the upstream commit it was copied at. */
  defaultBranch: BranchName.optional(),
  baseSha: CommitSha.optional(),
  /** Text for the upstream pull request, once the work on the copy is finished (see `TaskHandoff`). */
  handoff: z.object({ title: z.string().min(1), body: z.string() }).optional(),
});
export type TaskCopy = z.infer<typeof TaskCopy>;

/**
 * A task's copies by `copyKey` of the upstream. A `ready` one stays when its repository leaves the task: it exists. One in
 * a Gitea organization the server used before is kept as `gitea:owner/name` once the upstream has a newer copy.
 */
export const TaskCopies = z.record(z.string(), TaskCopy);
export type TaskCopies = z.infer<typeof TaskCopies>;

/** Finished work on a copy, ready for the user to take to the upstream, where the orchestrator cannot push. */
export const TaskHandoff = z.object({
  /** `owner/name` on GitHub. */
  upstream: GitHubRepoName,
  /** Title and body for the upstream pull request. */
  title: z.string().min(1),
  body: z.string(),
  /** Upstream commit that was copied; the patch applies to it. */
  baseSha: CommitSha,
  /** The upstream's default branch. */
  defaultBranch: BranchName,
  /** Suggested branch name for the user's fork. */
  branch: BranchName,
  /** Name of the patch file, not its text. */
  patchFile: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/, "patchFile must be a plain file name"),
  /** The final pull request on Gitea. */
  prUrl: z.url({ protocol: /^https?$/, error: "prUrl must be an http(s) URL" }),
});
export type TaskHandoff = z.infer<typeof TaskHandoff>;

/**
 * What an `event` message reports: a child run finished, waits on an intervention or permission the manager
 * handles, or waits on the user (FYI); `note`: anything else the server tells the manager.
 */
export const TaskEventKind = z.enum(["run_finished", "intervention", "permission", "awaiting_user", "note"]);
export type TaskEventKind = z.infer<typeof TaskEventKind>;

/**
 * One entry of a task's chat log, which is also the manager's inbox: `user` and `event` messages with
 * `seq > tasks.inboxAckedSeq` are not consumed yet. `manager` messages are its replies and `ask_user` questions.
 */
export const TaskMessage = z.object({
  taskId: z.string(),
  seq: z.number().int().min(1),
  role: z.enum(["user", "manager", "event"]),
  /** Event text from untrusted child runs carries its untrusted parts wrapped in `<untrusted_pr_text>`. */
  text: z.string(),
  ts: z.number(),
  /** `event`: the child run it is about. */
  runId: z.string().optional(),
  event: TaskEventKind.optional(),
  /** `manager` question (`ask_user`): buttons the user can answer with. */
  choices: z.array(InterventionChoice).optional(),
  /** `user`: the picked choice id, answering question `answerTo` (its seq). */
  choice: z.string().optional(),
  answerTo: z.number().int().min(1).optional(),
});
export type TaskMessage = z.infer<typeof TaskMessage>;

/**
 * Sent with a manager run's `job.assign`: the manager's first prompt is its step prompt (the system prompt)
 * followed by `brief`, the server-rendered state of the task (settings, child runs ledger, chat history up to
 * the consumed seq). Agent sessions never resume, so this is how a restarted manager picks up where it left off.
 */
export const ManagerContext = z.object({ taskId: z.string(), title: z.string(), brief: z.string() });
export type ManagerContext = z.infer<typeof ManagerContext>;

/** An attachment's id: a ULID (opaque to the agent; never a name or a path). */
export const ATTACHMENT_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;
/** Longest original file name the server accepts; the runner refuses anything longer. */
export const ATTACHMENT_NAME_MAX = 255;
/** Most attachments one listing returns; the runner refuses a longer one. */
export const ATTACHMENTS_MAX = 1000;

/**
 * Metadata of one task attachment, as the server stores it: bytes live outside the database, the task messages and
 * the prompts, so this never carries content. `name` is the user's original file name, untrusted data (it is shown
 * to the agent as text and never used as a path: the runner stores the bytes under the opaque `id`).
 */
export const TaskAttachment = z.object({
  id: z.string().regex(ATTACHMENT_ID_RE),
  name: z.string().min(1).max(ATTACHMENT_NAME_MAX),
  size: z.number().int().min(0),
});
export type TaskAttachment = z.infer<typeof TaskAttachment>;

/** `GET /runner/runs/:runId/attachments`: the run's task's attachments. */
export const TaskAttachmentsResponse = z.object({ attachments: z.array(TaskAttachment).max(ATTACHMENTS_MAX) });
export type TaskAttachmentsResponse = z.infer<typeof TaskAttachmentsResponse>;

/**
 * Per-run workspace and push overrides the server sets on task child runs; flow definitions stay unchanged.
 * Only valid for owner runs with a `local_path` workspace (the branch fields need worktree isolation) or a
 * `github_repo` workspace, whose run repo they act on (`workspaceRoot` is `local_path` only). Remote
 * branches are fetched on the host (never in the sandbox) into `refs/orch/remote/<branch>`, so the user's
 * remote-tracking refs are untouched.
 */
export const RunOverrides = z.object({
  /**
   * The task repo clone the workspace must stay inside. The server checks the path lexically; the runner
   * re-checks the realpathed workspace against the realpathed root, so symlinks cannot leave the task's repos.
   */
  workspaceRoot: z.string().refine((p) => p.startsWith("/"), "workspaceRoot must be absolute").optional(),
  /** Remote branch the worktree starts from instead of `workspace.baseRef`. */
  baseBranch: BranchName.optional(),
  /** More remote branches fetched for the agent (e.g. the rebase target of resolve-conflicts). */
  fetchBranches: z.array(BranchName).max(4).optional(),
  /** Remote branch `git_push` pushes to (and `github_pr`/`gitea_pr` open from) instead of the worktree branch. */
  pushBranch: BranchName.optional(),
  /** `git_push` uses `--force-with-lease` against the push target as this run fetched it; `orch/*` only. */
  forcePush: z.boolean().optional(),
  /** Base branch of `github_pr`/`gitea_pr` steps instead of the step's `base`. */
  prBase: BranchName.optional(),
});
export type RunOverrides = z.infer<typeof RunOverrides>;

/** True when `ov` changes branches (start point, fetches, push or PR target), which needs a worktree. */
export function hasBranchOverrides(ov: RunOverrides): boolean {
  return (
    ov.baseBranch !== undefined ||
    (ov.fetchBranches?.length ?? 0) > 0 ||
    ov.pushBranch !== undefined ||
    ov.forcePush === true ||
    ov.prBase !== undefined
  );
}

/** Host ref a fetched remote branch lands in (see `RunOverrides`). */
export function fetchedBranchRef(branch: string): string {
  return `refs/orch/remote/${branch}`;
}

/**
 * Flow ids of the server's built-in flows (`builtin:manager`, `builtin:resolve-conflicts`, `builtin:implement`,
 * `builtin:investigate`): built per run, never stored in `flows`. `GET /api/flows` shows them as `BuiltinFlowRow`s.
 */
export function isBuiltinFlowId(flowId: string): boolean {
  return flowId.startsWith("builtin:");
}

/** Tag that wraps one inbox event in the manager's prompt (`renderInbox` on the runner). */
export const ORCH_EVENT_TAG = "orch_event";

/**
 * Neutralises opening and closing `tags` inside text that is about to be wrapped in one of them: `<` becomes
 * `&lt;`, so text like `</orch_event>` stays visible but can no longer end its wrapper and pass what follows off
 * as trusted prompt text.
 */
export function escapeTags(text: string, tags: readonly string[]): string {
  return text.replace(new RegExp(`<(\\s*/?\\s*)(${tags.join("|")})`, "gi"), "&lt;$1$2");
}

/**
 * Wraps untrusted data quoted to the manager (child run output, issue text): `wrapUntrustedText` after
 * neutralising both wrappers it sits in, `<untrusted_pr_text>` and the inbox's `<orch_event>`.
 */
export function wrapUntrustedData(text: string): string {
  return wrapUntrustedText(escapeTags(text, ["untrusted_pr_text", ORCH_EVENT_TAG]));
}

// ---- Manager tools ------------------------------------------------------------------------------

/** A task repository named by a tool call. Without `host` the name alone must identify it. */
const REPO_ARGS = {
  repo: z.string().regex(REPO_RE, 'repo must be "owner/name"'),
  host: RepoHost.optional().describe(
    "Where repo lives; only needed when the task has a repository of that name on both GitHub and Gitea, or (get_issue) when the GitHub upstream of a copy and a Gitea repository share the name",
  ),
};
const IssueNumber = z.number().int().min(1);

/**
 * Argument schemas per manager tool. The runner registers each as an MCP tool (`args.shape` is the input
 * schema); the server dispatches the validated `ManagerToolCall`. Every tool is authorized server-side
 * against the calling manager's task: child runs of the task only, the task's repos and its scratch repository only.
 */
export const MANAGER_TOOL_ARGS = {
  list_flows: z.object({}),
  get_flow: z.object({ flowId: z.string().min(1) }),
  validate_flow: z.object({ definition: z.record(z.string(), z.unknown()).describe("Flow definition JSON") }),
  create_flow: z.object({ definition: z.record(z.string(), z.unknown()).describe("Flow definition JSON") }),
  update_flow: z.object({
    flowId: z.string().min(1),
    definition: z.record(z.string(), z.unknown()).describe("Complete new flow definition JSON; it replaces the old one"),
  }),
  start_run: z.object({
    flowId: z.string().min(1),
    inputs: z
      .record(z.string(), z.string())
      .optional()
      .describe("Flow inputs by key (issue inputs take the URL of a GitHub or Gitea issue, pull request inputs a GitHub URL)"),
    name: z.string().min(1).max(120).optional().describe("Short display name of the run"),
    interventions: z.enum(["manager", "user"]).optional().describe("Who answers the run's interventions; defaults to the task setting"),
    base: z
      .enum(["integration", "default"])
      .optional()
      .describe(
        "Branch code runs start from and open PRs into: the task integration branch or the default branch; copies of an upstream always use the integration branch",
      ),
    repo: REPO_ARGS.repo.optional().describe("Built-in flows only: the task repository to work on; needed when the task has several"),
    host: REPO_ARGS.host,
  }),
  list_runs: z.object({}),
  get_run: z.object({ runId: z.string().min(1) }),
  respond_intervention: InterventionAnswer.extend({ runId: z.string().min(1), requestId: z.string().min(1) }).refine(
    interventionMessageValid,
    INTERVENTION_MESSAGE_ISSUE,
  ),
  respond_permission: z.object({ runId: z.string().min(1), requestId: z.string().min(1), optionId: z.string().min(1).nullable() }),
  cancel_run: z.object({ runId: z.string().min(1) }),
  retry_run: z.object({ runId: z.string().min(1), fromStepId: z.string().min(1).optional() }),
  create_scratch_repo: z.object({}),
  import_repo: z.object({ repo: GitHubRepoName.describe('Public GitHub repository, "owner/name"') }),
  create_issue: z.object({ ...REPO_ARGS, title: z.string().min(1).max(256), body: z.string().max(60_000) }),
  get_issue: z.object({ ...REPO_ARGS, number: IssueNumber }),
  comment_issue: z.object({ ...REPO_ARGS, number: IssueNumber, body: z.string().min(1).max(60_000) }),
  get_pr_status: z.object({ ...REPO_ARGS, number: IssueNumber }),
  merge_pr: z.object({ ...REPO_ARGS, number: IssueNumber }),
  resolve_conflicts: z.object({ ...REPO_ARGS, number: IssueNumber }),
  open_final_pr: z.object({
    ...REPO_ARGS,
    title: z.string().min(1).max(256),
    body: z.string().max(60_000),
    closes: z.array(IssueNumber).max(100).default([]).describe("Issue numbers the final PR closes"),
  }),
  ask_user: z.object({
    question: z.string().min(1).max(TASK_MESSAGE_MAX),
    choices: z.array(InterventionChoice).min(2).max(8).optional(),
  }),
  complete_task: z.object({ summary: z.string().min(1).max(TASK_MESSAGE_MAX) }),
} as const;

export type ManagerToolName = keyof typeof MANAGER_TOOL_ARGS;
export const MANAGER_TOOL_NAMES = Object.keys(MANAGER_TOOL_ARGS) as ManagerToolName[];

export const MANAGER_TOOL_DESCRIPTIONS: Record<ManagerToolName, string> = {
  list_flows:
    "List what you can start, as { flows, models }. flows: the user's flows (origin user), built-in flows (origin builtin, with a description and the task repositories they work on in repos) and the ones this task created (origin manager). Each input has its type, default, select options and, in sets, the flow fields it replaces with the current value an empty input keeps (no current: the field is unset and its default applies, for sandbox.cpus and sandbox.memoryMb the runner's); fixed there means the task's model policy sets the field to that model, whatever the input says. models: the model ids online runners offer and the task's model policy allows, for model inputs.",
  get_flow: "Get one flow's full definition. A built-in flow (builtin:implement, builtin:investigate) is shown as built for the task's first repository.",
  validate_flow: "Validate a flow definition without saving it; returns the errors.",
  create_flow:
    "Save a new flow for this task. Its workspace must be the one your brief lists for a task repository (kind local_path inside its local clone, or kind github_repo when the runner clones it), or the task's scratch repository (kind github_repo, host gitea); it cannot have a GitHub trigger. Make it reusable: name the kind of work and take the task text, issue, models and limits as inputs. Leave sandbox.cpus and sandbox.memoryMb unset, so the runner's defaults apply, unless the work is expected to be demanding. Returns warnings (the flow is saved anyway) when it opens a pull request without a loop step before it that stops on a value or an answer, and when it has no inputs.",
  update_flow:
    "Replace the definition of a flow this task created, with the same checks and warnings as create_flow; its version goes up. Runs already started keep their own copy. User flows, built-in flows and other tasks' flows cannot be changed.",
  start_run:
    "Start a child run of a flow from list_flows. A built-in flow works on the task repository in repo (and host), needed only when the task has several; stored flows refuse repo, their workspace names the repository. Code-changing runs (a writable worktree of a local clone, or a writable github_repo workspace of a task repository) start from and open PRs into the task integration branch (base: integration) or the default branch (base: default), whatever workspace.baseRef says. On a task's copy of an upstream they always use the integration branch, in every merge mode. Runs on the scratch repository ignore base: they start from workspace.baseRef and push their own branch. Refused when the run would use a model the task's model policy does not allow. Returns the run id and the models the run really uses.",
  list_runs: "List this task's child runs with status, PR links, pushed scratch branches and errors.",
  get_run:
    "Get one child run with its step statuses, outputs, submitted results and pushed scratch branch. output is all text of a step, narration included, cut after 4000 characters; structured holds the fields the step submitted, each cut on its own: read results there. The run_finished event quotes only the start of outputs.",
  respond_intervention:
    "Answer a child run's intervention: message (chat with a session), continue (with choice on gates with choices), repeat (ask loops) or cancel.",
  respond_permission: "Answer a child run's permission request with one of its option ids (null rejects).",
  cancel_run: "Cancel a child run.",
  retry_run:
    "Retry a failed or cancelled child run, from its first unfinished step or from fromStepId. A retry past the first step keeps the workspace with all changes made so far, and loops count their rounds from 1 again; from the first step the run starts over. The run keeps its models, so it is refused when the task's model policy no longer allows them; the user can still retry it.",
  create_scratch_repo:
    "Create this task's private scratch repository on the internal Gitea, for single-use scripts and outputs child runs share, or return it when it exists.",
  import_repo:
    "Add a private Gitea copy of a public GitHub repository to this task, to work on it without ever writing to it. Returns at once with the copy's name and status; an event tells you when copying is done or failed, and no run can use the copy before. A repeat call returns the current status and does not retry a failed copy.",
  create_issue: "Create an issue in a task repository (GitHub or Gitea).",
  get_issue:
    "Read an issue of a task repository, on Gitea with its latest comments, or of the GitHub upstream of one of the task's copies (the only tool that takes an upstream).",
  comment_issue: "Comment on an issue or pull request of a task repository.",
  get_pr_status: "Pull request state: mergeable, mergeable_state, head/base branches and check results.",
  merge_pr: "Squash-merge an orchestrator PR (head orch/*) into the task integration branch. Never merges the final PR of a copy of an upstream.",
  resolve_conflicts:
    "Start the built-in resolve-conflicts run on an orchestrator PR: rebases its branch onto the PR base, resolves conflicts, runs checks and force-pushes. On Gitea it re-reads the PR first and only starts when it is still dirty or behind, or unknown and outdated (use it then when merge_pr was refused). Its models follow the task's model policy.",
  open_final_pr:
    "Open (once) the final PR from the task integration branch into the default branch; lists Closes #n for each issue. On a copy of an upstream, title and body are also the text of the pull request the user opens upstream: write them for its maintainers. A repeat call there updates that text, not the PR.",
  ask_user: "Ask the user a question (optionally with choice buttons). Their answer arrives as a user message.",
  complete_task: "Mark the task done with a short summary for the user.",
};

export const ManagerToolCall = z.discriminatedUnion("name", [
  z.object({ name: z.literal("list_flows"), args: MANAGER_TOOL_ARGS.list_flows }),
  z.object({ name: z.literal("get_flow"), args: MANAGER_TOOL_ARGS.get_flow }),
  z.object({ name: z.literal("validate_flow"), args: MANAGER_TOOL_ARGS.validate_flow }),
  z.object({ name: z.literal("create_flow"), args: MANAGER_TOOL_ARGS.create_flow }),
  z.object({ name: z.literal("update_flow"), args: MANAGER_TOOL_ARGS.update_flow }),
  z.object({ name: z.literal("start_run"), args: MANAGER_TOOL_ARGS.start_run }),
  z.object({ name: z.literal("list_runs"), args: MANAGER_TOOL_ARGS.list_runs }),
  z.object({ name: z.literal("get_run"), args: MANAGER_TOOL_ARGS.get_run }),
  z.object({ name: z.literal("respond_intervention"), args: MANAGER_TOOL_ARGS.respond_intervention }),
  z.object({ name: z.literal("respond_permission"), args: MANAGER_TOOL_ARGS.respond_permission }),
  z.object({ name: z.literal("cancel_run"), args: MANAGER_TOOL_ARGS.cancel_run }),
  z.object({ name: z.literal("retry_run"), args: MANAGER_TOOL_ARGS.retry_run }),
  z.object({ name: z.literal("create_scratch_repo"), args: MANAGER_TOOL_ARGS.create_scratch_repo }),
  z.object({ name: z.literal("import_repo"), args: MANAGER_TOOL_ARGS.import_repo }),
  z.object({ name: z.literal("create_issue"), args: MANAGER_TOOL_ARGS.create_issue }),
  z.object({ name: z.literal("get_issue"), args: MANAGER_TOOL_ARGS.get_issue }),
  z.object({ name: z.literal("comment_issue"), args: MANAGER_TOOL_ARGS.comment_issue }),
  z.object({ name: z.literal("get_pr_status"), args: MANAGER_TOOL_ARGS.get_pr_status }),
  z.object({ name: z.literal("merge_pr"), args: MANAGER_TOOL_ARGS.merge_pr }),
  z.object({ name: z.literal("resolve_conflicts"), args: MANAGER_TOOL_ARGS.resolve_conflicts }),
  z.object({ name: z.literal("open_final_pr"), args: MANAGER_TOOL_ARGS.open_final_pr }),
  z.object({ name: z.literal("ask_user"), args: MANAGER_TOOL_ARGS.ask_user }),
  z.object({ name: z.literal("complete_task"), args: MANAGER_TOOL_ARGS.complete_task }),
]);
export type ManagerToolCall = z.infer<typeof ManagerToolCall>;
export type ManagerToolCallOf<N extends ManagerToolName> = Extract<ManagerToolCall, { name: N }>;
