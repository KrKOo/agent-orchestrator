import {
  HarnessModels,
  INTERVENTION_MESSAGE_ISSUE,
  InterventionAnswer,
  interventionMessageValid,
  type RunEvent,
  type RunRow,
  RunsQuery,
  RunStatus,
  runsCursor,
  SetRunHandlerBody,
  TRUNCATED_MARK,
} from "@orch/protocol";
import { z } from "zod";
import {
  approveRun,
  cancelRun,
  checkRetry,
  ElicitationBody,
  interventionAnswerError,
  PermissionBody,
  respondElicitation,
  respondIntervention,
  respondPermission,
  RetryBody,
  retryRun,
  setRunHandler,
  setRunModels,
} from "../run-ops";
import type { AppDeps } from "../deps";
import type { UnansweredRequest } from "../manager";
import { attemptStart } from "../run-inbox";
import { listRuns, publicRun, runDetail, runEventsAfter } from "../run-queries";
import { isTerminal } from "../runs";
import { type Json, RESULT_MAX } from "./bounded";
import { runDocument, show, SOURCES } from "./documents";
import { describe, plain, plainValue, quoted, SUMMARY_MAX, target } from "./summary";
import { defineTool, page, ROW_ROOM, unwrap, UserToolError } from "./tool";

export const RunId = z.string().min(1).describe("Run id");
const RequestId = z.string().min(1).describe("requestId of the open request, from openRequests of get_run");

/** Rows read per page; hardly more fit a result. */
const RUNS_LIMIT = 100;
const EVENTS_LIMIT = 500;

/** A run without its definition and inputs, which `get_run` has. */
export function runSummary(run: RunRow): Json {
  const { definition: _definition, inputs: _inputs, ...row } = run;
  return show(row, SOURCES.run(run.id), ROW_ROOM, "/run");
}

const shownRun = (deps: Pick<AppDeps, "db" | "runs">, runId: string): RunRow => unwrap(runDetail(deps, runId)).detail.run;
const runTarget = (run: RunRow) => `run ${target(run.name ?? run.flowName, run.id)} of flow ${quoted(run.flowName)}`;

/**
 * The request a card about answering it shows, and its `basis`; null once it was answered or the run ended. The runner
 * ignores an answer to a closed request, so a card about one must not be run as if it had an effect.
 */
function openRequest<T extends UnansweredRequest["type"]>(deps: Pick<AppDeps, "runs" | "manager">, runId: string, type: T, requestId: string) {
  const run = publicRun(deps, runId);
  if (!run || isTerminal(run.status)) return null;
  const open = deps.manager.unansweredRequestsOf([runId]).get(runId) ?? [];
  return open.find((e): e is Extract<UnansweredRequest, { type: T }> => e.type === type && e.payload.requestId === requestId) ?? null;
}

/** What a run about a pull request works on, for cards that let it start. */
const pullRequestLines = ({ github, trust }: RunRow): string[] =>
  github ? [`It runs on ${plain(github.repo)}#${github.number} at commit ${plain(github.headSha)}, trust ${trust}.`] : [];

/** The ACP kinds of permission options in words; the name of an option is up to the agent that asks. */
const OPTION_KINDS = new Map([
  ["allow_once", "allow once"],
  ["allow_always", "allow always"],
  ["reject_once", "reject once"],
  ["reject_always", "reject always"],
]);

/**
 * The card for an answer to `request`, a request of the run as it was stored. Refuses one the user could not see in full:
 * too long, or cut by the runner's outbox already.
 */
function answerCard(run: RunRow, request: unknown, lines: string[]): string[] {
  const cut = JSON.stringify(request).includes(JSON.stringify(TRUNCATED_MARK).slice(1, -1));
  if (cut || lines.join("\n").length > SUMMARY_MAX) {
    throw new UserToolError(`This request is too long to show in full for a confirmation; the user can answer it on the run's page, /runs/${run.id}`);
  }
  return lines;
}

const answered = { ok: true, note: "Sent to the run; get_run shows the outcome." };

