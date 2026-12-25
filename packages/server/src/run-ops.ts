// Run operations shared by the REST handlers (`api/runs.ts`), the manager tools, the Matrix bridge and the user tools:
// one convention for creating, cancelling, retrying and answering runs, so all paths validate identically.
import {
  ElicitationAction,
  type FlowDefinition,
  type GitHubIssueInput,
  harnessModelErrors,
  type HarnessModels,
  type InputDef,
  INTERVENTION_MESSAGE_ISSUE,
  type InterventionAction,
  InterventionAnswer,
  interventionMessageValid,
  isEmptyInputValue,
  isGitHubInput,
  materializeFlow,
  type MeResponse,
  parseInputValue,
  type PullRequestInput,
  RUN_NAME_MAX,
  type RunDefinition,
  type RunOverrides,
  type RunRow,
  type RunStatus,
} from "@orch/protocol";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { initialPullRunStatus, insertRun, pullRequestInput } from "./createRun";
import { schema } from "./db";
import type { AppDeps } from "./deps";
import { GiteaError } from "./gitea/api";
import { giteaWorkspaceError } from "./gitea/workspace";
import { GitHubError, parsePullUrl } from "./github/api";
import { RpcError } from "./hub";
import { type Op, type OpError, opFailure } from "./ops";
import { parseIssueRef, repoApi } from "./repo-api";
import { publicRun } from "./run-queries";
import { runRow } from "./rows";
import { isTerminal, type RetryRefusal } from "./runs";

const { runs, runSteps } = schema;

// Request bodies of the user's run actions, shared by REST and the user tools.
export const CreateRunBody = z
  .object({
    inputs: z
      .record(z.string(), z.string())
      .optional()
      .describe("Input values by key, as text; issue and pull request inputs take the URL. An input left out or empty takes its default"),
    name: z.string().trim().min(1).max(RUN_NAME_MAX).optional().describe("Display name of the run"),
    autoName: z.boolean().optional().describe("Let a model name the run from its inputs; not together with name"),
  })
  .refine((b) => !(b.name !== undefined && b.autoName), {
    message: "Pass either name or autoName, not both",
    path: ["name"],
  });
export const PermissionBody = z.object({
  optionId: z.string().min(1).nullable().describe("One of the request's option ids; null rejects the request"),
});
export const RetryBody = z.object({
  fromStepId: z.string().min(1).optional().describe("Step to restart from; default: the first unfinished one"),
});
export const ElicitationBody = z.object({
  action: ElicitationAction.describe("accept sends content; decline and cancel refuse the request"),
  content: z.record(z.string(), z.unknown()).optional().describe("Answer matching the request's requestedSchema"),
});
export const InterventionBody = InterventionAnswer.refine(interventionMessageValid, INTERVENTION_MESSAGE_ISSUE);

/** Time the runner gets to take a model switch (it may queue behind a harness restart for an earlier one). */
const SET_MODELS_TIMEOUT_MS = 30_000;

export interface TaskRunOrigin {
  taskId: string;
  role: "manager" | "worker";
  /** Task child runs: who answers interventions and permission requests. */
  interventionHandler?: "user" | "manager";
  /** Task child runs: workspace/push overrides sent with `job.assign`. */
  overrides?: RunOverrides;
  /**
   * Task child runs: re-checks the task right before the run row is inserted (input resolution awaits GitHub, and
   * the task may be archived or finished meanwhile); throwing aborts the start.
   */
  authorize?: () => void;
}

export interface StartRunOptions {
  inputs: Record<string, string>;
  name?: string;
  autoName?: boolean;
  createdBy: string | null;
  task?: TaskRunOrigin;
}

export type InputResolution =
  | { ok: true; inputs: Record<string, unknown>; untrustedPullSource: boolean }
  | { ok: false; status: 400 | 502; body: { error: string } | { errors: string[] } };

