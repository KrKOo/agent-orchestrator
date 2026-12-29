// Authorization + dispatch of every `manager.tool` RPC call (issue #34): the manager agent's only
// write path. Everything is checked against the calling manager run's task — child runs of the task
// only, the task's repos and its Gitea scratch repository only — before the underlying run operation or API call runs.
import {
  allowedModels,
  copyKey,
  fetchedBranchRef,
  flowBindings,
  integrationBranch,
  isAgentStep,
  isBuiltinFlowId,
  isGitHubInput,
  isSafeBranch,
  isWritableWorktree,
  materializeFlow,
  ORCH_BRANCH_PREFIX,
  type RepoHost,
  type RepoRef,
  sameRepo,
  scratchRepoName,
  storedIntegrationKey,
  taskRepoRef,
  validateFlow,
  wrapUntrustedData,
  type FlowDefinition,
  type HarnessModels,
  type InputDef,
  type ManagerToolCall,
  type ManagerToolCallOf,
  type RunOverrides,
  type Step,
  type TaskRepo,
  type TaskScratchRepo,
  type WorkspaceSpec,
} from "@orch/protocol";
import { and, asc, eq } from "drizzle-orm";
import { posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ulid } from "ulid";
import { schema } from "./db";
import type { AppDeps } from "./deps";
import { GiteaError } from "./gitea/api";
import { GITEA_NOT_CONFIGURED, isTaskScratchWorkspace } from "./gitea/workspace";
import { parsePullUrl } from "./github/api";
import { neutralizeClosingKeywords, neutralizeMentions, stripClosingLines } from "./github/sanitize";
import { opErrorMessage } from "./ops";
import { getUpstreamIssue, giteaPullNumber, isMergeRefusal, parseIssueRef, repoApi } from "./repo-api";
import {
  BUILTIN_FLOW_VERSION,
  RESOLVE_CONFLICTS_FLOW_ID,
  resolveConflictsDefinition,
  STARTABLE_BUILTIN_FLOWS,
  type StartableBuiltinFlow,
} from "./builtin-flows";
import { conflictModels, fixedModel, fixModels, modelPolicyResult, modelViolations, pinModels, remedyAdvice, violationRemedies } from "./model-policy";
import { isTerminal } from "./runs";
import { isOnline } from "./scheduler";
import { cancelRun, checkRawInputs, respondIntervention, respondPermission, retryRun, startRun } from "./run-ops";
import { childPrUrls, repoCopy, TaskError } from "./tasks";

const { flows, runSteps, runs } = schema;

/** Bodies posted to a repository are mention-neutralized and capped (GitHub comments cap at 65 536 chars). */
const BODY_MAX = 60_000;
/** Newest comments of an issue `get_issue` returns. */
const ISSUE_COMMENTS_MAX = 30;
/** Cap for one step output, and for each structured field of a step, quoted in `get_run`. */
const STEP_OUTPUT_MAX = 4_000;

/** Errors from the dispatch, returned to the manager agent as the tool result. */
export class ManagerToolError extends Error {}

/** The app graph pieces the run operations need (`run-ops.ts` takes them as `AppDeps`). */
export type ManagerToolDeps = AppDeps;

type TaskRecord = typeof schema.tasks.$inferSelect;
type RunRecord = typeof runs.$inferSelect;

/**
 * True when `path` equals `root` or lies below it after normalisation (trailing slashes ignored). A path with a
 * `..` segment never qualifies: the runner resolves it later, so it could leave `root`. Symlinks are the runner's
 * part: it re-checks the realpathed workspace against the realpathed `RunOverrides.workspaceRoot`.
 */
function underPath(path: string, root: string): boolean {
  if (path.split("/").includes("..")) return false;
  const p = posix.normalize(path).replace(/\/+$/, "");
  const r = posix.normalize(root).replace(/\/+$/, "") || "/";
  return p === r || p.startsWith(r === "/" ? "/" : `${r}/`);
}

/** Child runs of the task that may still run; `maxParallelRuns` caps them. */
function assertChildCapacity(deps: ManagerToolDeps, task: TaskRecord): void {
  const nonTerminal = deps.tasks.taskRuns(task.id).filter((r) => r.role === "worker" && !isTerminal(r.status)).length;
  if (nonTerminal >= task.settings.maxParallelRuns) {
    throw new ManagerToolError(
      `the task already has ${nonTerminal} non-terminal child runs (maxParallelRuns ${task.settings.maxParallelRuns})`,
    );
  }
}

/** Everything known about the calling manager run after the static checks. */
interface ManagerScope {
  run: RunRecord;
  task: TaskRecord;
}

/**
 * Static authorization for any `manager.tool` call: the caller holds the run, and the run is a
 * non-terminal owner manager run of a live task. A `done` task takes no more writes either: its manager is
 * being stopped (or finishing the turn that called `complete_task`, which passed this check before).
 */
export function authorizeScope(deps: ManagerToolDeps, runId: string): ManagerScope {
  const run = deps.tasks.run(runId);
  if (!run) throw new ManagerToolError("run not found");
  if (isTerminal(run.status)) throw new ManagerToolError("run is finished");
  if (run.role !== "manager") throw new ManagerToolError("only manager runs may call manager tools");
  if (run.trust !== "owner") throw new ManagerToolError("manager runs must be owner runs");
  const task = run.taskId ? deps.tasks.get(run.taskId) : undefined;
  if (!task) throw new ManagerToolError("task not found");
  if (task.status === "archived") throw new ManagerToolError("task is archived");
  if (task.status === "done") throw new ManagerToolError("task is done; the user reopens it to continue");
  return { run, task };
}

/**
 * The task right before a write to `entry` on its host: `authorizeScope` again, with the repository still one of the
 * task's. Tools await the host before they write, and the user may archive or finish the task, drop the repo or change
 * its settings meanwhile: the write then checks the settings it depends on against this row, not the dispatch-time
 * snapshot.
 */
function taskBeforeWrite(deps: ManagerToolDeps, runId: string, entry: TaskRepo): TaskRecord {
  const task = authorizeScope(deps, runId).task;
  taskRepo(task, taskRepoRef(entry));
  return task;
}

/** The child run of the manager's task (role worker), or forbidden. */
function childRun(deps: ManagerToolDeps, scope: ManagerScope, runId: string): RunRecord {
  const child = deps.tasks.run(runId);
  if (!child) throw new ManagerToolError(`run ${runId} not found`);
  if (child.taskId !== scope.task.id || child.role !== "worker") {
    throw new ManagerToolError(`run ${runId} is not a child run of this task`);
  }
  return child;
}

/**
 * The task repo a run in `ws` works on, or null. A repo has one mode: with a `localPath` only `local_path` workspaces
 * inside that clone are it, without one only the `github_repo` workspace of the same host and name. `ws` must be the
 * materialized workspace when a run is judged, since inputs can set it.
 */
function repoForWorkspace(task: TaskRecord, ws: WorkspaceSpec): TaskRepo | null {
  const { repos } = task.settings;
  switch (ws.kind) {
    case "local_path":
      return repos.find((r) => r.localPath !== undefined && underPath(ws.path, r.localPath)) ?? null;
    case "github_repo":
      return repos.find((r) => r.localPath === undefined && sameRepo(taskRepoRef(r), ws)) ?? null;
    case "github_checkout":
      return null;
  }
}

