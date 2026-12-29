// Request-boundary handling of task-policy guidance snapshots. A profile-shaped policy takes the owner's current
// global model guidance; arbitrary snapshots keep the normal `MODEL_GUIDANCE_MAX` write bound, while an exact match
// with the owner's current global guidance or the task's existing snapshot may exceed it (migration can consolidate
// more than `MODEL_GUIDANCE_MAX` models from legacy profiles).
import { MODEL_GUIDANCE_MAX, type ModelGuidanceEntry, type TaskSettings } from "@orch/protocol";
import type { AppDeps } from "./deps";
import { getModelGuidance } from "./model-guidance-ops";
import { sameHarnessModels } from "./tasks";

type Policy = NonNullable<TaskSettings["modelPolicy"]>;
type SnapshotBody = {
  settings?: { managerModels: TaskSettings["managerModels"]; modelPolicy?: Policy };
  models?: { modelPolicy?: Policy };
};

function sameGuidance(a: readonly ModelGuidanceEntry[], b: readonly ModelGuidanceEntry[]): boolean {
  return (
    a.length === b.length &&
    a.every((entry, i) => {
      const other = b[i]!;
      return (
        entry.model === other.model &&
        entry.speed === other.speed &&
        entry.capability === other.capability &&
        entry.bestUse === other.bestUse
      );
    })
  );
}

function sameList(a: readonly string[] | null | undefined, b: readonly string[] | null | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((value, i) => value === b[i]);
}

/** Whether two policies name the same profile and model rules, ignoring display name and guidance. */
function sameModelRules(a: Policy, b: Policy): boolean {
  return (
    a.profile?.id === b.profile?.id &&
    a.implementation === b.implementation &&
    a.review === b.review &&
    a.light === b.light &&
    sameList(a.pool, b.pool) &&
    sameList(a.implementationPool, b.implementationPool) &&
    sameList(a.reviewPool, b.reviewPool) &&
    sameList(a.lightPool, b.lightPool)
  );
}

/** `policy` with its guidance replaced by `guidance` (omitted when empty, as `taskModelsOf` does). */
function withGuidance(policy: Policy, guidance: readonly ModelGuidanceEntry[]): Policy {
  const { modelGuidance: _old, ...rest } = policy;
  return guidance.length > 0 ? { ...rest, modelGuidance: guidance.map((entry) => ({ ...entry })) } : rest;
}

function snapshotBoundError(path: string): string {
  return `${path}: at most ${MODEL_GUIDANCE_MAX} entries unless they match your current global model guidance or this task's current policy`;
}

function snapshotError(
  path: string,
  guidance: readonly ModelGuidanceEntry[] | undefined,
  allowed: readonly (readonly ModelGuidanceEntry[])[],
): string | null {
  if (guidance === undefined || guidance.length <= MODEL_GUIDANCE_MAX) return null;
  if (allowed.some((list) => sameGuidance(list, guidance))) return null;
  return snapshotBoundError(path);
}

/** Raw `modelGuidance` arrays in a task create/update body, before schema validation walks their entries. */
function rawGuidanceArrays(body: unknown): [path: string, value: unknown][] {
  if (body === null || typeof body !== "object") return [];
  const out: [path: string, value: unknown][] = [];
  for (const field of ["settings", "models"] as const) {
    const section = field === "settings" ? ("settings" in body ? body.settings : undefined) : "models" in body ? body.models : undefined;
    if (section === null || typeof section !== "object" || !("modelPolicy" in section)) continue;
    const policy = section.modelPolicy;
    if (policy === null || typeof policy !== "object") continue;
    out.push([`${field}.modelPolicy.modelGuidance`, "modelGuidance" in policy ? policy.modelGuidance : undefined]);
  }
  return out;
}

/**
 * Rejects an unrelated oversized `modelGuidance` array before `CreateTaskBody`/`UpdateTaskBody` validates every entry
 * of it. Arrays above `MODEL_GUIDANCE_MAX` are only allowed to reach schema validation at a length matching the owner's
 * current global guidance or the task's existing snapshot (their contents are compared after parsing).
 */
export function precheckTaskGuidance(
  deps: Pick<AppDeps, "db">,
  owner: string | null,
  raw: unknown,
  existing?: Pick<TaskSettings, "modelPolicy">,
): string | null {
  const arrays = rawGuidanceArrays(raw);
  if (arrays.length === 0) return null;
  const guidance = getModelGuidance(deps, owner);
  const existingGuidance = existing?.modelPolicy?.modelGuidance;
  const allowedLengths = new Set([guidance.length, ...(existingGuidance ? [existingGuidance.length] : [])]);
  for (const [path, list] of arrays) {
    if (!Array.isArray(list) || list.length <= MODEL_GUIDANCE_MAX) continue;
    if (!allowedLengths.has(list.length)) return snapshotBoundError(path);
  }
  return null;
}

/**
 * Attaches the owner's current global guidance to a profile-shaped task policy (create, model switch, or a settings
 * change that alters the profile, manager models or rules) and validates snapshot guidance bounds. A settings
 * replacement that keeps the task's profile, manager models and rules unchanged keeps the existing snapshot guidance,
 * so existing tasks keep their policy until their models change. `attachProfileGuidance: false` only validates the
 * bounds and keeps the body as sent (a Matrix config policy that names no actual profile). Returns the body to pass
 * to `TaskService.create`/`updateTask` and any validation error.
 */
export function prepareTaskGuidance<T extends SnapshotBody>(
  deps: Pick<AppDeps, "db">,
  owner: string | null,
  body: T,
  existing?: Pick<TaskSettings, "managerModels" | "modelPolicy">,
  { attachProfileGuidance = true }: { attachProfileGuidance?: boolean } = {},
): { body: T; error: string | null } {
  const guidance = getModelGuidance(deps, owner);
  const existingGuidance = existing?.modelPolicy?.modelGuidance;
  const allowed: readonly (readonly ModelGuidanceEntry[])[] = existingGuidance ? [guidance, existingGuidance] : [guidance];
  // Validate what the caller sent before replacing profile-shaped guidance with the current global list, so an
  // arbitrary oversized snapshot is refused even when a profile is named.
  for (const [path, list] of [
    ["settings.modelPolicy.modelGuidance", body.settings?.modelPolicy?.modelGuidance],
    ["models.modelPolicy.modelGuidance", body.models?.modelPolicy?.modelGuidance],
  ] as const) {
    const error = snapshotError(path, list, allowed);
    if (error) return { body, error };
  }
  if (!attachProfileGuidance) return { body, error: null };
  let next: SnapshotBody = body;
  const newPolicy = body.settings?.modelPolicy;
  if (newPolicy?.profile !== undefined) {
    const current = existing?.modelPolicy;
    const keepExisting =
      current?.profile !== undefined &&
      sameModelRules(newPolicy, current) &&
      existing !== undefined &&
      sameHarnessModels(body.settings!.managerModels, existing.managerModels);
    next = {
      ...next,
      settings: {
        ...body.settings!,
        modelPolicy: withGuidance(newPolicy, keepExisting ? (current?.modelGuidance ?? []) : guidance),
      },
    };
  }
  const modelPolicy = body.models?.modelPolicy;
  if (modelPolicy?.profile !== undefined) {
    next = { ...next, models: { ...body.models!, modelPolicy: withGuidance(modelPolicy, guidance) } };
  }
  return { body: next as T, error: null };
}
