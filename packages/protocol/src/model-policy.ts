// Model profiles: which models a task's manager and its runs use (issue #146). A task stores a snapshot of the profile
// (`ModelPolicy`), so later changes of the profile never reach it; the server enforces the snapshot on every run the
// manager starts (`server/src/model-policy.ts`).
import { z } from "zod";
import type { HarnessModels } from "./flow";

export const MODEL_PROFILE_NAME_MAX = 100;
/** Longest model id. */
export const MODEL_ID_MAX = 200;
/** Most models a pool may list. */
export const MODEL_POOL_MAX = 200;
/** Most model guidance entries a user may write; migration may temporarily preserve more from legacy profiles. */
export const MODEL_GUIDANCE_MAX = 50;
/** Longest speed, capability or best-use note of one guidance entry. */
export const MODEL_GUIDANCE_TEXT_MAX = 120;

// Control characters and Unicode line/paragraph separators would break manager text rendered one line per value.
const NOT_SINGLE_LINE = /[\p{Cc}\u2028\u2029]/u;

/** Whether `text` has no control character or Unicode line/paragraph separator. */
export function isSingleLineModelText(text: string): boolean {
  return !NOT_SINGLE_LINE.test(text);
}

const ModelId = z
  .string()
  .trim()
  .min(1)
  .max(MODEL_ID_MAX)
  .refine(isSingleLineModelText, "model id must be a single line");

/** What a run uses models for: the harness field each purpose sets, its pool field, and its name for people. */
export const MODEL_PURPOSES = [
  { key: "implementation", label: "Implementation", path: "harness.model", poolKey: "implementationPool" },
  { key: "review", label: "Review", path: "harness.modelRoles.slow", poolKey: "reviewPool" },
  { key: "light", label: "Light subtasks", path: "harness.smolModel", poolKey: "lightPool" },
] as const;
export type ModelPurpose = (typeof MODEL_PURPOSES)[number]["key"];
export type ModelPoolKey = (typeof MODEL_PURPOSES)[number]["poolKey"];

const PurposeModel = ModelId.nullable().describe("Model of this purpose; null: the manager picks");
const Pool = z
  .array(ModelId)
  .max(MODEL_POOL_MAX)
  .nullable()
  .describe("Models the manager may pick for this purpose; null: any model; unset: inherit the shared pool");

/** One user-supplied observation note of a model; never live benchmark data. Blank notes are omitted. */
const GuidanceLine = z
  .string()
  .trim()
  .max(MODEL_GUIDANCE_TEXT_MAX)
  .refine(isSingleLineModelText, "must be a single line");

export const ModelGuidanceEntry = z
  .object({
    model: ModelId,
    speed: GuidanceLine.optional().describe("Observed speed or latency, in the user's own words"),
    capability: GuidanceLine.optional().describe("Observed capability or quality, in the user's own words"),
    bestUse: GuidanceLine.optional().describe("Best use or trade-off, in the user's own words"),
  })
  .superRefine((entry, ctx) => {
    if (![entry.speed, entry.capability, entry.bestUse].some((v) => v !== undefined && v !== "")) {
      ctx.addIssue({ code: "custom", message: "give at least one of speed, capability or bestUse" });
    }
  })
  .transform((entry): { model: string; speed?: string; capability?: string; bestUse?: string } => {
    const out: { model: string; speed?: string; capability?: string; bestUse?: string } = { model: entry.model };
    if (entry.speed) out.speed = entry.speed;
    if (entry.capability) out.capability = entry.capability;
    if (entry.bestUse) out.bestUse = entry.bestUse;
    return out;
  });
export type ModelGuidanceEntry = z.infer<typeof ModelGuidanceEntry>;

function rejectDuplicateGuidance(entries: readonly ModelGuidanceEntry[], ctx: z.RefinementCtx): void {
  const seen = new Set<string>();
  entries.forEach((entry, i) => {
    if (seen.has(entry.model)) {
      ctx.addIssue({ code: "custom", path: [i, "model"], message: `duplicate guidance for model "${entry.model}"` });
    }
    seen.add(entry.model);
  });
}

/** Global model guidance written and replaced by one user; bounded because it is the write path. */
export const ModelGuidance = z.array(ModelGuidanceEntry).max(MODEL_GUIDANCE_MAX).superRefine(rejectDuplicateGuidance);
export type ModelGuidance = z.infer<typeof ModelGuidance>;