/** Whether two settings entries are the same repository in the same mode (and clone). */
function sameTaskRepo(a: TaskRepo | null, b: TaskRepo | null): boolean {
  if (a === null || b === null) return a === b;
  return a.localPath === b.localPath && sameRepo(taskRepoRef(a), taskRepoRef(b));
}

/**
 * Flows the manager may see (`list_flows`, `get_flow`): its own and user flows (not other tasks') whose workspace is a
 * task repo (`repoForWorkspace`) or the task's scratch repository. PR-checkout flows name no repository: it comes from
 * their PR input, checked when a run starts.
 */
function flowInScope(task: TaskRecord, flow: typeof flows.$inferSelect): boolean {
  if (flow.taskId !== null && flow.taskId !== task.id) return false;
  const ws = flow.definition.workspace;
  return ws.kind === "github_checkout" || repoForWorkspace(task, ws) !== null || isTaskScratchWorkspace(task, ws);
}

/** Truncates one step output quoted in `get_run`. */
function cutOutput(text: string, max = STEP_OUTPUT_MAX): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/**
 * A child run's own text (step output, error) as the manager sees it: cut first, then wrapped when the run is
 * untrusted (e.g. a fork PR checkout), so a cut never drops the closing tag and the text stays data.
 */
function runText(run: RunRecord, text: string): string {
  const cut = cutOutput(text);
  return run.trust === "untrusted" ? wrapUntrustedData(cut) : cut;
}

/**
 * The workspace must be one of the task's repos (`repoForWorkspace`), which is returned, or its scratch repository.
 * That one (like a PR checkout) returns null, so its runs get no overrides. A writable `local_path` one must be a
 * worktree: `direct` + `rw` would let the child change the user's live clone with no branch and no PR to review,
 * outside the integration-branch workflow. Read-only direct mounts (analysis) stay allowed.
 */
function checkWorkspace(task: TaskRecord, def: FlowDefinition): TaskRepo | null {
  const ws = def.workspace;
  if (ws.kind === "github_checkout" || isTaskScratchWorkspace(task, ws)) return null;
  const repo = repoForWorkspace(task, ws);
  if (repo === null) {
    if (ws.kind === "local_path") throw new ManagerToolError(`workspace ${ws.path} is not inside a task repository`);
    const local = task.settings.repos.find((r) => sameRepo(taskRepoRef(r), ws))?.localPath;
    if (local !== undefined) throw new ManagerToolError(`task repository ${ws.repo} has a local clone: use a local_path workspace inside ${local}`);
    throw new ManagerToolError(
      `workspace repository ${ws.repo} (host ${ws.host ?? "github"}) is neither a repository of this task nor its Gitea scratch repository`,
    );
  }
  if (ws.kind === "local_path" && ws.access === "rw" && ws.isolation !== "worktree") {
    throw new ManagerToolError('a writable workspace needs isolation "worktree" (or use access "ro" for a direct mount)');
  }
  return repo;
}

/** Refuses runs on a Gitea copy of an upstream before it is complete: they would start from missing or old branches. */
function assertRepoReady(task: TaskRecord, repo: TaskRepo | null): void {
  if (repo?.upstream === undefined) return;
  const copy = repoCopy(task, repo);
  if (copy?.status === "ready") return;
  throw new ManagerToolError(
    copy?.status === "failed"
      ? `copying ${repo.upstream} to ${repo.github} failed: ${wrapUntrustedData(copy.error ?? "unknown error")}\nA message from the user retries it.`
      : `${repo.upstream} is still being copied to ${repo.github}; an event tells you when the copy is ready`,
  );
}

/** A startable built-in flow by id; any other built-in id (the manager, resolve-conflicts) is refused. */
function startableBuiltin(flowId: string): StartableBuiltinFlow {
  const builtin = STARTABLE_BUILTIN_FLOWS.find((b) => b.id === flowId);
  if (!builtin) {
    throw new ManagerToolError(`built-in flow ${flowId} is not one you can use (available: ${STARTABLE_BUILTIN_FLOWS.map((b) => b.id).join(", ")})`);
  }
  return builtin;
}

/** What `startChildRun` starts; `checkNetwork`: the task's `allowNetworkModes` apply (every flow but the user's). */
interface ChildFlow {
  id: string;
  version: number;
  /** Built from the task's `managerModels`, which may change while the start is queued; only built-in flows use them. */
  definition: (managerModels: HarnessModels) => FlowDefinition;
  checkNetwork: boolean;
}

/** The flow a `start_run` call names: a stored one, or a built-in one built for the task repository it names. */
function flowToStart(deps: ManagerToolDeps, task: TaskRecord, args: ManagerToolCallOf<"start_run">["args"]): ChildFlow {
  const { flowId, repo, host } = args;
  if (isBuiltinFlowId(flowId)) {
    const builtin = startableBuiltin(flowId);
    const { repos } = task.settings;
    if (repo === undefined && (repos.length > 1 || host !== undefined)) {
      throw new ManagerToolError(`pass repo to say which task repository ${flowId} works on: ${repos.map((r) => `${r.github} (${taskRepoRef(r).host})`).join(", ")}`);
    }
    const entry = repo === undefined ? repos[0]! : namedRepo(task, { repo, host });
    return { id: flowId, version: BUILTIN_FLOW_VERSION, definition: (models) => builtin.definition(entry, models), checkNetwork: true };
  }
  const flow = deps.tasks.db.select().from(flows).where(eq(flows.id, flowId)).get();
  if (!flow || (flow.taskId !== null && flow.taskId !== task.id)) throw new ManagerToolError(`flow ${flowId} not found`);
  if (repo !== undefined || host !== undefined) {
    throw new ManagerToolError("repo and host are only for built-in flows; a stored flow works on the repository of its own workspace");
  }
  return { id: flow.id, version: flow.version, definition: () => flow.definition, checkNetwork: flow.taskId === task.id };
}

/**
 * Whether the task's `allowNetworkModes` apply to a retry of a run of `flowId`: the flows `flowToStart` checks, judged
 * by the flow as it is now. A promoted flow is the user's, so it is exempt like at a start. A deleted one no longer
 * tells whose it was, so it is checked: the user can still retry the run themselves.
 */
function retryChecksNetwork(deps: ManagerToolDeps, flowId: string): boolean {
  if (isBuiltinFlowId(flowId)) return STARTABLE_BUILTIN_FLOWS.some((b) => b.id === flowId);
  const flow = deps.tasks.db.select({ taskId: flows.taskId }).from(flows).where(eq(flows.id, flowId)).get();
  return !flow || flow.taskId !== null;
}

/** One flow input as `list_flows` shows it. `sets`: the flow fields it replaces, with the value an empty input keeps (none when the field is unset), or the model the task's policy fixes the field to. */
function inputSummary(task: TaskRecord, def: FlowDefinition, input: InputDef): Record<string, unknown> {
  const sets = flowBindings(def)
    .filter((b) => b.key === input.key)
    .map((b) => {
      const fixed = fixedModel(task.settings.modelPolicy, b.path);
      return { field: b.path, ...(fixed !== null ? { fixed } : b.value === undefined ? {} : { current: b.value }) };
    });
  return {
    key: input.key,
    label: input.label,
    type: input.type,
    required: input.required,
    ...("default" in input && input.default !== undefined ? { default: input.default } : {}),
    ...(input.type === "select" ? { options: input.options } : {}),
    ...(sets.length > 0 ? { sets } : {}),
  };
}