/**
 * The checks of `resolveInputs` that need no GitHub lookup: undeclared keys, required GitHub inputs left empty, and
 * value inputs through `parseInputValue` (an empty one takes its `default`, else `""`; a required one must have a
 * value after defaults). `inputs` holds the parsed value inputs only: GitHub inputs cannot be bound, so these are
 * all `materializeFlow` needs.
 */
export function checkRawInputs(
  defs: InputDef[],
  raw: Record<string, string>,
): { ok: true; inputs: Record<string, unknown> } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const declared = new Set(defs.map((d) => d.key));
  for (const key of Object.keys(raw)) if (!declared.has(key)) errors.push(`inputs.${key}: not declared by the flow`);
  const inputs: Record<string, unknown> = {};
  for (const d of defs) {
    const value = raw[d.key] ?? "";
    if (isGitHubInput(d)) {
      if (d.required && !value.trim()) errors.push(`inputs.${d.key}: required`);
      continue;
    }
    const parsed = parseInputValue(d, value);
    if (!parsed.ok) errors.push(`inputs.${d.key}: ${parsed.error}`);
    else if (d.required && isEmptyInputValue(parsed.value)) errors.push(`inputs.${d.key}: required`);
    else inputs[d.key] = parsed.value;
  }
  return errors.length ? { ok: false, errors } : { ok: true, inputs };
}

/**
 * Checks raw string inputs against the flow's `InputDef`s (`checkRawInputs`), then resolves `github_issue` and
 * `github_pull_request` URLs (empty: `null`). An issue may also be one on the configured Gitea, in its organization;
 * pull requests are GitHub only. `untrustedPullSource` reports a fork or first-time-contributor pull request input.
 */
export async function resolveInputs(
  deps: Pick<AppDeps, "config" | "credentials" | "github" | "gitea">,
  defs: InputDef[],
  raw: Record<string, string>,
): Promise<InputResolution> {
  const checked = checkRawInputs(defs, raw);
  if (!checked.ok) return { ok: false, status: 400, body: { errors: checked.errors } };
  const { inputs } = checked;

  let untrustedPullSource = false;
  for (const d of defs) {
    if (!isGitHubInput(d)) continue;
    const value = raw[d.key] ?? "";
    if (!value.trim()) {
      inputs[d.key] = null;
      continue;
    }
    try {
      const resolved = await fetchGitHubInput(deps, d.type, value);
      if (!resolved) return { ok: false, status: 400, body: { error: invalidUrl(d.type, deps.gitea !== null) } };
      inputs[d.key] = resolved.value;
      untrustedPullSource ||= resolved.untrustedSource;
    } catch (err) {
      if (!(err instanceof GitHubError || err instanceof GiteaError)) throw err;
      const clientSide = err.status >= 400 && err.status < 500;
      return { ok: false, status: clientSide ? 400 : 502, body: { error: `inputs.${d.key}: ${err.message}` } };
    }
  }
  return { ok: true, inputs: Object.fromEntries(defs.map((d) => [d.key, inputs[d.key]])), untrustedPullSource };
}

function invalidUrl(type: "github_issue" | "github_pull_request", gitea: boolean): string {
  if (type === "github_pull_request") return "Invalid GitHub pull request URL";
  return gitea ? "Invalid GitHub or Gitea issue URL" : "Invalid GitHub issue URL";
}

