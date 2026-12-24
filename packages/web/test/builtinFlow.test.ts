import { describe, expect, test } from "bun:test";
import { type BuiltinFlowDefinition, type BuiltinFlowRow, FlowDefinition, type FlowRow, type Step } from "@orch/protocol";
import { builtinKindLabel, type Detail, fieldsSetBy, flowSections, inputSummary, stepDetails } from "../src/builtinFlow";

const definition = FlowDefinition.parse({
  name: "F",
  workspace: { kind: "github_repo", repo: "acme/app" },
  harness: { id: "omp", model: "m" },
  bindings: { "harness.model": "model", "harness.modelRoles.slow": "model" },
  inputs: [
    { key: "task", label: "Task", type: "text" },
    { key: "model", label: "Model", type: "model", required: false },
    { key: "rounds", label: "Rounds", type: "number", default: 5, required: false },
    { key: "mode", label: "Mode", type: "select", options: [{ value: "a" }, { value: "b" }], required: false },
  ],
  steps: [
    { id: "check", name: "Plan?", kind: "condition", ref: "inputs.mode", op: "equals", value: "a", thenEnd: "gate" },
    { id: "plan", name: "Plan", kind: "prompt", prompt: "Plan {{inputs.task}}", timeoutSec: 0 },
    { id: "gate", name: "Approve", kind: "intervention", message: "OK?" },
    {
      id: "work",
      name: "Work",
      kind: "prompt",
      prompt: "Line one\n\nLine two",
      timeoutSec: 5400,
      structured: { fields: [{ name: "done", description: "true when finished" }] },
    },
    {
      id: "again",
      name: "Again",
      kind: "loop",
      to: "work",
      maxIterations: 5,
      stop: { when: "value", ref: "work.structured.done", is: "truthy" },
      onExhausted: "fail",
      bindings: { maxIterations: "rounds" },
    },
    { id: "pr", name: "PR", kind: "github_pr", titleFrom: "work.structured.done", bodyFrom: "work" },
  ],
});

const at = (id: string) => stepDetails(definition, definition.steps.findIndex((s) => s.id === id));
const detail = (id: string, label: string): Detail | undefined => at(id).find((d) => d.label === label);

describe("flowSections", () => {
  const stored = (id: string, origin: FlowRow["origin"]): FlowRow => ({ id, name: id, version: 1, definition, createdAt: 1, updatedAt: 1, origin, taskId: null });
  const builtin = (id: string): BuiltinFlowRow => {
    const { workspace: _w, harness: _h, trigger: _t, ...rest } = definition;
    const shown: BuiltinFlowDefinition = { ...rest, workspaceAccess: "rw" };
    return { id, name: id, version: 1, origin: "builtin", description: "d", definition: shown };
  };
  const flows = [stored("mine", "user"), stored("made", "manager"), builtin("builtin:x")];
  const ids = (filter: Parameters<typeof flowSections>[1], list = flows) => {
    const s = flowSections(list, filter);
    return [s.stored?.map((f) => f.id) ?? null, s.builtin.map((f) => f.id)];
  };

  test("built-in flows are a section of their own in every view but the manager's", () => {
    expect(ids("user")).toEqual([["mine"], ["builtin:x"]]);
    expect(ids("all")).toEqual([["mine", "made"], ["builtin:x"]]);
    expect(ids("manager")).toEqual([["made"], []]);
    expect(ids("builtin")).toEqual([null, ["builtin:x"]]);
  });

  test("without own flows the default view has an empty stored section, which guides to the first flow", () => {
    expect(ids("user", flows.slice(1))).toEqual([[], ["builtin:x"]]);
  });
});

describe("stepDetails", () => {
  test("shows prompts whole, submitted fields, session and timeout", () => {
    expect(at("work")).toEqual([
      { label: "Prompt", block: "Line one\n\nLine two" },
      { label: "Submitted fields", items: [{ name: "done", description: "true when finished" }] },
      { label: "Agent session", text: "uses the run's shared session" },
      { label: "Timeout", text: "90 min" },
    ]);
    expect(detail("plan", "Timeout")).toMatchObject({ text: "none" });
    expect(detail("gate", "Timeout")).toMatchObject({ text: "none, waits until answered" });
  });

  test("names the steps of a condition's branches, with and without an else block", () => {
    expect(at("check")).toEqual([
      { label: "Condition", text: 'if inputs.mode equals "a"' },
      { label: "Then", text: "Plan → Approve" },
      { label: "Else", text: "skips Plan → Approve" },
    ]);
    const steps = definition.steps.map((s): Step => (s.kind === "condition" ? { ...s, elseEnd: "work" } : s));
    expect(stepDetails({ steps }, 0).at(-1)).toEqual({ label: "Else", text: "Work" });
  });

  test("explains a loop: body, limit with its input, stop value and exhaustion", () => {
    expect(at("again")).toEqual([
      { label: "Repeat from", text: "Work (work)" },
      { label: "Max iterations", text: "5", note: "The input rounds replaces this value unless it is empty." },
      { label: "Stop", text: "as soon as done of Work (work) is truthy" },
      { label: "When the max iterations are reached", text: "the run fails" },
    ]);
  });

  test("a pull request step names no host as the real one", () => {
    expect(builtinKindLabel("github_pr")).toBe("Pull request");
    expect(builtinKindLabel("prompt")).toBe("Prompt");
    expect(detail("pr", "Opened on")).toEqual({ label: "Opened on", text: "GitHub or Gitea, wherever the task's repository is" });
    expect(detail("pr", "Body")).toMatchObject({ text: "Work (work)" });
  });
});

test("inputs show type, default, options and the flow and step fields they set", () => {
  expect(definition.inputs.map(inputSummary)).toEqual([
    "text · required",
    "model · optional",
    "number · optional · default 5",
    "select · optional · one of a, b",
  ]);
  expect(fieldsSetBy(definition, "model")).toEqual(["harness.model", "harness.modelRoles.slow"]);
  expect(fieldsSetBy(definition, "rounds")).toEqual(["steps.again.maxIterations"]);
  expect(fieldsSetBy(definition, "task")).toEqual([]);
});