/** `list_flows` entry of a built-in flow: one for all task repositories, whose definitions differ only in workspace and PR step. */
function builtinSummary(task: TaskRecord, builtin: StartableBuiltinFlow): Record<string, unknown> {
  const { repos, managerModels } = task.settings;
  const defs = repos.map((r) => builtin.definition(r, managerModels));
  const def = defs[0]!;
  return {
    flowId: builtin.id,
    name: def.name,
    version: BUILTIN_FLOW_VERSION,
    origin: "builtin",
    description: builtin.description,
    inputs: def.inputs.map((i) => inputSummary(task, def, i)),
    repos: repos.map((r, i) => ({ repo: r.github, host: taskRepoRef(r).host, workspace: defs[i]!.workspace })),
    steps: def.steps.map((s, i) => `${s.id} (${[...new Set(defs.map((d) => d.steps[i]!.kind))].join(" or ")})`),
  };
}

/** Model ids of the online runners the task's runs may go to (owner runs only go to their owner's runners), without those its model policy refuses. */
function availableModels(deps: ManagerToolDeps, task: TaskRecord): string[] {
  const now = Date.now();
  const ids = deps.scheduler
    .runnerStates()
    .filter((r) => r.ownerUserId === task.createdBy && isOnline(r, now))
    .flatMap((r) => (r.capabilities?.models ?? []).map((m) => m.id));
  const allowed = task.settings.modelPolicy ? allowedModels(task.settings.modelPolicy) : null;
  return [...new Set(ids)].filter((id) => allowed === null || allowed.includes(id)).sort();
}

/**
 * Advice returned by `create_flow` and `update_flow`; it never refuses a flow. Two checks on the saved definition:
 * - review loop: a flow with a writable workspace (`isWritableWorktree`) and a PR step should have a `loop` step before
 *   its first PR step that stops on a value or on an answer. A loop with a fixed count (`stop: max`) does not count:
 *   it ends without anyone approving. What the loop's steps do is not judged.
 * - inputs: a flow without any can only ever do the one thing written into it.
 */
export function flowWarnings(def: FlowDefinition): string[] {
  const warnings: string[] = [];
  const pr = def.steps.findIndex((s) => s.kind === "github_pr" || s.kind === "gitea_pr");
  if (isWritableWorktree(def.workspace) && pr !== -1 && !def.steps.slice(0, pr).some((s) => s.kind === "loop" && s.stop.when !== "max")) {
    warnings.push(
      'this flow opens a pull request without a review loop: add review and fix steps with a loop step that stops on the approval (stop.when "value", onExhausted "fail") before the pull request, or use builtin:implement',
    );
  }
  if (def.inputs.length === 0) {
    warnings.push("this flow has no inputs, so it cannot be reused: make the task text, the issue, models and limits inputs, and pass their values to start_run");
  }
  return warnings;
}

/** A definition the manager wants to save (`create_flow`, `update_flow`), validated and checked against the task. */
function managerFlow(task: TaskRecord, definition: unknown): FlowDefinition {
  const v = validateFlow(definition);
  if (!v.ok) throw new ManagerToolError(v.errors.join("; "));
  checkManagerFlow(task, v.flow);
  return v.flow;
}

/** Manager-created flows: a task repo or scratch repo workspace, a manual trigger and an allowed network mode. */
function checkManagerFlow(task: TaskRecord, def: FlowDefinition): void {
  if (def.workspace.kind === "github_checkout") {
    throw new ManagerToolError("the flow workspace must be a task repository or the task's scratch repository");
  }
  checkWorkspace(task, def);
  if (def.trigger.kind !== "manual") throw new ManagerToolError("manager-created flows cannot have a GitHub trigger");
  checkNetworkMode(task, def);
}

function checkNetworkMode(task: TaskRecord, def: FlowDefinition): void {
  if (!task.settings.allowNetworkModes.includes(def.sandbox.network.mode)) {
    throw new ManagerToolError(
      `network mode "${def.sandbox.network.mode}" is not allowed for this task (allowed: ${task.settings.allowNetworkModes.join(", ")})`,
    );
  }
}

/**
 * The flow a run of `inputs` executes (`materializeFlow`): inputs bound to the workspace or the network set them per
 * run, so the start checks apply to this, not to the saved flow. GitHub inputs cannot be bound, so the value inputs
 * are enough and no lookup runs before the checks.
 */
function runDefinition(def: FlowDefinition, inputs: Record<string, string>): FlowDefinition {
  const checked = checkRawInputs(def.inputs, inputs);
  if (!checked.ok) throw new ManagerToolError(checked.errors.join("; "));
  const materialized = materializeFlow(def, checked.inputs);
  if (!materialized.ok) throw new ManagerToolError(materialized.errors.join("; "));
  return materialized.flow;
}

/**
 * `definition` (a run of `source`, materialized) under the task's model policy: fixed models are written into it, whatever
 * the inputs and the flow say, and any other model must be allowed. A model is never replaced silently: the error
 * names it, and the input that sets it.
 */
function withModelPolicy(task: TaskRecord, source: FlowDefinition, definition: FlowDefinition): FlowDefinition {
  const policy = task.settings.modelPolicy;
  if (!policy) return definition;
  const harness = fixModels(policy, definition.harness);
  const violations = modelViolations(policy, harness);
  if (violations.length > 0) {
    const bindings = new Map(flowBindings(source).map((b): [string, string] => [b.path, b.key]));
    const remedies = violationRemedies(policy, violations, bindings);
    throw new ManagerToolError(
      violations
        .map((v, i) => `${v.message}${remedies.indexOf(remedies[i]!) === i ? `; ${remedyAdvice(remedies[i]!)}` : ""}`)
        .join(". "),
    );
  }
  return { ...definition, harness: pinModels(harness) };
}

/** The models a retry of a run would use, its stored ones, must fit the task's model policy; they are never rewritten. */
function checkRetryModels(task: TaskRecord, definition: FlowDefinition): void {
  const policy = task.settings.modelPolicy;
  const violations = policy ? modelViolations(policy, definition.harness) : [];
  if (violations.length === 0) return;
  throw new ManagerToolError(
    `this run keeps its models, and the task's model policy does not allow them: ${violations.map((v) => v.message).join("; ")}. Start a new run instead, or ask the user, who can retry this run from its page`,
  );
}

/** Issue and pull request inputs must point into the task's repos (checked before any lookup on the host). */
function checkIssueInputs(deps: ManagerToolDeps, task: TaskRecord, def: FlowDefinition, inputs: Record<string, string>): void {
  for (const input of def.inputs) {
    const value = inputs[input.key]?.trim();
    if (!value || !isGitHubInput(input)) continue;
    const ref: RepoRef | null = input.type === "github_issue" ? parseIssueRef(deps.config.gitea, value) : parsePullUrl(value);
    // An unparsable URL is reported by input resolution itself.
    if (ref) taskRepo(task, ref);
  }
}

/**
 * `name` (from the host: a default branch, a PR head or base) as an override branch. Names git and the hosts accept
 * but `BranchName` does not (leading `_`, non-ASCII, …) would make the runner drop the `job.assign` and leave
 * the run `assigned` forever, so the tool call fails here instead.
 */
function overrideBranch(name: string, what: string): string {
  if (!isSafeBranch(name)) {
    throw new ManagerToolError(`${what} "${name}" is not a branch name the runner accepts (ASCII letters, digits, . _ / -; starting with a letter or digit)`);
  }
  return name;
}

