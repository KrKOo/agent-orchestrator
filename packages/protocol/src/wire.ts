import { z } from "zod";
import { PushedHead, RunEvent, RunStatus } from "./events";
import { FlowDefinition, HarnessModels, InterventionAction } from "./flow";
import { ManagerContext, ManagerToolCall, RunOverrides, TaskMessage } from "./task";

/**
 * 2: runners send `replayed` after the welcome replay; the server assigns no jobs before it.
 * 3: pull requests are flow inputs (`github_pull_request`), `github_comment` steps and the `github.createComment` RPC.
 * 4: loop steps, `loop.repeat`, skipped steps (and the `repeat` intervention action).
 * 5: condition steps, intervention choices (`intervention.respond.choice`).
 * 6: server→runner RPCs are a union (`job.setModels` switches a live run's models), `run.models` events.
 * 7: `git_snapshot` steps.
 * 8: typed inputs (select/model/path/number/boolean) and bindings.
 * 9: tasks: manager runs (`AssignedRun.manager`, `manager.inbox`, `manager.tool` RPC, `manager.*` events),
 *    per-run `overrides`, `maxManagers` capability.
 * 10: `github_repo` workspaces (an older runner cannot parse a `job.assign` carrying one).
 * 11: `github_repo` workspaces on Gitea (`host`; an older runner would clone the GitHub repository of that name),
 *     `gitea.token` and `gitea.createPullRequest` RPCs.
 * 12: `run.pushed` events and `AssignedRun.pushedHead` (a step-0 retry on another runner can replace the run's branch).
 * 13: manager runs on a read-only `github_repo` workspace (an older runner rejects them).
 * 14: task repositories on Gitea: manager tools take `host` (an older runner drops it, so a manager could not name a
 *     repository both hosts have).
 * 15: manager tool `update_flow`, and `repo`/`host` of `start_run` (an older runner offers neither: it registers the
 *     tools and drops unknown arguments by its own schemas, so the manager's prompt would name a tool it lacks).
 * 16: `step.input` events (an older server drops the whole `job.events` batch carrying one).
 *    `AssignedRun.taskAttachments` (below) is additive and needs no bump: an older runner drops the unknown key and
 *    offers no attachment tools, an older server never sends it.
 */
export const WIRE_PROTOCOL = 16;

export const CatalogEntry = z.object({ name: z.string(), description: z.string() });
export type CatalogEntry = z.infer<typeof CatalogEntry>;

/** One routable model advertised by a runner's gateway (`provider/model` id plus display name). */
export const ModelEntry = z.object({ id: z.string(), name: z.string() });
export type ModelEntry = z.infer<typeof ModelEntry>;

/**
 * Sandbox backends a runner can host runs in (advertised in hello). Runs do not pick one: a flow's
 * `sandbox.provider` is always "docker" (container sandbox), and placement goes through `runnerLabels`.
 */
export const SandboxProviderId = z.enum(["docker", "kubernetes"]);
export type SandboxProviderId = z.infer<typeof SandboxProviderId>;

export const RunnerCapabilities = z.object({
  labels: z.array(z.string()),
  /** Non-manager runs at once; manager runs (tasks) do not count against it (see `maxManagers`). */
  maxConcurrentJobs: z.number().int().min(1),
  /**
   * Manager runs at once. Separate from `maxConcurrentJobs`: a manager waits on child runs for its whole
   * life, so on a one-slot runner sharing the cap would deadlock it against its own children.
   */
  maxManagers: z.number().int().min(0).default(1),
  allowedRoots: z.array(z.string()),
  harnesses: z.array(z.object({ id: z.string(), version: z.string() })),
  /** Optional on the wire (defaults empty) so pre-model runners still parse; runners advertise it in hello. */
  models: z.array(ModelEntry).default([]),
  sandboxProviders: z.array(SandboxProviderId),
  acceptUntrusted: z.boolean(),
  skills: z.array(CatalogEntry),
  commands: z.array(CatalogEntry),
});
export type RunnerCapabilities = z.infer<typeof RunnerCapabilities>;

