// Model profiles as the UI shows and edits them. Purposes go by their plain names, never by harness roles.
import {
  allowedModelsForPurpose,
  type HarnessModels,
  isSingleLineModelText,
  managerPicks,
  MODEL_GUIDANCE_MAX,
  MODEL_GUIDANCE_TEXT_MAX,
  MODEL_ID_MAX,
  MODEL_PURPOSES,
  type ModelGuidance,
  type ModelGuidanceEntry,
  type ModelPoolKey,
  type ModelProfileBody,
  type ModelProfileRow,
  type ModelPurpose,
  type ModelRules,
  sharedPoolChoices,
} from "@orch/protocol";

export const MANAGER_PICKS = "Manager picks";

/** A profile's pool field: `undefined` (inherit), `null` (any model) or an explicit list. */
export type PoolFieldKey = "pool" | ModelPoolKey;
export type TypedPools = Partial<Record<PoolFieldKey, string>>;

/** The profile a new task starts with: `id` while it exists, else the default one. */
export function selectedProfile(profiles: readonly ModelProfileRow[], id: string | null): ModelProfileRow | undefined {
  return profiles.find((p) => p.id === id) ?? profiles.find((p) => p.isDefault);
}

/** The shared pool's effective candidates, or null when none of the open purposes inherits it. */
export function sharedPoolText(rules: ModelRules): string | null {
  const shared = sharedPoolChoices(rules);
  if (shared === undefined) return null;
  return shared === null ? "any model" : shared.join(", ");
}

/** A profile in one line. */
export function profileSummary(profile: ModelProfileBody): string {
  const purposeText = (key: ModelPurpose, poolKey: ModelPoolKey): string => {
    const fixed = profile[key];
    if (fixed !== null) return fixed;
    const own = profile[poolKey];
    if (own === undefined) return MANAGER_PICKS.toLowerCase();
    return own === null ? `${MANAGER_PICKS.toLowerCase()} (any model)` : `${MANAGER_PICKS.toLowerCase()} from ${own.join(", ")}`;
  };
  const shared = sharedPoolChoices(profile);
  const sharedLine =
    shared === undefined
      ? []
      : [shared === null ? "picks from any model" : `picks from ${shared.length === 1 ? "1 model" : `${shared.length} models`}`];
  return [
    `Manager: ${profile.managerModel}`,
    ...MODEL_PURPOSES.map((p) => `${p.label}: ${purposeText(p.key, p.poolKey)}`),
    ...sharedLine,
  ].join(" · ");
}

/** Every model a profile or a task's policy names, each once: fixed models, effective open groups and guidance models. */
export function namedModels(manager: HarnessModels, rules: ModelRules | undefined): string[] {
  const models: string[] = [manager.model];
  if (rules) {
    for (const p of MODEL_PURPOSES) {
      const fixed = rules[p.key];
      if (fixed !== null) {
        models.push(fixed);
      } else {
        const choices = allowedModelsForPurpose(rules, p.key);
        if (choices !== null) models.push(...choices);
      }
    }
    for (const g of rules.modelGuidance ?? []) models.push(g.model);
  }
  return [...new Set(models)].filter((id) => id !== "");
}

/** Hint about `named` models the online runners do not offer; null when there is nothing to say. */
export function unavailableHint(named: readonly string[], offered: readonly { id: string }[]): string | null {
  if (named.length === 0) return null;
  if (offered.length === 0) return "No online runner lists its models right now, so these cannot be checked.";
  const missing = named.filter((id) => !offered.some((m) => m.id === id));
  return missing.length === 0 ? null : `No online runner offers ${missing.join(", ")} right now. Runs need a runner that does.`;
}

export const EMPTY_PROFILE: ModelProfileBody = { name: "", managerModel: "", implementation: null, review: null, light: null, pool: null };

/** The editable part of a stored profile; `copy`: as the start of a new one. Legacy fields stay absent. */
export function profileDraft(row: ModelProfileRow, copy = false): ModelProfileBody {
  const { name, managerModel, implementation, review, light, pool, implementationPool, reviewPool, lightPool } = row;
  const draft: ModelProfileBody = {
    name: copy ? `${name.slice(0, 90)} (copy)` : name,
    managerModel,
    implementation,
    review,
    light,
    pool: pool === null ? null : [...pool],
  };
  if (implementationPool !== undefined) draft.implementationPool = implementationPool === null ? null : [...implementationPool];
  if (reviewPool !== undefined) draft.reviewPool = reviewPool === null ? null : [...reviewPool];
  if (lightPool !== undefined) draft.lightPool = lightPool === null ? null : [...lightPool];
  return draft;
}