/**
 * The branch a code run on `entry` starts from and opens its PR into: `base` when given, else the task's merge mode's. A
 * base the merge mode forbids throws. A copy uses the integration branch in every mode: its default branch stays the
 * upstream's, and its final PR is the whole change the user takes there.
 */
function codeRunBase(task: TaskRecord, entry: TaskRepo, base: "integration" | "default" | undefined): "integration" | "default" {
  if (entry.upstream !== undefined) {
    if (base === "default") {
      throw new ManagerToolError(`${entry.github} is a copy of ${entry.upstream}: its runs always use the integration branch, base "default" is not possible`);
    }
    return "integration";
  }
  const effective = base ?? (task.settings.merge === "direct" ? "default" : "integration");
  if (task.settings.merge === "direct" && effective === "integration") {
    throw new ManagerToolError('merge mode "direct" forbids base "integration"');
  }
  if (task.settings.merge === "integration" && effective === "default") {
    throw new ManagerToolError('merge mode "integration" forbids base "default"');
  }
  return effective;
}

/** The models a task's policy decides changed while a start awaited the host: the run would not use the ones it was checked for. */
const MODELS_CHANGED = "the task's models changed while the run was starting; start it again";
/** The task's merge mode changed while a start awaited the host: what was prepared no longer fits it. */
const MERGE_MODE_CHANGED = "the task's merge mode changed while the run was starting; start it again";

/**
 * Branch/PR overrides for one code run on `repo` (`codeRunBase`), creating the integration branch when needed.
 * `runId` is the calling manager run: the task is re-checked before the branch is created.
 */
async function childOverrides(
  deps: ManagerToolDeps,
  runId: string,
  task: TaskRecord,
  entry: TaskRepo,
  base: "integration" | "default" | undefined,
): Promise<RunOverrides> {
  const repo = entry.github;
  const effective = codeRunBase(task, entry, base);
  const api = await repoApi(deps, taskRepoRef(entry), "write");
  if (effective === "default") {
    const def = overrideBranch(await api.getDefaultBranch(), "default branch");
    return { baseBranch: def, prBase: def };
  }
  const branch = integrationBranch(task.id);
  const existing = await api.getBranchSha(branch);
  if (existing === null) {
    const def = await api.getDefaultBranch();
    const sha = await api.getBranchSha(def);
    if (sha === null) throw new ManagerToolError(`default branch ${def} of ${repo} not found`);
    // After the reads: an integration branch only for a task that still merges through one.
    if (codeRunBase(taskBeforeWrite(deps, runId, entry), entry, base) !== "integration") throw new ManagerToolError(MERGE_MODE_CHANGED);
    await api.createBranch(branch, sha);
  }
  deps.tasks.noteIntegration(task.id, entry, { branch });
  return { baseBranch: branch, prBase: branch };
}

/**
 * Starts one child run. Its workspace must be a task repo (`checkWorkspace`; a local clone is sent along as
 * `workspaceRoot` for the runner's realpath check) or the task's scratch repository (no overrides: no integration
 * branch there), and issue/PR inputs must point into the task's repos. Code runs (writable worktrees and `github_repo`
 * workspaces of a task repo) get branch overrides: `merge === "auto"` defaults to the integration branch (picking
 * `base: "default"` for a single-change task is the manager's call). Starts of one task are serialized, so the
 * `maxParallelRuns` check and the insert cannot interleave with another start. The checks apply to the flow with
 * the inputs' bindings and the task's model policy applied (`runDefinition`, `withModelPolicy`), which is also what the
 * run stores.
 */
async function startChildRun(
  deps: ManagerToolDeps,
  scope: ManagerScope,
  flow: ChildFlow,
  inputs: Record<string, string>,
  opts: { name?: string; interventions: "manager" | "user" | undefined; base: "integration" | "default" | undefined },
): Promise<{ runId: string; models: HarnessModels }> {
  const { task } = scope;
  /**
   * The checks against the task as it is now. A queued start waits behind others and on the host, and the user
   * may archive or finish the task or change its repos meanwhile: a worker started now would outlive the task, or
   * mount a repo that is no longer the task's (a read-only local clone needs no token, so nothing else stops it).
   * Manager-created and built-in flows may bind their network mode to an input, so the task's allowed modes are checked
   * per run too. The models follow the live task as well, so the definition is built here.
   */
  const prepare = (live: TaskRecord) => {
    const source = flow.definition(live.settings.managerModels);
    const definition = runDefinition(source, inputs);
    const repo = checkWorkspace(live, definition);
    assertRepoReady(live, repo);
    if (flow.checkNetwork) checkNetworkMode(live, definition);
    checkIssueInputs(deps, live, definition, inputs);
    return { repo, definition: withModelPolicy(live, source, definition) };
  };
  prepare(task);
  const liveScope = () => {
    const live = authorizeScope(deps, scope.run.id).task;
    return { live, ...prepare(live) };
  };
  return deps.tasks.serializeChildStart(task.id, async () => {
    const { live, repo, definition } = liveScope();
    assertChildCapacity(deps, live);
    // The base the overrides are built for; the final check below compares it against the task as it is then.
    const codeRepo = isWritableWorktree(definition.workspace) ? repo : null;
    const base = codeRepo ? codeRunBase(live, codeRepo, opts.base) : null;
    const overrides: RunOverrides = {
      ...(repo?.localPath !== undefined ? { workspaceRoot: repo.localPath } : {}),
      ...(codeRepo ? await childOverrides(deps, scope.run.id, live, codeRepo, opts.base) : {}),
    };
    const started = await startRun(
      deps,
      { id: flow.id, version: flow.version, definition },
      {
        inputs,
        ...(opts.name !== undefined ? { name: opts.name } : {}),
        createdBy: live.createdBy,
        task: {
          taskId: live.id,
          role: "worker",
          interventionHandler: opts.interventions ?? live.settings.interventions,
          ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
          // Again after awaiting the host (overrides, inputs), right before the run exists: the workspace must still
          // be the same repo of the task, and a code run's base still the one its merge mode allows.
          authorize: () => {
            const now = liveScope();
            if (!sameTaskRepo(now.repo, repo)) {
              throw new ManagerToolError("the task's repositories changed while the run was starting; start it again");
            }
            if (codeRepo && codeRunBase(now.live, codeRepo, opts.base) !== base) throw new ManagerToolError(MERGE_MODE_CHANGED);
            // Without a policy then and now, the run keeps the models it was built with.
            const policed = live.settings.modelPolicy !== undefined || now.live.settings.modelPolicy !== undefined;
            if (policed && !isDeepStrictEqual(now.definition.harness, definition.harness)) throw new ManagerToolError(MODELS_CHANGED);
          },
        },
      },
    );
    if (!started.ok) throw new ManagerToolError(opErrorMessage(started));
    console.log(`[manager] task ${task.id}: started child run ${started.runId} of flow ${flow.id}`);
    deps.tasks.publishRun(task.id, started.runId);
    const { id: _, ...models } = definition.harness;
    return { runId: started.runId, models: { ...models, smolModel: models.smolModel ?? models.model } };
  });
}

