import { FlowDefinition, type FlowListItem, isGitHubInput, materializeFlow, validateFlow } from "@orch/protocol";
import { z } from "zod";
import { createFlow, deleteFlow, getFlow, listFlows, promoteFlow, storedFlow, updateFlow } from "../flow-ops";
import type { AppDeps } from "../deps";
import { checkRawInputs, materializeRun, startUserRun, CreateRunBody } from "../run-ops";
import { RESULT_MAX } from "./bounded";
import { show, SOURCES } from "./documents";
import { runSummary } from "./run-tools";
import { changes, describe, plain, plainValue, target } from "./summary";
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

/**
 * Whether a run of the flow with these inputs would have open network access: on the materialized definition, as an input
 * can set the mode. A call that cannot start a run has none; it fails on its own.
 */
function openNetwork(deps: Pick<AppDeps, "db">, flowId: string, inputs: Record<string, string> | undefined): boolean {
  const found = storedFlow(deps, flowId, "started");
  if (!found.ok) return false;
  const { definition } = found.flow;
  const checked = checkRawInputs(definition.inputs, inputs ?? {});
  if (!checked.ok) return false;
  const run = materializeFlow(definition, checked.inputs);
  return run.ok && run.flow.sandbox.network.mode === "open";
}

/** What a card about replacing, deleting or starting the flow is based on. */
function flowBasis(deps: Pick<AppDeps, "db">, flowId: string): unknown {
  const found = storedFlow(deps, flowId, "changed");
  return found.ok ? [found.flow.version, found.flow.definition] : null;
}

export const FLOW_TOOLS = [
  defineTool({
    name: "list_flows",
    description:
      "List the flows: stored ones, last updated first, then the built-in ones (origin builtin), which only tasks run. Definitions are left out: get_flow has them. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["listFlows"],
    assistant: "auto",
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
    assistant: "auto",
    args: z.object({ flowId: FlowId }),
    run: ({ deps }, { flowId }) => show(unwrap(getFlow(deps, flowId)).flow, SOURCES.flow(flowId), RESULT_MAX),
  }),
  defineTool({
    name: "validate_flow",
    description: "Check a flow definition without saving it. Returns valid, and the errors when it is not.",
    readOnly: true,
    complete: ["definition"],
    assistant: "auto",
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
    assistant: "confirm",
    args: z.object({ definition: FlowDefinition.describe("Complete flow definition") }),
    summary: (_ctx, { definition }) => {
      const v = validateFlow(definition);
      if (!v.ok) throw new UserToolError(v.errors.join("; "));
      const { name, sandbox, approval, trigger, steps, ...rest } = v.flow;
      const { network, ...box } = sandbox;
      // What decides how much the flow may do comes first.
      return [`Create flow ${plainValue(name)}`, ...describe({ sandbox: { network }, approval, trigger, steps, ...rest }), ...describe(box, "sandbox")];
    },
    run: ({ deps }, { definition }) => flowSummary(unwrap(createFlow(deps, definition)).flow),
  }),
  defineTool({
    name: "update_flow",
    description:
      "Replace the whole definition of a stored flow; the old one is lost and the version goes up. Runs already started keep their own copy. Start from the definition get_flow returns, with every cut text read in full.",
    destructive: true,
    webMethods: ["updateFlow"],
    complete: ["definition"],
    assistant: "confirm",
    args: z.object({ flowId: FlowId, definition: DefinitionReference }),
    summary: ({ deps }, { flowId, definition }) => {
      const { flow } = unwrap(storedFlow(deps, flowId, "changed"));
      const errors = definitionErrors(definition);
      const v = validateFlow(definition);
      if (errors.length > 0 || !v.ok) throw new UserToolError(errors.join("; "));
      return [`Replace the definition of flow ${target(flow.name, flow.id)}, version ${flow.version}`, ...changes(flow.definition, v.flow)];
    },
    basis: ({ deps }, { flowId }) => flowBasis(deps, flowId),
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
    assistant: "confirm",
    args: z.object({ flowId: FlowId }),
    summary: ({ deps }, { flowId }) => {
      const { flow } = unwrap(storedFlow(deps, flowId, "deleted"));
      return [`Delete flow ${target(flow.name, flow.id)} for good. Its runs stay.`];
    },
    basis: ({ deps }, { flowId }) => flowBasis(deps, flowId),
    run: ({ deps }, { flowId }) => {
      unwrap(deleteFlow(deps, flowId));
      return { ok: true };
    },
  }),
  defineTool({
    name: "promote_flow",
    description: "Turn a flow a task's manager created (origin manager) into a normal user flow, independent of the task.",
    webMethods: ["promoteFlow"],
    assistant: "auto",
    args: z.object({ flowId: FlowId }),
    run: ({ deps }, { flowId }) => flowSummary(unwrap(promoteFlow(deps, flowId)).flow),
  }),
  defineTool({
    name: "start_run",
    description:
      "Start a run of a stored flow; get_flow shows the inputs it takes. Built-in flows cannot be started: create a task instead. Returns the run, which goes on in the background: follow it with get_run.",
    webMethods: ["startRun"],
    complete: ["inputs"],
    assistant: "auto",
    args: CreateRunBody.safeExtend({ flowId: FlowId }),
    confirmWhen: ({ deps }, { flowId, inputs }) =>
      openNetwork(deps, flowId, inputs) ? "the run's sandbox has open network access" : null,
    summary: ({ deps }, { flowId, inputs, name, autoName }) => {
      const { flow } = unwrap(storedFlow(deps, flowId, "started"));
      const checked = checkRawInputs(flow.definition.inputs, inputs ?? {});
      if (!checked.ok) throw new UserToolError(checked.errors.join("; "));
      unwrap(materializeRun(deps, flow.definition, checked.inputs));
      return [
        `Start a run of flow ${target(flow.name, flow.id)}`,
        ...(name === undefined ? [] : [`name: ${plainValue(name)}`]),
        ...(autoName ? ["A model names the run from its inputs (autoName)."] : []),
        // What the run gets, not what the call says: an input left out or blank takes its default.
        ...flow.definition.inputs.map((input) => {
          const given = inputs?.[input.key] ?? "";
          // Its URL is resolved only when the run starts.
          if (isGitHubInput(input)) return `input ${plain(input.key)}: ${plainValue(given)}`;
          const byDefault = given.trim() === "" && input.default !== undefined;
          return `input ${plain(input.key)}: ${plainValue(checked.inputs[input.key])}${byDefault ? " (the flow's default)" : ""}`;
        }),
      ];
    },
    basis: ({ deps }, { flowId }) => flowBasis(deps, flowId),
    run: async ({ deps, user }, { flowId, ...body }) => {
      const { flow } = unwrap(storedFlow(deps, flowId, "started"));
      return runSummary(unwrap(await startUserRun(deps, flow, body, user)).run);
    },
  }),
];