export const RUN_TOOLS = [
  defineTool({
    name: "list_runs",
    description:
      "List runs, newest first, without their definitions and inputs. Filters combine. When more is true, repeat the call with the same filters and the fields of next.",
    readOnly: true,
    webMethods: ["listRuns"],
    assistant: "auto",
    args: z.object({
      flowId: z.string().optional().describe("Only runs of this flow"),
      status: z.array(RunStatus).optional().describe("Only runs in one of these states"),
      q: RunsQuery.shape.q.describe("Only runs whose name or id contains this text"),
      taskId: RunsQuery.shape.taskId.describe("Only runs of this task"),
      handler: SetRunHandlerBody.shape.handler
        .optional()
        .describe("user: runs whose requests the user answers, and those waiting for approval; manager: runs whose requests a task's manager answers"),
      before: RunsQuery.shape.before.describe("From next of the previous page"),
    }),
    run: ({ deps }, { status, handler, ...filters }) => {
      const rows = listRuns(deps, { ...filters, handler, status: status?.length ? status : undefined }, RUNS_LIMIT + 1);
      const { items, ...rest } = page(rows.slice(0, RUNS_LIMIT), runSummary, (r) => ({ before: runsCursor(r) }), rows.length > RUNS_LIMIT);
      return { runs: items, ...rest };
    },
  }),
  defineTool({
    name: "get_run",
    description:
      "Get one run: openRequests (what waits for an answer: permissions, elicitations and interventions, with the ids respond_permission, respond_elicitation and respond_intervention take), the run with its definition and inputs, its steps with status, output and submitted fields (structured), and its findings.",
    readOnly: true,
    webMethods: ["getRun"],
    assistant: "auto",
    args: z.object({ runId: RunId }),
    run: (ctx, { runId }) => show(runDocument(ctx, runId), SOURCES.run(runId), RESULT_MAX),
  }),
  defineTool({
    name: "list_run_events",
    description:
      "Read a run's event log in order: agent messages and tool calls, step inputs, shell output, status changes. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["getRunEvents"],
    assistant: "auto",
    args: z.object({
      runId: RunId,
      afterSeq: z.number().int().min(0).default(0).describe("Only events after this seq; from next of the previous page"),
    }),
    run: ({ deps }, { runId, afterSeq }) => {
      const { events } = unwrap(runEventsAfter(deps, runId, afterSeq, EVENTS_LIMIT + 1));
      const { items, ...rest } = page(
        events.slice(0, EVENTS_LIMIT),
        (e: RunEvent) => show(e, SOURCES.runEvent(runId, e.seq), ROW_ROOM),
        (e) => ({ afterSeq: e.seq }),
        events.length > EVENTS_LIMIT,
      );
      return { events: items, ...rest };
    },
  }),
  defineTool({
    name: "cancel_run",
    description: "Cancel an unfinished run. A run on a runner ends once the runner confirms.",
    destructive: true,
    webMethods: ["cancelRun"],
    assistant: "confirm",
    args: z.object({ runId: RunId }),
    summary: ({ deps }, { runId }) => {
      const run = shownRun(deps, runId);
      if (isTerminal(run.status)) throw new UserToolError("Run already finished");
      return [`Cancel ${runTarget(run)}, which is ${run.status}`];
    },
    // Not the status, which changes by itself: the user agreed to end this attempt, not one a retry starts later.
    basis: ({ deps }, { runId }) => attemptStart(deps.db, runId),
    run: ({ deps }, { runId }) => {
      unwrap(cancelRun(deps, runId));
      return { ok: true };
    },
  }),
  defineTool({
    name: "retry_run",
    description:
      "Run a failed or cancelled run again under the same id, from fromStepId on. Outputs of the repeated steps are lost, and from the first step on the run may replace the branch it pushed. The run keeps its definition and inputs.",
    destructive: true,
    webMethods: ["retryRun"],
    assistant: "confirm",
    args: RetryBody.extend({ runId: RunId }),
    summary: ({ deps }, { runId, fromStepId }) => {
      const run = shownRun(deps, runId);
      unwrap(checkRetry(deps, runId, fromStepId));
      return [
        `Retry ${runTarget(run)}, which is ${run.status}, from ${fromStepId === undefined ? "its first unfinished step" : `step ${plain(fromStepId)}`}`,
        ...pullRequestLines(run),
        // Approvals are not stored, so whether it had one is unknown.
        ...(run.trust === "untrusted" && run.startedAt === null
          ? ["It never started, so it may never have been approved. The retry starts it without asking for an approval."]
          : []),
        "Outputs of the repeated steps are lost.",
        // Where the default starts is decided when the retry runs.
        ...(fromStepId === undefined ? ["If that is the first step, the run may replace the branch it pushed."] : []),
        ...(fromStepId === run.definition.steps[0]!.id ? ["The run may replace the branch it pushed."] : []),
      ];
    },
    // A later attempt may have finished steps this retry would throw away.
    basis: ({ deps }, { runId }) => attemptStart(deps.db, runId),
    run: ({ deps }, { runId, fromStepId }) => {
      unwrap(retryRun(deps, runId, fromStepId));
      return { ok: true };
    },
  }),
  defineTool({
    name: "approve_run",
    description: "Let a run that waits for approval (status awaiting_approval, such as one for a pull request from a fork) start.",
    webMethods: ["approveRun"],
    assistant: "confirm",
    args: z.object({ runId: RunId }),
    summary: ({ deps }, { runId }) => {
      const run = shownRun(deps, runId);
      if (run.status !== "awaiting_approval") throw new UserToolError(`Run is ${run.status}, not awaiting approval`);
      return [`Approve ${runTarget(run)}, so that it starts`, ...pullRequestLines(run)];
    },
    run: ({ deps, user }, { runId }) => {
      unwrap(approveRun(deps, runId, user?.login ?? "local user"));
      return { ok: true };
    },
  }),
  defineTool({
    name: "set_run_models",
    description:
      "Replace all models of a run, unless it succeeded: roles left out lose their model. A live run switches at once, a queued one starts with them, a failed or cancelled one uses them on retry.",
    webMethods: ["setRunModels"],
    complete: ["model", "smolModel", "modelRoles"],
    assistant: "auto",
    args: HarnessModels.extend({ runId: RunId }),
    run: async ({ deps }, { runId, ...models }) => runSummary(unwrap(await setRunModels(deps, runId, models)).run),
  }),
  defineTool({
    name: "respond_permission",
    description: "Answer an open permission request of a run (openRequests.permissions of get_run).",
    webMethods: ["respondPermission"],
    assistant: "confirm",
    args: PermissionBody.extend({ runId: RunId, requestId: RequestId }),
    summary: ({ deps }, { runId, requestId, optionId }) => {
      const run = shownRun(deps, runId);
      const request = openRequest(deps, runId, "acp.permission_request", requestId);
      if (!request) throw new UserToolError("The run has no such open permission request");
      const option = request.payload.options.find((o) => o.optionId === optionId);
      if (optionId !== null && !option) throw new UserToolError(`optionId: must be one of ${request.payload.options.map((o) => o.optionId).join(", ")}`);
      return answerCard(run, request.payload, [
        `Answer a permission request of ${runTarget(run)}`,
        ...describe(request.payload.toolCall, "requested"),
        `Answer: ${option ? `${OPTION_KINDS.get(option.kind) ?? `kind ${plainValue(option.kind)}`}, by the option ${target(option.name, option.optionId)}` : "reject"}`,
      ]);
    },
    basis: ({ deps }, { runId, requestId }) => openRequest(deps, runId, "acp.permission_request", requestId),
    run: ({ deps }, { runId, requestId, optionId }) => {
      unwrap(respondPermission(deps, runId, requestId, optionId));
      return answered;
    },
  }),
  defineTool({
    name: "respond_elicitation",
    description: "Answer an open elicitation of a run, a form the agent asks to be filled in (openRequests.elicitations of get_run).",
    webMethods: ["respondElicitation"],
    assistant: "confirm",
    args: ElicitationBody.extend({ runId: RunId, requestId: RequestId }),
    summary: ({ deps }, { runId, requestId, action, content }) => {
      const run = shownRun(deps, runId);
      const request = openRequest(deps, runId, "acp.elicitation_request", requestId);
      if (!request) throw new UserToolError("The run has no such open elicitation");
      return answerCard(run, request.payload, [
        `Answer a form of ${runTarget(run)}`,
        `Form: ${plainValue(request.payload.message)}`,
        ...describe(request.payload.requestedSchema, "fields"),
        `Answer: ${action}`,
        ...(content === undefined ? [] : describe(content, "answer")),
      ]);
    },
    basis: ({ deps }, { runId, requestId }) => openRequest(deps, runId, "acp.elicitation_request", requestId),
    run: ({ deps }, { runId, requestId, action, content }) => {
      unwrap(respondElicitation(deps, runId, requestId, action, content));
      return answered;
    },
  }),
  defineTool({
    name: "respond_intervention",
    description:
      "Answer an open intervention of a run (openRequests.interventions of get_run). Steps that follow a continue may push over a branch; cancel ends the run.",
    destructive: true,
    webMethods: ["respondIntervention"],
    assistant: "confirm",
    args: z
      .object({
        runId: RunId,
        requestId: RequestId,
        stepId: InterventionAnswer.shape.stepId.describe("stepId of the request"),
        action: InterventionAnswer.shape.action.describe(
          "message: chat with a session, then the request is asked again; continue: go on with the flow; repeat: run the loop body again, only when the request has repeat; cancel: cancel the run",
        ),
        session: InterventionAnswer.shape.session.describe("message: id of one of the request's sessions"),
        text: InterventionAnswer.shape.text.describe("message: what to tell the session"),
        choice: InterventionAnswer.shape.choice.describe("continue, when the request has choices: the id of one"),
      })
      .refine(interventionMessageValid, INTERVENTION_MESSAGE_ISSUE),
    summary: ({ deps }, { runId, requestId, stepId, action, session, text, choice }) => {
      const run = shownRun(deps, runId);
      const request = openRequest(deps, runId, "intervention.request", requestId);
      if (!request) throw new UserToolError("The run has no such open intervention");
      // The runner goes by the requestId alone, so the card must name the step that request belongs to.
      if (request.stepId !== stepId) throw new UserToolError(`stepId: this request belongs to step "${request.stepId ?? ""}"`);
      const invalid = interventionAnswerError(run.definition, { stepId, action, session, text, choice });
      if (invalid !== null) throw new UserToolError(invalid);
      const { message, choices, sessions, session: preselected, error, repeat } = request.payload;
      if (action === "repeat" && !repeat) throw new UserToolError("action: this request does not offer repeat");
      if (session !== undefined && !sessions.some((s) => s.id === session)) {
        throw new UserToolError(`session: must be one of ${sessions.map((s) => s.id).join(", ") || "none, as the request has no sessions"}`);
      }
      // Like the runner: without a session in the answer, the preselected one counts. A cancel uses none.
      const used = action === "cancel" ? undefined : sessions.find((s) => s.id === (session ?? preselected));
      // A gate's output is the result of the session; a loop has an output of its own.
      const passesOn = action === "continue" && run.definition.steps.some((s) => s.id === stepId && s.kind === "intervention");
      const label = choices?.find((c) => c.id === choice)?.label;
      return answerCard(run, { message, choices, error, repeat, used }, [
        `Answer the intervention of step ${plain(stepId)} of ${runTarget(run)}`,
        `Question: ${message === "" ? "(none)" : plainValue(message)}`,
        ...(error === undefined ? [] : [`Error of the last answer: ${plainValue(error)}`]),
        `Answer: ${action}${choice === undefined ? "" : `, choice ${target(label ?? "", choice)}`}`,
        ...(action === "cancel" ? ["This cancels the whole run, not only the question."] : []),
        ...(text === undefined ? [] : [`Text: ${plainValue(text)}`]),
        ...(used
          ? [
              `Session: ${target(used.label, used.id)}${session === undefined ? ", preselected" : ""}`,
              `Latest result of the session${passesOn ? ", which becomes the result of the step" : ""}: ${plainValue(used.output)}`,
            ]
          : passesOn
            ? ["No session is selected, so the result of the step is empty."]
            : []),
        ...(repeat
          ? [
              `${action === "repeat" ? "This runs" : "A repeat, which the request offers too, would run"} the loop again from step ${plain(repeat.toStepId)}, as iteration ${repeat.iteration} of ${repeat.maxIterations}.`,
            ]
          : []),
      ]);
    },
    basis: ({ deps }, { runId, requestId }) => openRequest(deps, runId, "intervention.request", requestId),
    run: ({ deps }, { runId, requestId, ...answer }) => {
      unwrap(respondIntervention(deps, runId, requestId, answer));
      return answered;
    },
  }),
  defineTool({
    name: "set_run_handler",
    description: "Take over the interventions and permission requests of a task's run (user), or hand them back to the task's manager (manager).",
    webMethods: ["setRunHandler"],
    assistant: "auto",
    args: z.object({
      runId: RunId,
      handler: SetRunHandlerBody.shape.handler.describe("Who answers the run's interventions and permission requests from now on"),
    }),
    run: ({ deps }, { runId, handler }) => runSummary(unwrap(setRunHandler(deps, runId, handler)).run),
  }),
];