/** The issue or pull request at `url`, or null when it is not the URL of one. */
async function fetchGitHubInput(
  deps: Pick<AppDeps, "config" | "credentials" | "github" | "gitea">,
  type: "github_issue" | "github_pull_request",
  url: string,
): Promise<{ value: GitHubIssueInput | PullRequestInput; untrustedSource: boolean } | null> {
  const ref = type === "github_issue" ? parseIssueRef(deps.config.gitea, url) : parsePullUrl(url);
  if (!ref) return null;
  if (ref.host === "gitea") {
    const issue = await (await repoApi(deps, ref, "read")).getIssue(ref.number);
    const value: GitHubIssueInput = { host: "gitea", url: issue.url, repo: ref.repo, number: issue.number, title: issue.title, body: issue.body };
    return { value, untrustedSource: false };
  }
  // A repo the App cannot access is a 4xx GitHubError (an input problem); other credential failures are server errors.
  const token = deps.credentials.configured ? await deps.credentials.tokenFor(ref.repo, "read") : null;
  if (type === "github_issue") return { value: await deps.github.getIssue(ref, token), untrustedSource: false };
  const pr = await deps.github.getPull(ref, token);
  return { value: pullRequestInput(pr), untrustedSource: pr.untrustedSource };
}

/**
 * The definition a run of `def` with these inputs gets, or why this server cannot run it. Changes nothing. The Gitea check
 * is on the materialized copy: an input can set the workspace repository.
 */
export function materializeRun(deps: Pick<AppDeps, "config">, def: FlowDefinition, inputs: Record<string, unknown>): Op<{ definition: FlowDefinition }> {
  const materialized = materializeFlow(def, inputs);
  if (!materialized.ok) return { ok: false, status: 400, body: { errors: materialized.errors } };
  const giteaError = giteaWorkspaceError(deps.config.gitea, materialized.flow.workspace);
  return giteaError === null ? { ok: true, definition: materialized.flow } : opFailure(400, giteaError);
}

/**
 * Creates a run of `flow` with resolved inputs, applying the flow's `forkPolicy` for PR runs. The run keeps its
 * own materialized copy (`materializeFlow`: bound fields filled in from the inputs), so scheduler, runner and retry
 * read final values. Task runs pass `opts.task` (role, handler and overrides) straight into `insertRun`. A dedupe
 * loss (`insertRun` returning null) is impossible for manual starts, so it fails loudly.
 */
export async function startRun(
  deps: AppDeps,
  flow: { id: string; version: number; definition: FlowDefinition },
  opts: StartRunOptions,
): Promise<Op<{ runId: string }>> {
  const resolved = await resolveInputs(deps, flow.definition.inputs, opts.inputs);
  if (!resolved.ok) return resolved;
  const materialized = materializeRun(deps, flow.definition, resolved.inputs);
  if (!materialized.ok) return materialized;
  const status = initialPullRunStatus(flow.definition.trigger, resolved.untrustedPullSource);
  if (status === null) {
    return { ok: false, status: 403, body: { error: 'Flow forkPolicy is "skip": fork and first-time-contributor pull requests never run' } };
  }
  opts.task?.authorize?.();
  const id = insertRun(
    deps,
    { ...flow, definition: materialized.definition },
    resolved.inputs,
    {
      triggerKind: "manual",
      createdBy: opts.createdBy,
      status,
      ...(opts.task !== undefined ? { taskId: opts.task.taskId, role: opts.task.role } : {}),
      ...(opts.task?.interventionHandler !== undefined ? { interventionHandler: opts.task.interventionHandler } : {}),
      ...(opts.task?.overrides !== undefined ? { overrides: opts.task.overrides } : {}),
    },
    {
      ...(opts.name !== undefined ? { name: opts.name } : {}),
      ...(opts.autoName ? { autoName: true } : {}),
    },
  );
  if (id === null) throw new Error("unreachable: manual runs have no dedupe key");
  const github = deps.runs.get(id)!.github;
  if (github) {
    console.log(`[runs] flow ${flow.definition.name} started on ${github.repo}#${github.number} → run ${id} (${status})`);
    deps.checks.createCheckRun(id, status === "awaiting_approval");
  }
  deps.scheduler.kick();
  return { ok: true, runId: id };
}