/** Truncated child-run summary for `list_runs` (and the base of `get_run`). */
function childSummary(deps: ManagerToolDeps, task: TaskRecord, r: RunRecord): Record<string, unknown> {
  const prs = childPrUrls(deps.tasks.db, r);
  // Work on the scratch repository has no PR to follow: a later run continues it from this branch (`workspace.baseRef`).
  const branch = isTaskScratchWorkspace(task, r.definition.workspace) ? r.pushedHead?.branch : undefined;
  return {
    runId: r.id,
    name: r.name ?? r.definition.name,
    flowId: r.flowId,
    status: r.status,
    interventionHandler: r.interventionHandler,
    ...(prs.length > 0 ? { prs } : {}),
    ...(branch !== undefined ? { branch, branchUrl: `${task.scratchRepo!.url}/src/branch/${branch}` } : {}),
    ...(r.error !== null ? { error: runText(r, r.error) } : {}),
  };
}

/**
 * What an agent step submitted (`submit_output`), as text per declared field, each capped and wrapped like an output.
 * A step's output is all text of its turn, narration included, so its cut can lose the result; this never does. Only
 * declared fields: extra keys are the agent's own and unlimited. A step without declared fields gives its whole JSON.
 */
function submittedText(run: RunRecord, step: Step | undefined, value: unknown): string | Record<string, string> | undefined {
  if (value === null || step === undefined || !isAgentStep(step)) return undefined;
  const text = (v: unknown) => runText(run, typeof v === "string" ? v : JSON.stringify(v));
  if (!step.structured || typeof value !== "object") return text(value);
  const submitted = value as Record<string, unknown>;
  return Object.fromEntries(step.structured.fields.flatMap(({ name }) => (Object.hasOwn(submitted, name) ? [[name, text(submitted[name])]] : [])));
}

/** Full child-run detail: every step with a truncated output and what it submitted. */
function runDetail(deps: ManagerToolDeps, task: TaskRecord, r: RunRecord): Record<string, unknown> {
  const steps = deps.tasks.db
    .select()
    .from(runSteps)
    .where(eq(runSteps.runId, r.id))
    .orderBy(asc(runSteps.idx))
    .all()
    .map((s) => {
      const step = r.definition.steps.find((st) => st.id === s.stepId);
      const structured = submittedText(r, step, s.structured);
      return {
        stepId: s.stepId,
        name: step?.name ?? s.stepId,
        status: s.status,
        ...(s.output === null ? {} : { output: runText(r, s.output) }),
        ...(structured === undefined ? {} : { structured }),
      };
    });
  return { ...childSummary(deps, task, r), steps };
}

/** The recorded integration branch and final PR of the task repository `entry`. */
function integrationOf(task: TaskRecord, entry: TaskRepo): TaskRecord["integration"][string] | undefined {
  return task.integration[storedIntegrationKey(task.integration, entry)];
}

/** The task's entry for repository `ref`, by host and name, or forbidden. */
function taskRepo(task: TaskRecord, ref: RepoRef): TaskRepo {
  const entry = task.settings.repos.find((r) => sameRepo(taskRepoRef(r), ref));
  if (!entry) throw new ManagerToolError(`repository ${ref.repo} (${ref.host === "gitea" ? "Gitea" : "GitHub"}) is not part of this task`);
  return entry;
}

/**
 * The task's entry a tool call names, or forbidden. Without `host` the name must be the task's on one host only: a
 * guess between two repositories could merge or comment in the wrong one.
 */
function namedRepo(task: TaskRecord, { repo, host }: { repo: string; host?: RepoHost }): TaskRepo {
  if (host !== undefined) return taskRepo(task, { host, repo });
  const on = (h: RepoHost) => task.settings.repos.find((r) => sameRepo(taskRepoRef(r), { host: h, repo }));
  const github = on("github");
  const gitea = on("gitea");
  if (github && gitea) throw new ManagerToolError(`this task has ${repo} on GitHub and on Gitea: pass host "github" or "gitea"`);
  const entry = github ?? gitea;
  if (!entry) throw new ManagerToolError(`repository ${repo} is not part of this task`);
  return entry;
}

/**
 * The GitHub upstream of one of the task's copies when a `get_issue` call names it, else null. Only `get_issue` resolves
 * upstreams; every other tool goes through `namedRepo` or `taskRepo`, which refuse them.
 */
function namedUpstream(task: TaskRecord, { repo, host }: { repo: string; host?: RepoHost }): string | null {
  if (host === "gitea") return null;
  const { repos } = task.settings;
  const upstream = repos.find((r) => r.upstream !== undefined && copyKey(r.upstream) === copyKey(repo))?.upstream;
  if (upstream === undefined) return null;
  if (host === undefined && repos.some((r) => sameRepo(taskRepoRef(r), { host: "gitea", repo }))) {
    throw new ManagerToolError(`${repo} is the GitHub upstream of a copy and a Gitea repository of this task: pass host "github" or "gitea"`);
  }
  return upstream;
}

/**
 * Squash-merges one orchestrator PR (head `orch/*` in the same repo) into the task's integration branch.
 * PRs into the default branch (the final PR, or a direct-mode worker PR) only with `autoMergeFinal`, and never in a
 * copy: its change leaves through the handoff.
 */
async function mergePr(deps: ManagerToolDeps, scope: ManagerScope, entry: TaskRepo, number: number): Promise<unknown> {
  const { task } = scope;
  const { github: repo } = entry;
  const pr = await (await repoApi(deps, taskRepoRef(entry), "status")).getPullStatus(number);
  if (!isOwnOrchHead(pr.head, entry)) {
    throw new ManagerToolError("only orchestrator PRs (head branch orch/*) can be merged");
  }
  assertTaskPr(deps, task, entry, number);
  const api = await repoApi(deps, taskRepoRef(entry), "write");
  const integration = integrationBranch(task.id);
  const defaultBranch = await api.getDefaultBranch();
  // After the reads, right before the merge: the task as it is now decides (status, repo, autoMergeFinal).
  const live = taskBeforeWrite(deps, scope.run.id, entry);
  if (pr.base.ref === defaultBranch) {
    if (entry.upstream !== undefined) {
      throw new ManagerToolError(
        `the final pull request of a copy is not merged here: its change goes to ${entry.upstream}. Point the user to "Take to GitHub" on the task page`,
      );
    }
    if (!live.settings.autoMergeFinal) throw new ManagerToolError("merging into the default branch requires the autoMergeFinal setting");
  } else if (pr.base.ref !== integration) {
    throw new ManagerToolError(`PR base must be the task integration branch ${integration}`);
  }
  if (pr.merged) return { merged: true, alreadyMerged: true };
  if (pr.state !== "open") throw new ManagerToolError(`PR ${repo}#${number} is closed`);
  try {
    // `sha` pins the reviewed head: a push after `get_pr_status` makes the host refuse instead of merging unseen commits.
    const merged = await api.mergePullRequest(number, { method: "squash", sha: pr.head.sha });
    console.log(`[manager] task ${task.id}: merged PR ${repo}#${number}`);
    return { merged: true, sha: merged.sha };
  } catch (err) {
    if (isMergeRefusal(err)) {
      const outdated = pr.outdated === undefined ? {} : { outdated: pr.outdated };
      return { merged: false, mergeableState: pr.mergeableState, ...outdated, reason: err.message };
    }
    throw err;
  }
}

