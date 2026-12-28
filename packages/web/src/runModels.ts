// Which model a run uses for what, from its harness settings. The models are per run, not per step, and can be
// switched while it runs, so nothing here says what a particular step did use.
import { type FlowDefinition, flowBindings, type HarnessModels, MODEL_ROLE_BINDING_PREFIX, MODEL_ROLE_LABELS, type Step } from "@orch/protocol";

export interface RunModel {
  /** Harness role name (`default`, `smol`, `slow`, …). */
  role: string;
  label: string;
  /** Lower-case name for compact lines. */
  short: string;
  model: string;
  /** The role is unset, so it uses the main model. */
  sameAsMain: boolean;
}

/**
 * The main agent, review and light subtasks (always all three), then every further configured role. Fallbacks as the
 * runner applies them (`harnessRoleModels` in `runner/src/harness/omp.ts`): `smolModel`, else `modelRoles.smol`, else
 * `model`; `default` is always `model`. An unset `slow` is not written to the harness config and falls back to `model`.
 */
export function runModels({ model, smolModel, modelRoles = {} }: HarnessModels): RunModel[] {
  const entry = (role: string, label: string, short: string, own: string | undefined): RunModel => ({
    role,
    label,
    short,
    model: own ?? model,
    sameAsMain: own === undefined,
  });
  return [
    { role: "default", label: "Main agent", short: "main", model, sameAsMain: false },
    entry("slow", "Review", "review", modelRoles.slow),
    entry("smol", "Light subtasks", "light", smolModel ?? modelRoles.smol),
    ...Object.entries(modelRoles)
      .filter(([role]) => !["default", "slow", "smol"].includes(role))
      .map(([role, own]) => {
        const label = Object.hasOwn(MODEL_ROLE_LABELS, role) ? MODEL_ROLE_LABELS[role]! : role;
        return entry(role, label, label.split(" · ")[0]!.toLowerCase(), own);
      }),
  ];
}

/** Model id without its provider prefix. */
export function shortModel(id: string): string {
  return id.slice(id.indexOf("/") + 1);
}

/**
 * One line for narrow places: the main model, then each other model once with the roles using it, e.g.
 * `opus · review, plan: gpt`. Roles on the main model are not repeated.
 */
export function modelsSummary(models: RunModel[]): string {
  const main = models[0]!.model;
  const others = new Map<string, string[]>();
  for (const m of models) {
    if (m.model === main) continue;
    others.set(m.model, [...(others.get(m.model) ?? []), m.short]);
  }
  return [shortModel(main), ...[...others].map(([model, roles]) => `${roles.join(", ")}: ${shortModel(model)}`)].join(" · ");
}

/** The full list, one role per line, for tooltips. */
export function modelsTitle(models: RunModel[]): string {
  return models.map((m) => `${m.label}: ${m.sameAsMain ? "same as main" : m.model}`).join("\n");
}

/**
 * The models shown on a step: the main one for agent and slash steps, plus the review one for `/review`, which runs its
 * reviewers on the `slow` role. Other step kinds show none.
 */
export function stepModels(step: Step, harness: HarnessModels): RunModel[] {
  if (step.kind !== "prompt" && step.kind !== "skill" && step.kind !== "command" && step.kind !== "slash") return [];
  const [main, review] = runModels(harness);
  return step.kind === "slash" && step.command === "review" ? [main!, review!] : [main!];
}

/**
 * The harness a run started with these input texts gets: bound model fields take the input's value, else its default;
 * an input empty in both keeps the field's own value (as `parseInputValue` and `materializeFlow` do on the server).
 */
export function harnessForInputs(def: FlowDefinition, values: Record<string, string>): HarnessModels {
  const harness: HarnessModels = { ...def.harness, modelRoles: { ...def.harness.modelRoles } };
  for (const { key, path } of flowBindings(def)) {
    if (!path.startsWith("harness.")) continue;
    const input = def.inputs.find((i) => i.key === key);
    const value = values[key]?.trim() || String((input && "default" in input ? input.default : undefined) ?? "");
    if (value === "") continue;
    if (path === "harness.model") harness.model = value;
    else if (path === "harness.smolModel") harness.smolModel = value;
    else if (path.startsWith(MODEL_ROLE_BINDING_PREFIX)) harness.modelRoles![path.slice(MODEL_ROLE_BINDING_PREFIX.length)] = value;
  }
  return harness;
}