/** A run `user` starts themselves (null: auth mode `none`); `flow` is a stored one (`storedFlow`). */
export async function startUserRun(
  deps: AppDeps,
  flow: { id: string; version: number; definition: FlowDefinition },
  body: z.output<typeof CreateRunBody>,
  user: MeResponse["user"],
): Promise<Op<{ run: RunRow }>> {
  const started = await startRun(deps, flow, {
    inputs: body.inputs ?? {},
    createdBy: user?.id ?? null,
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.autoName !== undefined ? { autoName: body.autoName } : {}),
  });
  return started.ok ? { ok: true, run: runRow(deps.runs.get(started.runId)!) } : started;
}

export function cancelRun(deps: Pick<AppDeps, "runs">, runId: string): Op {
  if (!publicRun(deps, runId)) return opFailure(404, "Run not found");
  switch (deps.runs.cancel(runId)) {
    case "not_found":
      return { ok: false, status: 404, body: { error: "Run not found" } };
    case "already_terminal":
      return { ok: false, status: 409, body: { error: "Run already finished" } };
    default:
      return { ok: true };
  }
}

/** Moves a run waiting for approval (`awaiting_approval`) to the queue; `by` names the approver for the log. */
export function approveRun(deps: Pick<AppDeps, "db" | "runs" | "scheduler">, runId: string, by: string): Op {
  if (!publicRun(deps, runId)) return opFailure(404, "Run not found");
  const approved = deps.db
    .update(runs)
    .set({ status: "queued" })
    .where(and(eq(runs.id, runId), eq(runs.status, "awaiting_approval")))
    .returning({ id: runs.id })
    .all();
  if (approved.length === 0) {
    const run = deps.runs.get(runId)!;
    return { ok: false, status: 409, body: { error: `Run is ${run.status}, not awaiting approval` } };
  }
  console.log(`[runs] run ${runId} approved by ${by}`);
  deps.runs.hub.publishRunChange(runId);
  deps.scheduler.kick();
  return { ok: true };
}

function retryRefused(run: { status: RunStatus }, error: "not_found" | RetryRefusal): OpError {
  switch (error) {
    case "not_found":
      return opFailure(404, "Run not found");
    case "not_retryable":
      return opFailure(409, `Run is ${run.status}; only failed or cancelled runs can be retried`);
    case "unfinished_steps":
      return opFailure(409, "Cannot skip unfinished steps");
    case "mid_skipped_branch":
      return opFailure(409, "This step is in a branch the run did not take; run from the first step of that branch");
    case "bad_step":
      return opFailure(400, "Invalid step index");
  }
}

/** Every check of `retryRun`, and the step it would start from now. Changes nothing. */
export function checkRetry(
  deps: Pick<AppDeps, "db" | "runs" | "config">,
  runId: string,
  fromStepId?: string,
): Op<{ run: typeof runs.$inferSelect; fromStepIdx: number }> {
  const run = publicRun(deps, runId);
  if (!run) return { ok: false, status: 404, body: { error: "Run not found" } };
  // A manager restarts only through its task (`TaskService.ensureManager`): retrying an old one could bring it
  // back next to the live replacement, and two managers would act on the same inbox.
  if (run.role === "manager") {
    return { ok: false, status: 409, body: { error: "Manager runs cannot be retried; send the task a message to restart its manager" } };
  }
  let fromStepIdx = 0;
  if (fromStepId !== undefined) {
    fromStepIdx = run.definition.steps.findIndex((s) => s.id === fromStepId);
    if (fromStepIdx < 0) return { ok: false, status: 400, body: { error: `Unknown step "${fromStepId}"` } };
  } else {
    // Default: the first step (definition order) that is neither succeeded nor skipped (`skipped` steps
    // were bypassed by a loop stop or sit in a condition branch not taken, and count as done); the last step when all are done.
    const done = new Set(
      deps.db
        .select({ stepId: runSteps.stepId, status: runSteps.status })
        .from(runSteps)
        .where(eq(runSteps.runId, runId))
        .all()
        .filter((s) => s.status === "succeeded" || s.status === "skipped")
        .map((s) => s.stepId),
    );
    fromStepIdx = run.definition.steps.findIndex((s) => !done.has(s.id));
    if (fromStepIdx < 0) fromStepIdx = run.definition.steps.length - 1;
  }
  // The server config may have changed since the run was created.
  const giteaError = giteaWorkspaceError(deps.config.gitea, run.definition.workspace);
  if (giteaError !== null) return { ok: false, status: 400, body: { error: giteaError } };
  const refusal = deps.runs.retryRefusal(run, fromStepIdx);
  return refusal === null ? { ok: true, run, fromStepIdx } : retryRefused(run, refusal);
}