/** The pull requests the PR steps of worker run `run` opened. A `gitea_pr` step always opens it in the run's workspace repository. */
function childPulls(deps: ManagerToolDeps, run: RunRecord): (RepoRef & { number: number })[] {
  const { db } = deps.tasks;
  const ws = run.definition.workspace;
  if (ws.kind === "github_repo" && ws.host === "gitea") {
    return childPrUrls(db, run, ["gitea_pr"]).flatMap((url) => {
      const number = giteaPullNumber(url, ws.repo);
      return number === null ? [] : [{ host: "gitea" as const, repo: ws.repo, number }];
    });
  }
  return childPrUrls(db, run, ["github_pr"]).flatMap((url) => parsePullUrl(url) ?? []);
}

/**
 * PR `repo#number` belongs to this task: its recorded final PR, or the PR a PR step of one of its own
 * worker runs opened. `orch/*` alone is not enough: every task (and the user) shares that prefix in a repo, and
 * merging or force-pushing (resolve-conflicts) another task's PR would reach outside this task.
 */
function assertTaskPr(deps: ManagerToolDeps, task: TaskRecord, entry: TaskRepo, number: number): void {
  if (integrationOf(task, entry)?.finalPr?.number === number) return;
  const workers = deps.tasks.db.select().from(runs).where(and(eq(runs.taskId, task.id), eq(runs.role, "worker"))).all();
  const ref = taskRepoRef(entry);
  if (workers.some((w) => childPulls(deps, w).some((pull) => pull.number === number && sameRepo(pull, ref)))) return;
  throw new ManagerToolError(`PR ${entry.github}#${number} was not opened by this task`);
}

/** What the manager does instead of `resolve_conflicts`, by the `mergeableState` of a Gitea PR without a known conflict. */
const NO_CONFLICT_ADVICE: Record<string, string> = {
  clean: "Merge it with merge_pr.",
  unstable: "Look at its checks with get_pr_status; merge it with merge_pr when they are fine.",
  blocked: "The base branch's protection blocks it (a missing approval or required check, or no right to merge), which a rebase does not change: wait for the checks or ask the user.",
  draft: "It is a draft: ask the user to mark it ready.",
  unknown: "Gitea does not tell whether it can be merged, and it is not known to lack commits of its base, so a rebase would not help: try merge_pr, which returns the reason when Gitea refuses.",
};

/** Starts the built-in resolve-conflicts run on one orchestrator PR (head `orch/*` in the same repo). */
async function resolveConflicts(deps: ManagerToolDeps, scope: ManagerScope, entry: TaskRepo, number: number): Promise<unknown> {
  const { task } = scope;
  assertRepoReady(task, entry);
  const pr = await (await repoApi(deps, taskRepoRef(entry), "status")).getSettledPullStatus(number);
  if (!isOwnOrchHead(pr.head, entry)) {
    throw new ManagerToolError("only orchestrator PRs (head branch orch/*) can be resolved");
  }
  if (pr.state !== "open" || pr.merged) throw new ManagerToolError(`PR ${entry.github}#${number} is not open`);
  assertTaskPr(deps, task, entry, number);
  // On Gitea the `dirty` the manager acted on may have been an unfinished conflict check (`getSettledPullStatus`), and
  // only these states are ones a rebase can fix: any other must not force-push the PR branch. An outdated `unknown` may
  // be a `behind` whose protection rule the bot cannot read.
  const rebaseHelps = pr.mergeableState === "dirty" || pr.mergeableState === "behind" || (pr.mergeableState === "unknown" && pr.outdated === true);
  if (entry.host === "gitea" && !rebaseHelps) {
    throw new ManagerToolError(
      `PR ${entry.github}#${number} has no known conflict: its mergeable_state is now "${pr.mergeableState}" (an earlier "dirty" was an unfinished check). ${NO_CONFLICT_ADVICE[pr.mergeableState] ?? NO_CONFLICT_ADVICE.unknown}`,
    );
  }
  const head = overrideBranch(pr.head.ref, "PR head branch");
  const base = overrideBranch(pr.base.ref, "PR base branch");
  // The run branch starts from the PR head, the base is fetched to rebase onto, and the push goes back to the
  // head branch with a lease on the fetched head (`orch/*` only, re-checked by the runner).
  const overrides: RunOverrides = {
    ...(entry.localPath !== undefined ? { workspaceRoot: entry.localPath } : {}),
    baseBranch: head,
    fetchBranches: [base],
    pushBranch: head,
    forcePush: true,
  };
  return deps.tasks.serializeChildStart(task.id, async () => {
    // Re-authorized inside the queue (see `startChildRun`), and again right before the run exists.
    const live = authorizeScope(deps, scope.run.id).task;
    assertChildCapacity(deps, live);
    const models = conflictModels(live.settings);
    const definition = resolveConflictsDefinition(entry, models);
    const started = await startRun(
      deps,
      { id: RESOLVE_CONFLICTS_FLOW_ID, version: BUILTIN_FLOW_VERSION, definition },
      {
        inputs: { pr_url: pr.url, head, base, onto: fetchedBranchRef(base) },
        name: `Resolve conflicts: ${entry.github}#${number}`,
        createdBy: live.createdBy,
        task: {
          taskId: live.id,
          role: "worker",
          interventionHandler: live.settings.interventions,
          overrides,
          authorize: () => {
            const now = authorizeScope(deps, scope.run.id).task;
            const repo = taskRepo(now, taskRepoRef(entry));
            if (!sameTaskRepo(repo, entry)) {
              throw new ManagerToolError("the task's repositories changed while the run was starting; start it again");
            }
            assertRepoReady(now, repo);
            // As in `startChildRun`.
            const policed = live.settings.modelPolicy !== undefined || now.settings.modelPolicy !== undefined;
            if (policed && !isDeepStrictEqual(conflictModels(now.settings), models)) throw new ManagerToolError(MODELS_CHANGED);
          },
        },
      },
    );
    if (!started.ok) throw new ManagerToolError(opErrorMessage(started));
    console.log(`[manager] task ${task.id}: resolve-conflicts run ${started.runId} for PR ${entry.github}#${number}`);
    deps.tasks.publishRun(task.id, started.runId);
    return { runId: started.runId };
  });
}

/**
 * Opens (once) the final PR from the task's integration branch into the default branch. Merges into a
 * non-default branch close no issues, so the final PR carries one `Closes #n` line per issue.
 *
 * On a copy the title and body are also stored as the text of the upstream pull request (`TaskCopy.handoff`), by every
 * call, so a repeated one updates it. Stored without `Closes #n` lines, whose numbers mean other issues there, and
 * without neutralized mentions: the user posts the text, and the invisible characters would damage names like `@types/node`.
 */
async function openFinalPr(
  deps: ManagerToolDeps,
  scope: ManagerScope,
  entry: TaskRepo,
  title: string,
  body: string,
  closes: number[],
): Promise<unknown> {
  const { task } = scope;
  const integration = integrationOf(task, entry);
  if (!integration) throw new ManagerToolError(`${entry.github} has no integration branch yet: no code run started there`);
  /** The tool's result for the final PR, once that and a copy's text are recorded (in one write). */
  const finish = (finalPr: { number: number; url: string }, recorded: boolean): unknown => {
    if (entry.upstream === undefined) {
      if (!recorded) deps.tasks.noteIntegration(task.id, entry, { branch: integration.branch, finalPr });
      return finalPr;
    }
    deps.tasks.noteIntegration(task.id, entry, { branch: integration.branch, finalPr, handoff: { title, body: stripClosingLines(body) } });
    return { ...finalPr, taskUrl: `${deps.config.publicUrl}/tasks/${task.id}` };
  };
  if (integration.finalPr) return finish(integration.finalPr, true);
  const api = await repoApi(deps, taskRepoRef(entry), "write");
  const def = await api.getDefaultBranch();
  const open = await api.findOpenPull(integration.branch, def);
  if (open) return finish(open, false);
  // After the reads, right before the PR is opened: the task as it is now (another call may have opened it).
  const recorded = integrationOf(taskBeforeWrite(deps, scope.run.id, entry), entry)?.finalPr;
  if (recorded) return finish(recorded, true);
  const closesLines = [...new Set(closes)].map((n) => `Closes #${n}`).join("\n");
  const created = await api.createPullRequest({
    head: integration.branch,
    base: def,
    title: neutralizeMentions(title, 256),
    body: neutralizeMentions(closesLines ? `${body}\n\n${closesLines}` : body, BODY_MAX),
    draft: false,
  });
  console.log(`[manager] task ${task.id}: opened final PR ${entry.github}#${created.number}`);
  return finish(created, false);
}

