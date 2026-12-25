import { FlowDefinition, type FlowListItem, validateFlow } from "@orch/protocol";
import { z } from "zod";
import { createFlow, deleteFlow, getFlow, listFlows, promoteFlow, storedFlow, updateFlow } from "../flow-ops";
import { startUserRun, CreateRunBody } from "../run-ops";
import { RESULT_MAX } from "./bounded";
import { show, SOURCES } from "./documents";
import { runSummary } from "./run-tools";
import { AFTER_TEXT, defineTool, page, ROW_ROOM, rowsAfter, unwrap, UserToolError } from "./tool";
import { unknownFields } from "./unknown-fields";

const FlowId = z.string().min(1).describe("Flow id");
/** Only `create_flow` spells the schema out: three copies would dominate the tool list. */
const DefinitionReference = z
  .record(z.string(), z.unknown())
  .describe("Complete flow definition; its schema is that of the argument definition of create_flow");

function flowSummary(flow: FlowListItem) {
  const { definition: _, ...row } = flow;
  return show(row, SOURCES.flow(flow.id), ROW_ROOM);
}

/** Everything wrong with a definition: fields saving would silently drop, else what `validateFlow` finds. */
function definitionErrors(definition: Record<string, unknown>): string[] {
  const v = validateFlow(definition);
  return v.ok ? unknownFields(definition, v.flow) : v.errors;
}

export const FLOW_TOOLS = [
  defineTool({
    name: "list_flows",
    description:
      "List the flows: stored ones, last updated first, then the built-in ones (origin builtin), which only tasks run. Definitions are left out: get_flow has them. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["listFlows"],
    args: z.object({ after: z.string().optional().describe(AFTER_TEXT) }),
    run: ({ deps }, { after }) => {
      const { items, ...rest } = page(rowsAfter(listFlows(deps), after), flowSummary, (f) => ({ after: f.id }));
      return { flows: items, ...rest };
    },
  }),
  defineTool({
    name: "get_flow",
    description: "Get one flow, stored or built-in (builtin:…), with its definition: inputs, workspace, models and steps.",
    readOnly: true,
    webMethods: ["getFlow", "getBuiltinFlow"],
    args: z.object({ flowId: FlowId }),
    run: ({ deps }, { flowId }) => show(unwrap(getFlow(deps, flowId)).flow, SOURCES.flow(flowId), RESULT_MAX),
  }),
  defineTool({
    name: "validate_flow",
    description: "Check a flow definition without saving it. Returns valid, and the errors when it is not.",
    readOnly: true,
    complete: ["definition"],
    args: z.object({ definition: DefinitionReference }),
    run: (_ctx, { definition }) => {
      const errors = definitionErrors(definition);
      const { items, more } = page(errors, (e) => (e.length > ROW_ROOM ? `${e.slice(0, ROW_ROOM)}…` : e), () => ({}));
      return errors.length === 0
        ? { valid: true }
        : { valid: false, errors: items, ...(more ? { note: `${errors.length - items.length} more errors; fix these first` } : {}) };
    },
  }),
  defineTool({
    name: "create_flow",
    description: "Save a new flow. Returns the flow without its definition.",
    webMethods: ["createFlow"],
    complete: ["definition"],
    args: z.object({ definition: FlowDefinition.describe("Complete flow definition") }),
    run: ({ deps }, { definition }) => flowSummary(unwrap(createFlow(deps, definition)).flow),
  }),
  defineTool({
    name: "update_flow",
    description:
      "Replace the whole definition of a stored flow; the old one is lost and the version goes up. Runs already started keep their own copy. Start from the definition get_flow returns, with every cut text read in full.",
    destructive: true,
    webMethods: ["updateFlow"],
    complete: ["definition"],
    args: z.object({ flowId: FlowId, definition: DefinitionReference }),
    run: ({ deps }, { flowId, definition }) => {
      unwrap(storedFlow(deps, flowId, "changed"));
      const errors = definitionErrors(definition);
      if (errors.length > 0) throw new UserToolError(errors.join("; "));
      return flowSummary(unwrap(updateFlow(deps, flowId, definition)).flow);
    },
  }),
  defineTool({
    name: "delete_flow",
    description: "Delete a stored flow for good. Its runs stay.",
    destructive: true,
    webMethods: ["deleteFlow"],
    args: z.object({ flowId: FlowId }),
    run: ({ deps }, { flowId }) => {
      unwrap(deleteFlow(deps, flowId));
      return { ok: true };
    },
  }),
  defineTool({
    name: "promote_flow",
    description: "Turn a flow a task's manager created (origin manager) into a normal user flow, independent of the task.",
    webMethods: ["promoteFlow"],
    args: z.object({ flowId: FlowId }),
    run: ({ deps }, { flowId }) => flowSummary(unwrap(promoteFlow(deps, flowId)).flow),
  }),
  defineTool({
    name: "start_run",
    description:
      "Start a run of a stored flow; get_flow shows the inputs it takes. Built-in flows cannot be started: create a task instead. Returns the run, which goes on in the background: follow it with get_run.",
    webMethods: ["startRun"],
    complete: ["inputs"],
    args: CreateRunBody.safeExtend({ flowId: FlowId }),
    run: async ({ deps, user }, { flowId, ...body }) => {
      const { flow } = unwrap(storedFlow(deps, flowId, "started"));
      return runSummary(unwrap(await startUserRun(deps, flow, body, user)).run);
    },
  }),
];