export function retryRun(deps: AppDeps, runId: string, fromStepId?: string): Op {
  const checked = checkRetry(deps, runId, fromStepId);
  if (!checked.ok) return checked;
  const { run, fromStepIdx } = checked;
  const outcome = deps.runs.retry(runId, fromStepIdx);
  if (!outcome.ok) return retryRefused(run, outcome.error);
  console.log(`[runs] run ${runId} retry from step ${run.definition.steps[fromStepIdx]?.id ?? fromStepIdx}`);
  // Any PR run (webhook or manual) needs a fresh check run for the retried execution.
  if (run.github) deps.checks.createCheckRun(runId, false);
  deps.scheduler.kick();
  return { ok: true };
}

/**
 * Hands a task child run's requests to the user or back to the manager. The manager reads the field at event time;
 * handing back also re-delivers the requests still open (`ManagerService.onHandlerChanged`).
 */
export function setRunHandler(
  deps: Pick<AppDeps, "db" | "runs" | "tasks" | "manager">,
  runId: string,
  handler: "user" | "manager",
): Op<{ run: RunRow }> {
  const run = publicRun(deps, runId);
  if (!run) return opFailure(404, "Run not found");
  if (run.taskId === null || run.role !== "worker") return opFailure(400, "Only a task's worker runs have an intervention handler");
  const previous = run.interventionHandler ?? deps.tasks.get(run.taskId)?.settings.interventions;
  const updated = deps.db.update(runs).set({ interventionHandler: handler }).where(eq(runs.id, runId)).returning().get();
  if (previous !== undefined) deps.manager.onHandlerChanged(runId, previous);
  return { ok: true, run: runRow(updated) };
}

/**
 * Replaces the run's harness models (every role). A run its runner holds switches first, over the `job.setModels`
 * RPC: the stored definition is written here once the runner took it, and in any case by the projection of the
 * runner's `run.models` event (so a call that timed out or lost the runner after sending still ends up stored).
 * Queued runs pick the stored models up with `job.assign`, failed and cancelled ones on retry.
 */
export async function setRunModels(
  deps: Pick<AppDeps, "db" | "runs" | "hub">,
  runId: string,
  models: HarnessModels,
): Promise<Op<{ run: RunRow }>> {
  const run = publicRun(deps, runId);
  const errors = harnessModelErrors(models, "");
  if (errors.length) return { ok: false, status: 400, body: { errors } };
  return run ? switchRunModels(deps, run, models) : opFailure(404, "Run not found");
}

/** `setRunModels` for a run the caller may change: also a conversation's assistant run (`AssistantService.setModel`). */
export async function switchRunModels(
  deps: Pick<AppDeps, "db" | "runs" | "hub">,
  run: { id: string; status: RunStatus; runnerId: string | null },
  models: HarnessModels,
): Promise<Op<{ run: RunRow }>> {
  const runId = run.id;
  if (run.status === "succeeded") return opFailure(409, "Run already finished");
  if (run.status === "assigned" || run.status === "running" || run.status === "awaiting_input") {
    if (!run.runnerId || !deps.hub.isConnected(run.runnerId)) return opFailure(409, "Runner offline");
    try {
      await deps.hub.rpc(run.runnerId, "job.setModels", { runId, models }, SET_MODELS_TIMEOUT_MS);
    } catch (err) {
      if (!(err instanceof RpcError)) throw err;
      if (err.kind === "offline") return opFailure(409, "Runner offline");
      return opFailure(502, `Runner did not switch models: ${err.message}`);
    }
  }
  // Fast path for live runs (the `run.models` projection writes the same set); the only write for the others.
  const definition = deps.runs.get(runId)!.definition;
  deps.db
    .update(runs)
    .set({ definition: { ...definition, harness: { id: definition.harness.id, ...models } } })
    .where(eq(runs.id, runId))
    .run();
  console.log(`[runs] run ${runId} models switched to ${models.model}`);
  return { ok: true, run: runRow(deps.runs.get(runId)!) };
}

