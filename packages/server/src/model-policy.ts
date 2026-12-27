// The model policy of a task (`TaskSettings.modelPolicy`) applied to the runs its manager starts. Pure: `manager-tools.ts`
// decides when it applies and turns violations into tool errors, `tasks.ts` puts `modelPolicyBrief` into the brief.
import {
  allowedModels,
  flowBindings,
  type HarnessModels,
  managerPicks,
  MODEL_PURPOSES,
  MODEL_ROLE_BINDING_PREFIX,
  type ModelPolicy,
  type ModelPurpose,
  type TaskSettings,
} from "@orch/protocol";
import { STARTABLE_BUILTIN_FLOWS } from "./builtin-flows";

const [IMPLEMENTATION, REVIEW, LIGHT] = MODEL_PURPOSES;

/** `models` with the policy's fixed models written over them; the others stay as they are. */
export function fixModels<M extends HarnessModels>(policy: ModelPolicy, models: M): M {
  return {
    ...models,
    ...(policy.implementation === null ? {} : { model: policy.implementation }),
    ...(policy.light === null ? {} : { smolModel: policy.light }),
    ...(policy.review === null ? {} : { modelRoles: { ...models.modelRoles, slow: policy.review } }),
  };
}

/**
 * `models` with an unset review or light model set to what it falls back to, the main model. Only these two: with
 * `slow` unset, omp runs its `advisor` role on a catalog model of its own choice, while every other unset role follows
 * the main, `slow` or `smol` model (checked with omp 19.8.14).
 */
export function pinModels<M extends HarnessModels>(models: M): M {
  return { ...models, smolModel: models.smolModel ?? models.model, modelRoles: { ...models.modelRoles, slow: models.modelRoles?.slow ?? models.model } };
}

/** One model of a run the policy does not allow. */
export interface ModelViolation {
  /** Flow field that holds it. */
  path: string;
  /** Names the role and the model, and says what is allowed. */
  message: string;
}

/**
 * What `policy` does not allow in `models`. An unset review or light model counts as the main model it falls back to
 * where the policy fixes it, and is not reported twice where it does not. For a retried run without `slow` that holds
 * because its runner fills it in (`AssignedRun.strictModels`).
 */
export function modelViolations(policy: ModelPolicy, models: HarnessModels): ModelViolation[] {
  const allowed = allowedModels(policy);
  const violations: ModelViolation[] = [];
  const check = (path: string, role: string, purpose: ModelPurpose | null, model: string | undefined) => {
    const fixed = purpose === null ? null : policy[purpose];
    const effective = model ?? models.model;
    if (fixed !== null) {
      if (effective !== fixed) violations.push({ path, message: `${role} (${path}) uses model "${effective}", but the task fixes it to "${fixed}"` });
    } else if (model !== undefined && allowed !== null && !allowed.includes(model)) {
      violations.push({ path, message: `${role} (${path}) uses model "${model}", which is not allowed for this task (allowed: ${allowed.join(", ")})` });
    }
  };
  check(IMPLEMENTATION.path, "implementation", "implementation", models.model);
  check(LIGHT.path, "light subtasks", "light", models.smolModel);
  check(REVIEW.path, "review", "review", models.modelRoles?.slow);
  for (const [role, model] of Object.entries(models.modelRoles ?? {})) {
    if (role !== "slow") check(`${MODEL_ROLE_BINDING_PREFIX}${role}`, `role ${role}`, null, model);
  }
  return violations;
}

/** The model `policy` fixes the flow field `path` to, if any. */
export function fixedModel(policy: ModelPolicy | undefined, path: string): string | null {
  const purpose = MODEL_PURPOSES.find((p) => p.path === path);
  return policy && purpose ? policy[purpose.key] : null;
}

/**
 * Models of a resolve-conflicts run, which has no model inputs. Under a policy always allowed ones: the fixed
 * implementation model, else the manager's if runs may use it, else the first allowed one.
 */
export function conflictModels({ managerModels, modelPolicy }: Pick<TaskSettings, "managerModels" | "modelPolicy">): HarnessModels {
  if (!modelPolicy) return managerModels;
  const allowed = allowedModels(modelPolicy);
  const model = allowed === null || allowed.includes(managerModels.model) ? managerModels.model : allowed[0]!;
  return pinModels(fixModels(modelPolicy, { model }));
}

/** For each built-in flow the manager may start: flow field → input that sets it. The same for every repository and model. */
const BUILTIN_INPUTS = STARTABLE_BUILTIN_FLOWS.map(({ id, definition }) => ({
  id,
  inputs: new Map(flowBindings(definition({ host: "github", github: "task/repository" }, { model: "task-model" })).map((b) => [b.path, b.key])),
}));

/** The input of the built-in flows that sets `path`, and which of them have it. */
function builtinInput(path: string): string {
  const having = BUILTIN_INPUTS.filter(({ inputs }) => inputs.has(path));
  const keys = new Set(having.map(({ inputs }) => `\`${inputs.get(path)}\``));
  const flows = having.length === BUILTIN_INPUTS.length ? "the built-in flows" : having.map(({ id }) => `\`${id}\``).join(", ");
  return `input ${[...keys].join(" or ")} of ${flows}`;
}

/**
 * The policy as the manager reads it, in its brief and in the note about a change; empty without one. It leaves the
 * profile's name out, so that a new name alone is no change (`TaskService.update`).
 */
export function modelPolicyBrief({ managerModels, modelPolicy }: Pick<TaskSettings, "managerModels" | "modelPolicy">): string {
  if (!modelPolicy) return "";
  const allowed = allowedModels(modelPolicy);
  const name = (p: (typeof MODEL_PURPOSES)[number]) => `${p.label.toLowerCase()} (\`${p.path}\`, ${builtinInput(p.path)})`;
  const fixed = MODEL_PURPOSES.filter((p) => modelPolicy[p.key] !== null).map((p) => `${name(p)}: ${modelPolicy[p.key]}`);
  const open = MODEL_PURPOSES.filter((p) => modelPolicy[p.key] === null).map(name);
  const refused = modelViolations(modelPolicy, fixModels(modelPolicy, managerModels));
  // A built-in flow starts from the task's own models: a refused one needs an input of that flow, else the user.
  const builtins = refused.length === 0 ? [] : BUILTIN_INPUTS.map(({ id, inputs }) => {
    const code = (texts: string[]) => texts.map((t) => `\`${t}\``).join(", ");
    const stuck = refused.map((v) => v.path).filter((path) => !inputs.has(path));
    return stuck.length > 0
      ? `- \`${id}\` cannot start: the task's models set ${code(stuck)} to a model that is not allowed, and no input of this flow changes that. Ask the user to change the task's models.`
      : `- The defaults of \`${id}\` are not allowed for ${code(refused.map((v) => inputs.get(v.path)!))}: always pass allowed models there.`;
  });
  return [
    "Model policy, set by the user for every run you start or retry. It wins over general advice about models and over earlier notes:",
    ...(fixed.length > 0 ? [`- Fixed, whatever a flow or an input says: ${fixed.join("; ")}.`] : []),
    ...(open.length > 0 ? [`- You pick: ${open.join("; ")}.`] : []),
    allowed === null
      ? "- You may pick any model `list_flows` returns."
      : `- Allowed models${managerPicks(modelPolicy) ? "" : ", also for any other model role a flow sets"}: ${allowed.join(", ")}. A run with any other model is refused.`,
    ...builtins,
    "- `resolve_conflicts` picks its models by these rules itself.",
    "- Never work around the policy, for example with other flows, or steps that call other models. If it keeps you from doing the work well, ask the user.",
  ].join("\n");
}