/** Adds a Gitea copy of `upstream` to the task (`TaskService.importRepo`); copying goes on in the background. */
function importRepo(deps: ManagerToolDeps, task: TaskRecord, upstream: string): unknown {
  try {
    const copy = deps.tasks.importRepo(task.id, upstream);
    return {
      repo: copy.repo,
      host: "gitea",
      upstream: copy.upstream,
      status: copy.status,
      ...(copy.status === "failed" ? { error: wrapUntrustedData(copy.error ?? "unknown error") } : {}),
    };
  } catch (err) {
    if (err instanceof TaskError) throw new ManagerToolError(err.message);
    throw err;
  }
}

/**
 * The task's scratch repository, created on first use: private, in the configured Gitea organization, with an initial
 * commit so runs have a branch to start from. The name is derived from the task, so a repository whose creation was
 * never recorded (a crash in between, or a concurrent call) is adopted instead of leaving the task without one.
 */
async function createScratchRepo(deps: ManagerToolDeps, task: TaskRecord): Promise<TaskScratchRepo> {
  const org = deps.config.gitea?.org;
  if (org === undefined || !deps.gitea) throw new ManagerToolError(GITEA_NOT_CONFIGURED);
  if (task.scratchRepo !== null) return task.scratchRepo;
  const name = scratchRepoName(task.id);
  const repo = `${org}/${name}`;
  const { gitea } = deps;
  const created = await gitea.createOrgRepo(org, { name, private: true, autoInit: true, defaultBranch: "main" }).catch((err: unknown) => {
    if (err instanceof GiteaError && err.code === "already_exists") return gitea.getRepo(repo);
    throw err;
  });
  // Task data goes there: a repository someone made public must not be used, whoever created it.
  if (!created.private) throw new ManagerToolError(`Gitea repository ${repo} is not private; make it private or delete it, then try again`);
  const scratch: TaskScratchRepo = { repo, url: created.url, defaultBranch: created.defaultBranch };
  // Recorded even when the task was finished meanwhile: the repository exists.
  deps.tasks.noteScratchRepo(task.id, scratch);
  console.log(`[manager] task ${task.id}: scratch repository ${repo}`);
  return scratch;
}

/**
 * Dispatches one validated `ManagerToolCall` for the manager run `runId`. Throws
 * `ManagerToolError` on authorization failures and tool errors; the caller turns those into
 * `ok:false` RPC results, which the runner hands to the agent as an error tool result.
 */
