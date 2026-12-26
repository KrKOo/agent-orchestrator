import { describe, expect, test } from "bun:test";
import { FlowDefinition, materializeFlow, parseInputValue, type ValueInputDef } from "@orch/protocol";
import { harnessForInputs, modelsSummary, modelsTitle, runModels, stepModels } from "../src/runModels";

const rows = (harness: Parameters<typeof runModels>[0]) => runModels(harness).map((m) => [m.label, m.model, m.sameAsMain]);

describe("runModels", () => {
  test("unset review and light roles use the main model and say so", () => {
    expect(rows({ model: "a/main" })).toEqual([
      ["Main agent", "a/main", false],
      ["Review", "a/main", true],
      ["Light subtasks", "a/main", true],
    ]);
  });

  test("explicit roles are choices, even when equal to main; smolModel wins over modelRoles.smol", () => {
    expect(rows({ model: "a/main", smolModel: "a/small", modelRoles: { slow: "a/main", smol: "a/other" } })).toEqual([
      ["Main agent", "a/main", false],
      ["Review", "a/main", false],
      ["Light subtasks", "a/small", false],
    ]);
    expect(rows({ model: "a/main", modelRoles: { smol: "a/other" } })[2]).toEqual(["Light subtasks", "a/other", false]);
  });

  test("further roles get readable names; unknown ones keep theirs", () => {
    const models = runModels({ model: "a/main", modelRoles: { plan: "a/p", constructor: "a/c" } });
    expect(models.slice(3).map((m) => [m.label, m.short])).toEqual([
      ["Plan · architect/plan mode", "plan"],
      ["constructor", "constructor"],
    ]);
  });
});

describe("modelsSummary", () => {
  test("collapses equal models and drops the provider prefix", () => {
    expect(modelsSummary(runModels({ model: "a/opus", modelRoles: { slow: "a/opus" } }))).toBe("opus");
    expect(modelsSummary(runModels({ model: "litellm/x/opus", smolModel: "b/haiku", modelRoles: { slow: "b/gpt", plan: "b/gpt" } }))).toBe(
      "x/opus · review, plan: gpt · light: haiku",
    );
  });

  test("the tooltip lists every role in full", () => {
    expect(modelsTitle(runModels({ model: "a/opus", smolModel: "a/haiku" }))).toBe(
      "Main agent: a/opus\nReview: same as main\nLight subtasks: a/haiku",
    );
  });
});

test("stepModels: review model only for /review, none for steps without an agent", () => {
  const harness = { model: "a/main", modelRoles: { slow: "a/slow" } };
  const step = (s: object) => stepModels({ id: "s", name: "S", ...s } as never, harness).map((m) => m.model);
  expect(step({ kind: "prompt" })).toEqual(["a/main"]);
  expect(step({ kind: "skill" })).toEqual(["a/main"]);
  expect(step({ kind: "command" })).toEqual(["a/main"]);
  expect(step({ kind: "slash", command: "review" })).toEqual(["a/main", "a/slow"]);
  expect(step({ kind: "slash", command: "compact" })).toEqual(["a/main"]);
  expect(step({ kind: "shell" })).toEqual([]);
});

describe("harnessForInputs", () => {
  const def = FlowDefinition.parse({
    name: "f",
    inputs: [
      { key: "main", label: "main", type: "model", required: false },
      { key: "review", label: "review", type: "model", required: false },
      { key: "small", label: "small", type: "model", required: false, default: "a/small-default" },
      { key: "plan", label: "plan", type: "model", required: false },
    ],
    workspace: { kind: "github_repo", repo: "o/r" },
    harness: { id: "omp", model: "a/main", smolModel: "a/small" },
    bindings: {
      "harness.model": "main",
      "harness.modelRoles.slow": "review",
      "harness.smolModel": "small",
      "harness.modelRoles.plan": "plan",
    },
    steps: [{ id: "s", name: "S", kind: "prompt", prompt: "p" }],
  });

  /** The harness of the run the server would create from these input texts. */
  function materialized(values: Record<string, string>) {
    const inputs = Object.fromEntries(
      def.inputs.map((d) => {
        const parsed = parseInputValue(d as ValueInputDef, values[d.key] ?? "");
        if (!parsed.ok) throw new Error(parsed.error);
        return [d.key, parsed.value];
      }),
    );
    const result = materializeFlow(def, inputs);
    if (!result.ok) throw new Error(result.errors.join("; "));
    return result.flow.harness;
  }

  test.each<[string, Record<string, string>]>([
    ["empty", {}],
    ["blank", { main: "  ", review: " ", small: " ", plan: "" }],
    ["filled", { main: "b/m", review: " b/r ", small: "b/s", plan: "b/p" }],
  ])("matches the server's run for %s inputs", (_, values) => {
    expect(runModels(harnessForInputs(def, values))).toEqual(runModels(materialized(values)));
  });

  test("empty inputs keep the field's value or take the input's default; unset roles stay same as main", () => {
    expect(runModels(harnessForInputs(def, {})).map((m) => [m.role, m.model, m.sameAsMain])).toEqual([
      ["default", "a/main", false],
      ["slow", "a/main", true],
      ["smol", "a/small-default", false],
    ]);
  });

  test("filled inputs set their fields without touching the flow", () => {
    expect(harnessForInputs(def, { main: "b/m", review: "b/r", small: "b/s" })).toMatchObject({
      model: "b/m",
      smolModel: "b/s",
      modelRoles: { slow: "b/r" },
    });
    expect(def.harness).toEqual({ id: "omp", model: "a/main", smolModel: "a/small" });
  });
});