/** `pool` with the id typed into its "add" field, which counts as picked. */
export function poolWith(pool: string[], typed: string): string[] {
  const id = typed.trim();
  return id === "" || pool.includes(id) ? pool : [...pool, id];
}

const typedOf = (typed: string | TypedPools | undefined, key: PoolFieldKey): string => {
  if (typed === undefined) return "";
  return typeof typed === "string" ? (key === "pool" ? typed : "") : (typed[key] ?? "");
};

/** `pool` with its entries trimmed and the text typed into its add field applied; `undefined`/`null` stay as they are. */
function resolvedPool(pool: string[] | null | undefined, typed: string): string[] | null | undefined {
  if (pool === undefined || pool === null) return pool;
  return poolWith(
    pool.map((id) => id.trim()).filter((id) => id !== ""),
    typed,
  );
}

/** What to do about one purpose's empty explicit group; null when it is fine or inherits the shared pool. */
export function purposePoolHint(draft: ModelRules, purpose: ModelPurpose, typed: string | TypedPools = ""): string | null {
  if (draft[purpose] !== null) return null;
  const def = MODEL_PURPOSES.find((p) => p.key === purpose)!;
  const own = draft[def.poolKey];
  if (own === undefined || own === null) return null;
  const pool = poolWith(own, typedOf(typed, def.poolKey));
  return pool.length > 0 ? null : `Pick at least one model for ${def.label.toLowerCase()}, or choose any model or the shared pool.`;
}

/** What to do about the shared pool when an open purpose inherits it; null when it is fine or unused. */
export function sharedPoolHint(draft: ModelRules, typed: string | TypedPools = ""): string | null {
  if (!MODEL_PURPOSES.some((p) => draft[p.key] === null && draft[p.poolKey] === undefined)) return null;
  if (draft.pool === null || draft.pool === undefined) return null;
  return poolWith(draft.pool, typedOf(typed, "pool")).length === 0 ? "Pick at least one model, or choose “any model”." : null;
}

/** What to do about any empty effective pool; null when everything is fine. */
export function poolHint(draft: ModelRules, typed: string | TypedPools = ""): string | null {
  for (const p of MODEL_PURPOSES) {
    if (draft[p.key] !== null) continue;
    const own = draft[p.poolKey];
    if (own === undefined) {
      if (draft.pool !== null && draft.pool !== undefined && poolWith(draft.pool, typedOf(typed, "pool")).length === 0) {
        return "Pick at least one model for the shared pool, or choose “any model”.";
      }
    } else {
      const hint = purposePoolHint(draft, p.key, typed);
      if (hint) return hint;
    }
  }
  return null;
}

/** A guidance entry's present notes as one line. */
export function guidanceText(entry: ModelGuidanceEntry): string {
  return [
    ...(entry.speed ? [`speed: ${entry.speed}`] : []),
    ...(entry.capability ? [`capability: ${entry.capability}`] : []),
    ...(entry.bestUse ? [`best use: ${entry.bestUse}`] : []),
  ].join(" · ");
}