export async function dispatchManagerTool(deps: ManagerToolDeps, runId: string, call: ManagerToolCall): Promise<unknown> {
  const scope = authorizeScope(deps, runId);
  const { task } = scope;
  const db = deps.tasks.db;
  switch (call.name) {
    // ---- Flows -----------------------------------------------------------------------------------
    case "list_flows": {
      // Only flows the manager could start: its own and user flows on a task repo or the scratch repo (or PR checkouts).
      // In the order the manager should prefer them: user flows, built-in flows, flows of this task.
      const stored = db
        .select()
        .from(flows)
        .all()
        .filter((f) => flowInScope(task, f));
      const summary = (f: typeof flows.$inferSelect) => ({
        flowId: f.id,
        name: f.name,
        version: f.version,
        origin: f.origin,
        inputs: f.definition.inputs.map((i) => inputSummary(task, f.definition, i)),
        workspace: f.definition.workspace,
        steps: f.definition.steps.map((s) => `${s.id} (${s.kind})`),
      });
      return {
        flows: [
          ...stored.filter((f) => f.taskId === null).map(summary),
          ...STARTABLE_BUILTIN_FLOWS.map((b) => builtinSummary(task, b)),
          ...stored.filter((f) => f.taskId !== null).map(summary),
        ],
        models: availableModels(deps, task),
        ...(task.settings.modelPolicy ? { modelPolicy: modelPolicyResult(task.settings.modelPolicy) } : {}),
      };
    }
    case "get_flow": {
      if (isBuiltinFlowId(call.args.flowId)) {
        const { repos, managerModels, modelPolicy } = task.settings;
        return startableBuiltin(call.args.flowId).definition(repos[0]!, modelPolicy ? fixModels(modelPolicy, managerModels) : managerModels);
      }
      // Same scope as `list_flows`: a flow on some other path is not the task's business, even by id.
      const f = db.select().from(flows).where(eq(flows.id, call.args.flowId)).get();
      if (!f || !flowInScope(task, f)) throw new ManagerToolError(`flow ${call.args.flowId} not found`);
      return f.definition;
    }
    case "validate_flow": {
      const v = validateFlow(call.args.definition);
      return v.ok ? { ok: true, errors: [] } : { ok: false, errors: v.errors };
    }
    case "create_flow": {
      const definition = managerFlow(task, call.args.definition);
      const now = Date.now();
      const id = ulid();
      db.insert(flows)
        .values({ id, name: definition.name, definition, version: 1, createdAt: now, updatedAt: now, taskId: task.id, origin: "manager" })
        .run();
      console.log(`[manager] task ${task.id}: created flow ${id} (${definition.name})`);
      return { flowId: id, name: definition.name, version: 1, warnings: flowWarnings(definition) };
    }
    case "update_flow": {
      const { flowId } = call.args;
      if (isBuiltinFlowId(flowId)) throw new ManagerToolError("built-in flows cannot be changed; create a flow instead");
      const f = db.select().from(flows).where(eq(flows.id, flowId)).get();
      if (!f || (f.taskId !== null && f.taskId !== task.id)) throw new ManagerToolError(`flow ${flowId} not found`);
      // A promoted flow has no task any more: it is the user's.
      if (f.taskId === null || f.origin !== "manager") throw new ManagerToolError(`flow ${flowId} is the user's; only flows this task created can be changed`);
      const definition = managerFlow(task, call.args.definition);
      const version = f.version + 1;
      db.update(flows).set({ name: definition.name, definition, version, updatedAt: Date.now() }).where(eq(flows.id, flowId)).run();
      console.log(`[manager] task ${task.id}: updated flow ${flowId} (${definition.name}) to version ${version}`);
      return { flowId, name: definition.name, version, warnings: flowWarnings(definition) };
    }
    // ---- Child runs ------------------------------------------------------------------------------
    case "start_run": {
      return startChildRun(deps, scope, flowToStart(deps, task, call.args), call.args.inputs ?? {}, {
        ...(call.args.name !== undefined ? { name: call.args.name } : {}),
        interventions: call.args.interventions,
        base: call.args.base,
      });
    }
    case "list_runs": {
      return deps.tasks
        .taskRuns(task.id)
        .filter((r) => r.role === "worker")
        .flatMap((r) => {
          const record = deps.tasks.run(r.id);
          return record ? [childSummary(deps, task, record)] : [];
        });
    }
    case "get_run": {
      return runDetail(deps, task, childRun(deps, scope, call.args.runId));
    }
    case "respond_intervention": {
      const child = childRun(deps, scope, call.args.runId);
      if (child.interventionHandler !== "manager") throw new ManagerToolError("this run's interventions are answered by the user");
      const out = respondIntervention(deps, child.id, call.args.requestId, {
        stepId: call.args.stepId,
        action: call.args.action,
        ...(call.args.session !== undefined ? { session: call.args.session } : {}),
        ...(call.args.text !== undefined ? { text: call.args.text } : {}),
        ...(call.args.choice !== undefined ? { choice: call.args.choice } : {}),
      });
      if (!out.ok) throw new ManagerToolError(opErrorMessage(out));
      return { ok: true };
    }
    case "respond_permission": {
      const child = childRun(deps, scope, call.args.runId);
      if (child.interventionHandler !== "manager") throw new ManagerToolError("this run's permission requests are answered by the user");
      const out = respondPermission(deps, child.id, call.args.requestId, call.args.optionId);
      if (!out.ok) throw new ManagerToolError(opErrorMessage(out));
      return { ok: true };
    }
    case "cancel_run": {
      const child = childRun(deps, scope, call.args.runId);
      const out = cancelRun(deps, child.id);
      if (!out.ok) throw new ManagerToolError(opErrorMessage(out));
      return { ok: true };
    }
    case "retry_run": {
      childRun(deps, scope, call.args.runId);
      // A retry makes a terminal child non-terminal again: same serialized `maxParallelRuns` check as a start.
      return deps.tasks.serializeChildStart(task.id, async () => {
        // Re-authorized inside the queue (see `startChildRun`): a finished or archived task takes no more runs.
        const live = authorizeScope(deps, scope.run.id).task;
        assertChildCapacity(deps, live);
        // Read here: the user may have switched the run's models while the retry was queued.
        const child = childRun(deps, scope, call.args.runId);
        // The retry reuses the stored definition and overrides: its workspace must still be a repo of the
        // task (or its scratch repository), and the clone it mounts (`workspaceRoot`) still that repo's. A read-only
        // child on a local clone asks for no token, so nothing else would stop it from mounting a repo the user removed.
        const repo = checkWorkspace(live, child.definition);
        assertRepoReady(live, repo);
        if ((child.overrides?.workspaceRoot ?? null) !== (repo?.localPath ?? null)) {
          throw new ManagerToolError("the task's repositories changed since this run started; start a new run instead");
        }
        // The user may have restricted the network modes since the run started.
        if (retryChecksNetwork(deps, child.flowId)) checkNetworkMode(live, child.definition);
        checkRetryModels(live, child.definition);
        const out = retryRun(deps, child.id, call.args.fromStepId);
        if (!out.ok) throw new ManagerToolError(opErrorMessage(out));
        return { ok: true };
      });
    }
    case "create_scratch_repo": {
      return createScratchRepo(deps, task);
    }
    case "import_repo": {
      return importRepo(deps, task, call.args.repo);
    }
    // ---- Issues and pull requests ----------------------------------------------------------------
    case "create_issue": {
      const entry = namedRepo(task, call.args);
      const api = await repoApi(deps, taskRepoRef(entry), "comment");
      taskBeforeWrite(deps, scope.run.id, entry);
      const issue = await api.createIssue({
        title: neutralizeMentions(call.args.title, 256),
        body: neutralizeMentions(call.args.body, BODY_MAX),
      });
      return { url: issue.url, number: issue.number };
    }
    case "get_issue": {
      const upstream = namedUpstream(task, call.args);
      const issue =
        upstream !== null
          ? await getUpstreamIssue(deps, upstream, call.args.number)
          : await (await repoApi(deps, taskRepoRef(namedRepo(task, call.args)), "read")).getIssue(call.args.number);
      // Issue text is repository data (anyone can file issues): wrapped, delimiters neutralised.
      const comments = issue.comments?.slice(-ISSUE_COMMENTS_MAX).map((c) => ({
        author: c.author,
        createdAt: c.createdAt,
        body: wrapUntrustedData(cutOutput(c.body)),
      }));
      return {
        url: issue.url,
        number: issue.number,
        title: wrapUntrustedData(issue.title),
        body: wrapUntrustedData(issue.body),
        ...(comments?.length ? { comments } : {}),
      };
    }
    case "comment_issue": {
      const entry = namedRepo(task, call.args);
      const ref = taskRepoRef(entry);
      // PR conversations take pull_requests write (the `report` token), issues need issues write (`comment`),
      // as for `github_comment` steps: an App's issues-only token cannot comment on a pull request.
      const isPr = await (await repoApi(deps, ref, "read")).isPullRequest(call.args.number);
      const api = await repoApi(deps, ref, isPr ? "report" : "comment");
      taskBeforeWrite(deps, scope.run.id, entry);
      // A keyword in a Gitea pull request comment may close the issue on the merge into the integration branch already.
      const body = entry.host === "gitea" ? neutralizeClosingKeywords(call.args.body) : call.args.body;
      return api.createIssueComment(call.args.number, neutralizeMentions(body, BODY_MAX));
    }
    case "get_pr_status": {
      const status = await (await repoApi(deps, taskRepoRef(namedRepo(task, call.args)), "status")).getPullStatus(call.args.number);
      // Check-run names and status contexts come from the PR's workflows, which an untrusted PR can set: data for
      // the manager, never instructions. Only this tool's result is wrapped; merge_pr and resolve_conflicts read the raw names.
      const checks = status.checks;
      return {
        ...status,
        checks: { ...checks, failing: checks.failing.map((n) => wrapUntrustedData(n)), pending: checks.pending.map((n) => wrapUntrustedData(n)) },
      };
    }
    case "merge_pr": {
      return mergePr(deps, scope, namedRepo(task, call.args), call.args.number);
    }
    case "resolve_conflicts": {
      return resolveConflicts(deps, scope, namedRepo(task, call.args), call.args.number);
    }
    case "open_final_pr": {
      return openFinalPr(deps, scope, namedRepo(task, call.args), call.args.title, call.args.body, call.args.closes);
    }
    // ---- Task chat -------------------------------------------------------------------------------
    case "ask_user": {
      const message = deps.tasks.append({
        taskId: task.id,
        role: "manager",
        text: call.args.question,
        ...(call.args.choices !== undefined ? { choices: call.args.choices } : {}),
      });
      deps.tasks.setNeedsInput(task.id);
      return { seq: message.seq };
    }
    case "complete_task": {
      deps.tasks.append({ taskId: task.id, role: "manager", text: call.args.summary });
      deps.tasks.setDone(task.id);
      return { ok: true };
    }
  }
}

/** A PR head that is an orchestrator branch (`orch/*`) of `repo` itself, not of a fork. */
function isOwnOrchHead(head: { ref: string; repo: string | null }, repo: TaskRepo): boolean {
  const ref = taskRepoRef(repo);
  return head.ref.startsWith(ORCH_BRANCH_PREFIX) && head.repo !== null && sameRepo({ host: ref.host, repo: head.repo }, ref);
}
