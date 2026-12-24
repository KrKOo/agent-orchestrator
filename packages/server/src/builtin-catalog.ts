// Built-in flows as the web UI shows them (`GET /api/flows`): the definitions runs really use, minus what a task sets.
import { type BuiltinFlowRow, type FlowDefinition, type HarnessModels, isBuiltinFlowId, type TaskRepo } from "@orch/protocol";
import {
  BUILTIN_FLOW_VERSION,
  IMPLEMENT_FLOW_ID,
  INVESTIGATE_FLOW_ID,
  RESOLVE_CONFLICTS_FLOW_ID,
  resolveConflictsDefinition,
  STARTABLE_BUILTIN_FLOWS,
} from "./builtin-flows";
import { MANAGER_FLOW_ID, MANAGER_FLOW_VERSION, managerFlow } from "./tasks";

/** The builders need a repository and models; `builtinRow` drops every field these land in. */
const ANY_REPO: TaskRepo = { host: "github", github: "task/repository" };
const ANY_MODELS: HarnessModels = { model: "task-model" };

function builtinRow(id: string, version: number, description: string, flow: FlowDefinition): BuiltinFlowRow {
  const { workspace, harness: _harness, trigger: _trigger, ...definition } = flow;
  if (workspace.kind === "github_checkout") throw new Error(`${id} does not work on a task repository`);
  return { id, name: flow.name, version, origin: "builtin", description, definition: { ...definition, workspaceAccess: workspace.access } };
}

/** Users read these texts; the `description` of a startable flow is written for the manager agent. */
const STARTABLE_DESCRIPTIONS: Record<string, string> = {
  [IMPLEMENT_FLOW_ID]:
    "Implements a change, reviews it and fixes the findings until the review approves, then commits, pushes and opens a pull request. If the review rounds run out first, the run fails and opens no pull request. A task's manager starts it for code changes.",
  [INVESTIGATE_FLOW_ID]:
    "Answers a question about the repository or analyses it, and submits a report. It changes nothing. A task's manager starts it.",
};

/** Every built-in flow, in the order the UI lists them. Never stored in `flows`. */
export const BUILTIN_FLOW_ROWS: readonly BuiltinFlowRow[] = [
  ...STARTABLE_BUILTIN_FLOWS.map((b) => {
    const description = STARTABLE_DESCRIPTIONS[b.id];
    if (description === undefined) throw new Error(`${b.id} has no user-facing description`);
    return builtinRow(b.id, BUILTIN_FLOW_VERSION, description, b.definition(ANY_REPO, ANY_MODELS));
  }),
  builtinRow(
    RESOLVE_CONFLICTS_FLOW_ID,
    BUILTIN_FLOW_VERSION,
    "Rebases the branch of a task's pull request onto its base branch, resolves the conflicts, runs the checks and force-pushes the branch. The server starts it and fills its inputs when the task's manager asks for conflicts to be resolved.",
    resolveConflictsDefinition(ANY_REPO, ANY_MODELS),
  ),
  builtinRow(
    MANAGER_FLOW_ID,
    MANAGER_FLOW_VERSION,
    "The manager agent behind a task's chat: it plans the work and starts and follows the task's other runs, but changes no code itself. It works on the task's first repository. The server starts it when the task has new messages or events; it receives these, and a summary of the task's current state, in addition to the prompt shown here.",
    managerFlow("Task manager", ANY_REPO, ANY_MODELS),
  ),
];

/** Why the REST API refuses to change `id`, or to do `action` with it; null for the ids of stored flows. */
export function builtinRefusal(id: string, action: "changed" | "deleted" | "promoted" | "started"): string | null {
  if (!isBuiltinFlowId(id)) return null;
  return action === "started"
    ? "Built-in flows cannot be started directly: a task's manager or the server starts them"
    : `Built-in flows cannot be ${action}`;
}