/**
 * A validated guidance list with no schema-level count bound: stored/read global guidance (migration may consolidate
 * more than `MODEL_GUIDANCE_MAX` distinct models from older profiles) and task policy snapshots. Server request
 * boundaries enforce `MODEL_GUIDANCE_MAX` for arbitrary writes while allowing the owner's current global guidance and
 * an existing task snapshot.
 */
export const ModelGuidanceList = z.array(ModelGuidanceEntry).superRefine(rejectDuplicateGuidance);
export type ModelGuidanceList = z.infer<typeof ModelGuidanceList>;

const POOL_RULES = {
  implementation: PurposeModel.describe("Model of the main agent of every run; null: the manager picks"),
  review: PurposeModel.describe("Model that reviews; null: the manager picks"),
  light: PurposeModel.describe("Model for light subtasks; null: the manager picks"),
  pool: z
    .array(ModelId)
    .max(MODEL_POOL_MAX)
    .nullable()
    .describe("Shared pool models the manager may pick from for purposes that inherit it, besides the fixed ones; null: any. Without effect when no open purpose inherits it"),
  implementationPool: Pool.optional().describe("Candidate models for the implementation purpose; null: any; unset: inherit the shared pool"),
  reviewPool: Pool.optional().describe("Candidate models for the review purpose; null: any; unset: inherit the shared pool"),
  lightPool: Pool.optional().describe("Candidate models for the light subtasks purpose; null: any; unset: inherit the shared pool"),
};
const Rules = z.object({
  ...POOL_RULES,
  modelGuidance: ModelGuidanceList.optional().describe(
    "User observations of model speed, capability and best use (not live benchmark data), shown to the manager when it picks models",
  ),
});
/** The three purposes (null: the manager picks), their candidate groups, the shared pool and (on snapshots) user guidance. */
export type ModelRules = z.infer<typeof Rules>;

const POOL_ISSUE = "list at least one model the manager may pick, or null for any model";

/** Whether `rules` is an open purpose that inherits the shared pool (its own group is omitted). */
export function inheritsSharedPool(rules: ModelRules, purpose: ModelPurpose): boolean {
  const def = MODEL_PURPOSES.find((p) => p.key === purpose)!;
  return rules[purpose] === null && rules[def.poolKey] === undefined;
}

/** What the shared pool allows: null for any model, else the shared pool followed by the fixed models. */
export function sharedPoolModels(rules: ModelRules): string[] | null {
  if (rules.pool === null) return null;
  return [...new Set([...(rules.pool ?? []), ...MODEL_PURPOSES.flatMap(({ key }) => rules[key] ?? [])])];
}

/** The shared pool's effective candidates when an open purpose inherits it; undefined when none does. */
export function sharedPoolChoices(rules: ModelRules): string[] | null | undefined {
  return MODEL_PURPOSES.some(({ key }) => inheritsSharedPool(rules, key)) ? sharedPoolModels(rules) : undefined;
}

/**
 * Effective candidates of one purpose: its fixed model (which wins and ignores its group), else its own group
 * (null: any model), else the shared pool including the fixed models. Null: any model.
 */
export function allowedModelsForPurpose(rules: ModelRules, purpose: ModelPurpose): string[] | null {
  const fixed = rules[purpose];
  if (fixed !== null) return [fixed];
  const def = MODEL_PURPOSES.find((p) => p.key === purpose)!;
  const own = rules[def.poolKey];
  return own !== undefined ? own : sharedPoolModels(rules);
}

/** The manager's effective choice for one purpose, for agents and display: fixed, or its candidates and inheritance. */
export type PurposeChoices = { fixed: string } | { choices: string[] | null; inherited: boolean };

export function purposeChoices(rules: ModelRules, purpose: ModelPurpose): PurposeChoices {
  const fixed = rules[purpose];
  if (fixed !== null) return { fixed };
  return { choices: allowedModelsForPurpose(rules, purpose), inherited: inheritsSharedPool(rules, purpose) };
}

/** Report every invalid open-purpose pool: explicit empty groups on their role field, an inherited empty shared pool on `pool`. */
function validatePools(rules: ModelRules, ctx: z.RefinementCtx): void {
  let sharedEmpty = false;
  for (const p of MODEL_PURPOSES) {
    if (rules[p.key] !== null) continue;
    const own = rules[p.poolKey];
    if (own !== undefined) {
      if (own !== null && own.length === 0) {
        ctx.addIssue({ code: "custom", path: [p.poolKey], message: `list at least one model for ${p.label.toLowerCase()}, or null for any model` });
      }
    } else if (rules.pool !== undefined && rules.pool !== null && rules.pool.length === 0) {
      sharedEmpty = true;
    }
  }
  if (sharedEmpty) ctx.addIssue({ code: "custom", path: ["pool"], message: POOL_ISSUE });
}

