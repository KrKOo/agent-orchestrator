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
} from "@orch/protocol";
import { z } from "zod";
import {
  approveRun,
  cancelRun,
  ElicitationBody,
  PermissionBody,
  respondElicitation,
  respondIntervention,
  respondPermission,
  RetryBody,
  retryRun,
  setRunHandler,
  setRunModels,
} from "../run-ops";
import { listRuns, runEventsAfter } from "../run-queries";
import { type Json, RESULT_MAX } from "./bounded";
import { runDocument, show, SOURCES } from "./documents";
import { defineTool, page, ROW_ROOM, unwrap } from "./tool";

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

const answered = { ok: true, note: "Sent to the run; get_run shows the outcome." };

export const RUN_TOOLS = [
  defineTool({
    name: "list_runs",
    description:
      "List runs, newest first, without their definitions and inputs. Filters combine. When more is true, repeat the call with the same filters and the fields of next.",
    readOnly: true,
    webMethods: ["listRuns"],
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
    args: z.object({ runId: RunId }),
    run: (ctx, { runId }) => show(runDocument(ctx, runId), SOURCES.run(runId), RESULT_MAX),
  }),
  defineTool({
    name: "list_run_events",
    description:
      "Read a run's event log in order: agent messages and tool calls, step inputs, shell output, status changes. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["getRunEvents"],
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
    args: z.object({ runId: RunId }),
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
    args: RetryBody.extend({ runId: RunId }),
    run: ({ deps }, { runId, fromStepId }) => {
      unwrap(retryRun(deps, runId, fromStepId));
      return { ok: true };
    },
  }),
  defineTool({
    name: "approve_run",
    description: "Let a run that waits for approval (status awaiting_approval, such as one for a pull request from a fork) start.",
    webMethods: ["approveRun"],
    args: z.object({ runId: RunId }),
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
    args: HarnessModels.extend({ runId: RunId }),
    run: async ({ deps }, { runId, ...models }) => runSummary(unwrap(await setRunModels(deps, runId, models)).run),
  }),
  defineTool({
    name: "respond_permission",
    description: "Answer an open permission request of a run (openRequests.permissions of get_run).",
    webMethods: ["respondPermission"],
    args: PermissionBody.extend({ runId: RunId, requestId: RequestId }),
    run: ({ deps }, { runId, requestId, optionId }) => {
      unwrap(respondPermission(deps, runId, requestId, optionId));
      return answered;
    },
  }),
  defineTool({
    name: "respond_elicitation",
    description: "Answer an open elicitation of a run, a form the agent asks to be filled in (openRequests.elicitations of get_run).",
    webMethods: ["respondElicitation"],
    args: ElicitationBody.extend({ runId: RunId, requestId: RequestId }),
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
    run: ({ deps }, { runId, requestId, ...answer }) => {
      unwrap(respondIntervention(deps, runId, requestId, answer));
      return answered;
    },
  }),
  defineTool({
    name: "set_run_handler",
    description: "Take over the interventions and permission requests of a task's run (user), or hand them back to the task's manager (manager).",
    webMethods: ["setRunHandler"],
    args: z.object({
      runId: RunId,
      handler: SetRunHandlerBody.shape.handler.describe("Who answers the run's interventions and permission requests from now on"),
    }),
    run: ({ deps }, { runId, handler }) => runSummary(unwrap(setRunHandler(deps, runId, handler)).run),
  }),
];