export const AssignedRun = z.object({
  runId: z.string(),
  trust: z.enum(["owner", "untrusted"]),
  definition: FlowDefinition,
  /** Resolved inputs: `github_issue` inputs are `GitHubIssueInput`, `github_pull_request` inputs `PullRequestInput` objects. */
  inputs: z.record(z.string(), z.unknown()),
  /** The run's pull request (flows with a `github_pull_request` input); the runner checks out `headSha` on the host. */
  github: z
    .object({ repo: z.string(), number: z.number().int(), headSha: z.string(), baseSha: z.string() })
    .optional(),
  /** Present on retry: the run restarts at `fromStepIdx` with prior succeeded step outputs preloaded. */
  resume: z
    .object({
      fromStepIdx: z.number().int().min(0),
      /** Outputs of succeeded steps before the cursor, in step order. */
      prior: z.array(z.object({ stepId: z.string(), output: z.string(), structured: z.unknown().optional() })),
    })
    .optional(),
  /**
   * First event seq of this attempt (absent on fresh runs). The runner drops the run's pending outbox rows
   * (they belong to the previous attempt) and continues its seq counter at `max(own counter + 1, seqFrom)`.
   */
  seqFrom: z.number().int().min(1).optional(),
  /**
   * Present when the run has no name yet and `autoName` was requested: the runner asks the harness
   * model this prompt headlessly (`omp -p --no-session`) and reports the answer as a `run.name` event.
   * Stripped by older runners' zod schemas; a failed naming attempt never fails the run.
   */
  namePrompt: z.string().min(1).optional(),
  /** Present on manager runs: the runner runs the manager loop (see `ManagerContext`) instead of the steps. */
  manager: z.object({ taskId: z.string(), context: ManagerContext }).optional(),
  /** Workspace and push overrides of task child runs (see `RunOverrides`). */
  overrides: RunOverrides.optional(),
  /**
   * The run's task has a model policy: the harness must not choose models of its own, neither for an unset review role
   * (`modelRoles.slow`, which then uses `model`) nor when one of the run's models fails. Stripped by older runners, which
   * leave both to the harness.
   */
  strictModels: z.boolean().optional(),
  /**
   * The task has attachments the runner may fetch on demand (issue #157): only owner-trust manager or worker runs
   * with a taskId carry it. Additive and optional, so older runners drop it and still run the task without files.
   */
  taskAttachments: z.literal(true).optional(),
  /**
   * Last `run.pushed` of the run: what it left on its own branch. A retry from step 0 may land on a runner without
   * the previous attempt's run dir, and needs the sha as the lease for replacing that branch.
   */
  pushedHead: PushedHead.optional(),
  /**
   * The run's task has attachments: the runner offers `list_task_attachments` and `download_task_attachment` on
   * the run's MCP server (manager and child runs alike). Absent: no such tools, as before. Only ever `true`, so
   * a literal: nothing but the flag travels with the assignment, the runner fetches metadata and bytes itself.
   */
  taskAttachments: z.literal(true).optional(),
});
export type AssignedRun = z.infer<typeof AssignedRun>;

// ---- RPC methods -------------------------------------------------------------

export const GitHubTokenParams = z.object({
  runId: z.string(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  access: z.enum(["read", "write"]),
});
export type GitHubTokenParams = z.infer<typeof GitHubTokenParams>;
export interface GitHubTokenResult {
  token: string;
}

export const CreatePullRequestParams = z.object({
  runId: z.string(),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/),
  head: z.string().min(1),
  base: z.string().min(1).nullable(),
  title: z.string().min(1),
  body: z.string(),
  draft: z.boolean(),
});
export type CreatePullRequestParams = z.infer<typeof CreatePullRequestParams>;
export interface CreatePullRequestResult {
  url: string;
  number: number;
}

/** Both hosts take the same token and pull request params; `gitea.*` is valid only for a run on a Gitea workspace. */
export const GiteaTokenParams = GitHubTokenParams;
export type GiteaTokenParams = z.infer<typeof GiteaTokenParams>;
export interface GiteaTokenResult {
  token: string;
  /** Base URL of the Gitea instance, from the server config; no trailing slash. */
  url: string;
}

/**
 * Posts the body of `github_comment` step `stepId`; the server resolves the target issue or pull request
 * from the step's `target` input as stored with the run, never from the runner.
 */
export const CreateCommentParams = z.object({
  runId: z.string(),
  stepId: z.string(),
  body: z.string(),
});
export type CreateCommentParams = z.infer<typeof CreateCommentParams>;
export interface CreateCommentResult {
  url: string;
}

export const FsListParams = z.object({ path: z.string() });
export type FsListParams = z.infer<typeof FsListParams>;
export interface FsListResult {
  path: string;
  entries: { name: string; path: string; isDir: true; isGitRepo: boolean }[];
}

/** Replaces the harness models of run `runId`, which the runner holds; resolves once the change is accepted. */
export const JobSetModelsParams = z.object({ runId: z.string(), models: HarnessModels });
export type JobSetModelsParams = z.infer<typeof JobSetModelsParams>;
export interface JobSetModelsResult {
  /** `restart`: the harness reloads before its next agent turn; `live`: in effect already. */
  applied: "live" | "restart";
}

/** Server→runner RPC methods with their params and results. */
export interface ServerRpcMethods {
  "fs.list": { params: FsListParams; result: FsListResult };
  "job.setModels": { params: JobSetModelsParams; result: JobSetModelsResult };
}
export type ServerRpcMethod = keyof ServerRpcMethods;

const RpcResult = z.union([
  z.object({ t: z.literal("rpc.result"), rpcId: z.string(), ok: z.literal(true), result: z.unknown() }),
  z.object({ t: z.literal("rpc.result"), rpcId: z.string(), ok: z.literal(false), error: z.string() }),
]);
export type RpcResult = z.infer<typeof RpcResult>;

/**
 * A manager agent's tool call, forwarded by the runner holding manager run `runId`. The server authorizes it
 * against the run's task; the result is the tool's JSON result (the runner hands it to the agent as text).
 */