/** The rules of a task: a snapshot of the profile it was created with, or last switched to. */
export const ModelPolicy = z
  .object({
    profile: z
      .object({ id: z.string().min(1), name: z.string().min(1).max(MODEL_PROFILE_NAME_MAX) })
      .optional()
      .describe("The profile these rules are a copy of, for display only; leave it out for rules of your own"),
    ...POOL_RULES,
    modelGuidance: ModelGuidanceList.optional().describe(
      "User observations of model speed, capability and best use (not live benchmark data), shown to the manager when it picks models",
    ),
  })
  .superRefine(validatePools);
export type ModelPolicy = z.infer<typeof ModelPolicy>;

/**
 * `POST /api/model-profiles` and `PUT /api/model-profiles/:id` (which replaces the whole profile). Model guidance is
 * global per user (`ModelGuidanceList`) and not accepted on a profile.
 */
export const ModelProfileBody = z
  .object({
    name: z.string().trim().min(1).max(MODEL_PROFILE_NAME_MAX).describe("Name shown when a task is created"),
    managerModel: ModelId.describe("Model of the manager agent itself; its runs may only use it when the other fields allow it"),
    ...POOL_RULES,
  })
  .strict()
  .superRefine(validatePools);
export type ModelProfileBody = z.infer<typeof ModelProfileBody>;

/** `GET /api/model-profiles`: the caller's profiles, oldest first. Exactly one is the default while there are any. */
export type ModelProfileRow = ModelProfileBody & { id: string; isDefault: boolean; createdAt: number; updatedAt: number };

/** Whether the manager picks the model of at least one purpose; only then pools matter. */
export function managerPicks(rules: ModelRules): boolean {
  return MODEL_PURPOSES.some(({ key }) => rules[key] === null);
}

/**
 * Every model runs may use for additional harness roles: the effective open groups in purpose order, then the fixed
 * models; null: any model. Groups of fixed purposes are ignored. For legacy profiles that equals the shared pool
 * followed by the fixed models.
 */
export function allowedModels(rules: ModelRules): string[] | null {
  const open = MODEL_PURPOSES.filter(({ key }) => rules[key] === null);
  if (open.length === 0) return [...new Set(MODEL_PURPOSES.flatMap(({ key }) => rules[key] ?? []))];
  const pools = open.map(({ key }) => allowedModelsForPurpose(rules, key));
  if (pools.some((pool) => pool === null)) return null;
  const fixed = MODEL_PURPOSES.flatMap(({ key }) => rules[key] ?? []);
  return [...new Set([...(pools as string[][]).flat(), ...fixed])];
}

/**
 * The task settings a profile stands for. `guidance` is the user's global model guidance, copied into the task's
 * policy snapshot (omitted when empty). The manager agent does its own light work on the fixed light model; its
 * `managerModels` are also the defaults of the built-in flows, which the policy checks like any other choice. New
 * fields are copied only when present, so legacy snapshots keep their shape.
 */
export function taskModelsOf(
  profile: ModelProfileBody & { id: string },
  guidance: ModelGuidanceList = [],
): { managerModels: HarnessModels; modelPolicy: ModelPolicy } {
  const { id, name, managerModel, implementation, review, light, pool, implementationPool, reviewPool, lightPool } = profile;
  return {
    managerModels: { model: managerModel, ...(light === null ? {} : { smolModel: light }) },
    modelPolicy: {
      profile: { id, name },
      implementation,
      review,
      light,
      pool: pool === null ? null : [...pool],
      ...(implementationPool !== undefined ? { implementationPool: implementationPool === null ? null : [...implementationPool] } : {}),
      ...(reviewPool !== undefined ? { reviewPool: reviewPool === null ? null : [...reviewPool] } : {}),
      ...(lightPool !== undefined ? { lightPool: lightPool === null ? null : [...lightPool] } : {}),
      ...(guidance.length > 0 ? { modelGuidance: guidance.map((g) => ({ ...g })) } : {}),
    },
  };
}
