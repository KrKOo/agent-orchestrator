// Model profiles: which models a task's manager and its runs use (issue #146). A task stores a snapshot of the profile
// (`ModelPolicy`), so later changes of the profile never reach it; the server enforces the snapshot on every run the
// manager starts (`server/src/model-policy.ts`).
import { z } from "zod";
import type { HarnessModels } from "./flow";

export const MODEL_PROFILE_NAME_MAX = 100;
/** Most models a pool may list. */
export const MODEL_POOL_MAX = 200;

const ModelId = z.string().trim().min(1).max(200);

/** What a run uses models for: the harness field each purpose sets, and its name for people. */
export const MODEL_PURPOSES = [
  { key: "implementation", label: "Implementation", path: "harness.model" },
  { key: "review", label: "Review", path: "harness.modelRoles.slow" },
  { key: "light", label: "Light subtasks", path: "harness.smolModel" },
] as const;
export type ModelPurpose = (typeof MODEL_PURPOSES)[number]["key"];

const RULES = {
  implementation: ModelId.nullable().describe("Model of the main agent of every run; null: the manager picks"),
  review: ModelId.nullable().describe("Model that reviews; null: the manager picks"),
  light: ModelId.nullable().describe("Model for light subtasks; null: the manager picks"),
  pool: z
    .array(ModelId)
    .max(MODEL_POOL_MAX)
    .nullable()
    .describe("Models the manager may pick from, besides the fixed ones; null: any. Without effect when all three purposes are fixed"),
};
const Rules = z.object(RULES);
/** The three purposes (null: the manager picks) and the pool it picks from (null: any model). */
export type ModelRules = z.infer<typeof Rules>;

const POOL_ISSUE = { path: ["pool"], message: "list at least one model the manager may pick, or null for any model" };
const poolUsable = (rules: ModelRules): boolean => rules.pool?.length !== 0 || !managerPicks(rules);

/** The rules of a task: a snapshot of the profile it was created with, or last switched to. */
export const ModelPolicy = z
  .object({
    profile: z
      .object({ id: z.string().min(1), name: z.string().min(1).max(MODEL_PROFILE_NAME_MAX) })
      .optional()
      .describe("The profile these rules are a copy of, for display only; leave it out for rules of your own"),
    ...RULES,
  })
  .refine(poolUsable, POOL_ISSUE);
export type ModelPolicy = z.infer<typeof ModelPolicy>;

/** `POST /api/model-profiles` and `PUT /api/model-profiles/:id` (which replaces the whole profile). */
export const ModelProfileBody = z
  .object({
    name: z.string().trim().min(1).max(MODEL_PROFILE_NAME_MAX).describe("Name shown when a task is created"),
    managerModel: ModelId.describe("Model of the manager agent itself; its runs may only use it when the other fields allow it"),
    ...RULES,
  })
  .refine(poolUsable, POOL_ISSUE);
export type ModelProfileBody = z.infer<typeof ModelProfileBody>;

/** `GET /api/model-profiles`: the caller's profiles, oldest first. Exactly one is the default while there are any. */
export type ModelProfileRow = ModelProfileBody & { id: string; isDefault: boolean; createdAt: number; updatedAt: number };

/** Whether the manager picks the model of at least one purpose; only then the pool matters. */
export function managerPicks(rules: ModelRules): boolean {
  return MODEL_PURPOSES.some(({ key }) => rules[key] === null);
}

/** Every model runs may use, the pool in its order first, then the fixed models; null: any model. */
export function allowedModels(rules: ModelRules): string[] | null {
  const pool = managerPicks(rules) ? rules.pool : [];
  if (pool === null) return null;
  return [...new Set([...pool, ...MODEL_PURPOSES.flatMap(({ key }) => rules[key] ?? [])])];
}

/**
 * The task settings a profile stands for. The manager agent does its own light work on the fixed light model; its
 * `managerModels` are also the defaults of the built-in flows, which the policy checks like any other choice.
 */
export function taskModelsOf(profile: ModelProfileBody & { id: string }): { managerModels: HarnessModels; modelPolicy: ModelPolicy } {
  const { id, name, managerModel, implementation, review, light, pool } = profile;
  return {
    managerModels: { model: managerModel, ...(light === null ? {} : { smolModel: light }) },
    modelPolicy: { profile: { id, name }, implementation, review, light, pool },
  };
}