/** Whether two normalized guidance lists have the same entries in the same order. */
export function guidanceEquals(a: readonly ModelGuidanceEntry[], b: readonly ModelGuidanceEntry[]): boolean {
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

/** Whether server guidance should replace the editor rows: first load, or clean rows whose content really changed. */
export function guidanceShouldLoad(
  loaded: readonly ModelGuidanceEntry[] | null,
  server: readonly ModelGuidanceEntry[] | undefined,
  dirty: boolean,
): boolean {
  if (server === undefined) return false;
  return loaded === null || (!dirty && !guidanceEquals(loaded, server));
}

/** Whether dirty rows should warn that server guidance changed since they were loaded. */
export function guidanceStale(
  loaded: readonly ModelGuidanceEntry[] | null,
  server: readonly ModelGuidanceEntry[] | undefined,
  dirty: boolean,
): boolean {
  return dirty && loaded !== null && server !== undefined && !guidanceEquals(loaded, server);
}

/** What is wrong with the global guidance rows; null when they can be saved. Completely blank rows are ignored. */
export function guidanceHint(rows: readonly ModelGuidanceEntry[]): string | null {
  const entries = normalizedGuidance(rows);
  if (!entries.ok) return entries.error;
  if (poolOfGuidanceInvalid(entries.value)) return "Each model can have only one guidance entry.";
  return null;
}

/** The normalized global guidance list, or null while `rows` has something to fix (`guidanceHint` says what). */
export function guidanceBody(rows: readonly ModelGuidanceEntry[]): ModelGuidance | null {
  const entries = normalizedGuidance(rows);
  if (!entries.ok || poolOfGuidanceInvalid(entries.value)) return null;
  return entries.value;
}

type NormalizedGuidance = { ok: true; value: ModelGuidanceEntry[] } | { ok: false; error: string };

function normalizedGuidance(rows: readonly ModelGuidanceEntry[]): NormalizedGuidance {
  const entries: ModelGuidanceEntry[] = [];
  for (const row of rows) {
    const model = row.model.trim();
    const speed = row.speed?.trim() || undefined;
    const capability = row.capability?.trim() || undefined;
    const bestUse = row.bestUse?.trim() || undefined;
    if (model === "" && !speed && !capability && !bestUse) continue;
    if (model === "") return { ok: false, error: "Give each guidance entry a model id." };
    if (!isSingleLineModelText(model)) return { ok: false, error: "Model ids must be a single line without control characters." };
    if (model.length > MODEL_ID_MAX) {
      return { ok: false, error: `Model ids can have at most ${MODEL_ID_MAX} characters.` };
    }
    if ([speed, capability, bestUse].some((text) => text !== undefined && !isSingleLineModelText(text))) {
      return { ok: false, error: "Guidance notes must be a single line without control characters." };
    }
    if ([speed, capability, bestUse].some((text) => text !== undefined && text.length > MODEL_GUIDANCE_TEXT_MAX)) {
      return { ok: false, error: `Guidance notes can have at most ${MODEL_GUIDANCE_TEXT_MAX} characters.` };
    }
    if (!speed && !capability && !bestUse) {
      return { ok: false, error: `Give guidance for ${model} at least one of speed, capability or best use.` };
    }
    const entry: ModelGuidanceEntry = { model };
    if (speed) entry.speed = speed;
    if (capability) entry.capability = capability;
    if (bestUse) entry.bestUse = bestUse;
    entries.push(entry);
  }
  if (entries.length > MODEL_GUIDANCE_MAX) {
    return {
      ok: false,
      error: `The guidance list can have at most ${MODEL_GUIDANCE_MAX} entries; remove ${entries.length - MODEL_GUIDANCE_MAX} to save.`,
    };
  }
  return { ok: true, value: entries };
}

const poolOfGuidanceInvalid = (entries: readonly ModelGuidanceEntry[]): boolean => new Set(entries.map((e) => e.model)).size !== entries.length;

/**
 * The draft as it is saved, or null while something is missing. `typed`: the text of the shared pool's "add" field, or
 * the text typed into each pool's add field. Empty optional fields are omitted.
 */
export function profileBody(draft: ModelProfileBody, typed: string | TypedPools = ""): ModelProfileBody | null {
  const id = (model: string | null) => model?.trim() || null;
  const body: ModelProfileBody = {
    name: draft.name.trim(),
    managerModel: draft.managerModel.trim(),
    implementation: id(draft.implementation),
    review: id(draft.review),
    light: id(draft.light),
    pool: resolvedPool(draft.pool, typedOf(typed, "pool")) ?? null,
  };
  if (draft.implementationPool !== undefined) {
    body.implementationPool = resolvedPool(draft.implementationPool, typedOf(typed, "implementationPool")) ?? null;
  }
  if (draft.reviewPool !== undefined) body.reviewPool = resolvedPool(draft.reviewPool, typedOf(typed, "reviewPool")) ?? null;
  if (draft.lightPool !== undefined) body.lightPool = resolvedPool(draft.lightPool, typedOf(typed, "lightPool")) ?? null;
  if (!managerPicks(body)) body.pool = null;
  if (body.name === "" || body.managerModel === "") return null;
  if (poolHint(body) !== null) return null;
  return body;
}