export const ManagerToolParams = z.object({ runId: z.string(), call: ManagerToolCall });
export type ManagerToolParams = z.infer<typeof ManagerToolParams>;

// ---- Runner → server -----------------------------------------------------------

export const RunnerRpcCall = z.discriminatedUnion("method", [
  z.object({ t: z.literal("rpc.call"), rpcId: z.string(), method: z.literal("github.token"), params: GitHubTokenParams }),
  z.object({
    t: z.literal("rpc.call"),
    rpcId: z.string(),
    method: z.literal("github.createPullRequest"),
    params: CreatePullRequestParams,
  }),
  z.object({ t: z.literal("rpc.call"), rpcId: z.string(), method: z.literal("github.createComment"), params: CreateCommentParams }),
  z.object({ t: z.literal("rpc.call"), rpcId: z.string(), method: z.literal("gitea.token"), params: GiteaTokenParams }),
  /** `base: null`: the repository's default branch. */
  z.object({ t: z.literal("rpc.call"), rpcId: z.string(), method: z.literal("gitea.createPullRequest"), params: CreatePullRequestParams }),
  z.object({ t: z.literal("rpc.call"), rpcId: z.string(), method: z.literal("manager.tool"), params: ManagerToolParams }),
]);
export type RunnerRpcCall = z.infer<typeof RunnerRpcCall>;

export const RunnerMessage = z.union([
  z.object({
    t: z.literal("hello"),
    protocol: z.literal(WIRE_PROTOCOL),
    runnerId: z.string(),
    version: z.string(),
    capabilities: RunnerCapabilities,
  }),
  z.object({ t: z.literal("job.accepted"), runId: z.string() }),
  z.object({
    t: z.literal("job.rejected"),
    runId: z.string(),
    reason: z.string(),
    /**
     * The run itself is fine, the runner just has no slot yet (e.g. a job the server already ended is still
     * winding down): the server re-queues it instead of failing it.
     */
    retryable: z.boolean().optional(),
  }),
  z.object({ t: z.literal("job.events"), runId: z.string(), events: z.array(RunEvent) }),
  z.object({ t: z.literal("job.finished"), runId: z.string(), status: RunStatus, error: z.string().optional() }),
  /**
   * Sent once per connection right after the runner replayed its outbox in response to `welcome`. Until then
   * the server assigns no jobs to it, so replayed rows of runs it no longer holds (e.g. the previous attempt
   * of a run since retried) are acked without being stored instead of landing in a fresh assignment.
   */
  z.object({ t: z.literal("replayed") }),
  RpcResult,
  RunnerRpcCall,
  z.object({ t: z.literal("ping") }),
]);
export type RunnerMessage = z.infer<typeof RunnerMessage>;

// ---- Server → runner -----------------------------------------------------------

export const ServerRpcCall = z.discriminatedUnion("method", [
  z.object({ t: z.literal("rpc.call"), rpcId: z.string(), method: z.literal("fs.list"), params: FsListParams }),
  z.object({ t: z.literal("rpc.call"), rpcId: z.string(), method: z.literal("job.setModels"), params: JobSetModelsParams }),
]);
export type ServerRpcCall = z.infer<typeof ServerRpcCall>;

export const ElicitationAction = z.enum(["accept", "decline", "cancel"]);
export type ElicitationAction = z.infer<typeof ElicitationAction>;

export const ServerMessage = z.union([
  z.object({ t: z.literal("welcome"), lastAckedSeq: z.record(z.string(), z.number().int()) }),
  z.object({ t: z.literal("job.assign"), run: AssignedRun }),
  z.object({ t: z.literal("job.cancel"), runId: z.string() }),
  z.object({ t: z.literal("job.ack"), runId: z.string(), seq: z.number().int() }),
  ServerRpcCall,
  RpcResult,
  z.object({
    t: z.literal("permission.respond"),
    runId: z.string(),
    requestId: z.string(),
    optionId: z.string().nullable(),
  }),
  z.object({
    t: z.literal("elicitation.respond"),
    runId: z.string(),
    requestId: z.string(),
    action: ElicitationAction,
    content: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    t: z.literal("intervention.respond"),
    runId: z.string(),
    requestId: z.string(),
    action: InterventionAction,
    /** `message`/`continue`: id of one of the request's `sessions`. */
    session: z.string().optional(),
    /** `message`: text sent verbatim to the session (slash commands included). */
    text: z.string().optional(),
    /** `continue` on a gate with choices: the picked choice id. */
    choice: z.string().optional(),
  }),
  /**
   * Unconsumed inbox items (user and event messages) of manager run `runId`'s task. At-least-once: re-sent on
   * reconnect and on manager start until the runner reports `manager.consumed`; the runner dedupes by `seq`.
   */
  z.object({ t: z.literal("manager.inbox"), runId: z.string(), items: z.array(TaskMessage) }),
  z.object({ t: z.literal("pong") }),
]);
export type ServerMessage = z.infer<typeof ServerMessage>;