/** Resolves the live runner holding a non-terminal run, or an op error. */
function holder(deps: Pick<AppDeps, "runs" | "hub">, runId: string): { ok: true; runnerId: string } | OpError {
  const run = publicRun(deps, runId);
  if (!run) return { ok: false, status: 404, body: { error: "Run not found" } };
  if (isTerminal(run.status)) return { ok: false, status: 409, body: { error: "Run already finished" } };
  if (!run.runnerId || !deps.hub.isConnected(run.runnerId)) return { ok: false, status: 409, body: { error: "Runner offline" } };
  return { ok: true, runnerId: run.runnerId };
}

export function respondPermission(deps: AppDeps, runId: string, requestId: string, optionId: string | null): Op {
  const h = holder(deps, runId);
  if (!h.ok) return h;
  deps.hub.sendToRunner(h.runnerId, { t: "permission.respond", runId, requestId, optionId });
  return { ok: true };
}

export function respondElicitation(
  deps: AppDeps,
  runId: string,
  requestId: string,
  action: ElicitationAction,
  content?: Record<string, unknown>,
): Op {
  const h = holder(deps, runId);
  if (!h.ok) return h;
  deps.hub.sendToRunner(h.runnerId, {
    t: "elicitation.respond",
    runId,
    requestId,
    action,
    ...(content === undefined ? {} : { content }),
  });
  return { ok: true };
}

/** Why the step an answer names cannot take its action or choice, or null. */
export function interventionAnswerError(definition: Pick<RunDefinition, "steps">, { stepId, action, choice }: InterventionAnswer): string | null {
  const step = definition.steps.find((s) => s.id === stepId);
  const isAskLoop = step?.kind === "loop" && step.stop.when === "ask";
  if (step?.kind !== "intervention" && !isAskLoop) return `Step "${stepId}" is not an intervention step`;
  if (action === "repeat" && !isAskLoop) return `Step "${stepId}" cannot be repeated`;
  const choices = step.kind === "intervention" ? step.choices : undefined;
  if (choice !== undefined && !choices) return `Step "${stepId}" has no choices`;
  if (choice !== undefined && action !== "continue") return `A choice goes with "continue", not "${action}"`;
  if (choices && action === "continue" && !choices.some((ch) => ch.id === choice)) {
    return `Step "${stepId}" requires a choice (${choices.map((ch) => ch.id).join(", ")})`;
  }
  return null;
}

/** Answers an intervention gate: chat with a session, continue (with the pick on gates with choices), repeat (ask loop), or cancel. */
export function respondIntervention(
  deps: AppDeps,
  runId: string,
  requestId: string,
  answer: InterventionAnswer,
): Op {
  const h = holder(deps, runId);
  if (!h.ok) return h;
  const error = interventionAnswerError(deps.runs.get(runId)!.definition, answer);
  if (error !== null) return opFailure(400, error);
  const { action, session, text, choice } = answer;
  deps.hub.sendToRunner(h.runnerId, {
    t: "intervention.respond",
    runId,
    requestId,
    action,
    ...(session === undefined ? {} : { session }),
    ...(text === undefined ? {} : { text }),
    ...(choice === undefined ? {} : { choice }),
  });
  return { ok: true };
}
