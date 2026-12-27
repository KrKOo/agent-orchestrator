// Model profiles as the UI shows and edits them. Purposes go by their plain names, never by harness roles.
import { allowedModels, type HarnessModels, managerPicks, MODEL_PURPOSES, type ModelEntry, type ModelProfileBody, type ModelProfileRow, type ModelRules } from "@orch/protocol";

export const MANAGER_PICKS = "Manager picks";

/** The profile a new task starts with: `id` while it exists, else the default one. */
export function selectedProfile(profiles: readonly ModelProfileRow[], id: string | null): ModelProfileRow | undefined {
  return profiles.find((p) => p.id === id) ?? profiles.find((p) => p.isDefault);
}

/** What the manager may pick from, fixed models included; null when it picks nothing. */
export function poolText(rules: ModelRules): string | null {
  if (!managerPicks(rules)) return null;
  return allowedModels(rules)?.join(", ") ?? "any model";
}

/** A profile in one line. */
export function profileSummary(profile: ModelProfileBody): string {
  const count = allowedModels(profile)?.length;
  const pool = managerPicks(profile) ? [`picks from ${count === undefined ? "any model" : count === 1 ? "1 model" : `${count} models`}`] : [];
  return [
    `Manager: ${profile.managerModel}`,
    ...MODEL_PURPOSES.map((p) => `${p.label}: ${profile[p.key] ?? MANAGER_PICKS.toLowerCase()}`),
    ...pool,
  ].join(" · ");
}

/** Every model a profile or a task's policy names, each once. */
export function namedModels(manager: HarnessModels, rules: ModelRules | undefined): string[] {
  const pool = rules && managerPicks(rules) ? (rules.pool ?? []) : [];
  const fixed = rules ? MODEL_PURPOSES.flatMap(({ key }) => rules[key] ?? []) : [];
  return [...new Set([manager.model, ...fixed, ...pool])].filter((id) => id !== "");
}

/** Hint about `named` models the online runners do not offer; null when there is nothing to say. */
export function unavailableHint(named: readonly string[], offered: readonly ModelEntry[]): string | null {
  if (named.length === 0) return null;
  if (offered.length === 0) return "No online runner lists its models right now, so these cannot be checked.";
  const missing = named.filter((id) => !offered.some((m) => m.id === id));
  return missing.length === 0 ? null : `No online runner offers ${missing.join(", ")} right now. Runs need a runner that does.`;
}

export const EMPTY_PROFILE: ModelProfileBody = { name: "", managerModel: "", implementation: null, review: null, light: null, pool: null };

/** The editable part of a stored profile; `copy`: as the start of a new one. */
export function profileDraft({ name, managerModel, implementation, review, light, pool }: ModelProfileRow, copy = false): ModelProfileBody {
  return { name: copy ? `${name.slice(0, 90)} (copy)` : name, managerModel, implementation, review, light, pool };
}

/** `pool` with the id typed into its "add" field, which counts as picked. */
export function poolWith(pool: string[], typed: string): string[] {
  const id = typed.trim();
  return id === "" || pool.includes(id) ? pool : [...pool, id];
}

/** What to do about a pool without any model; null when it is fine. */
export function poolHint(draft: ModelRules, typed = ""): string | null {
  if (!managerPicks(draft) || draft.pool === null || poolWith(draft.pool, typed).length > 0) return null;
  return "Pick at least one model, or choose “any model”.";
}

/**
 * The draft as it is saved, or null while something is missing. `typed`: the text of the pool's "add" field. A pool that
 * is not shown is not saved either.
 */
export function profileBody(draft: ModelProfileBody, typed = ""): ModelProfileBody | null {
  const id = (model: string | null) => model?.trim() || null;
  const body = {
    name: draft.name.trim(),
    managerModel: draft.managerModel.trim(),
    implementation: id(draft.implementation),
    review: id(draft.review),
    light: id(draft.light),
    pool: draft.pool && poolWith(draft.pool, typed),
  };
  if (!managerPicks(body)) body.pool = null;
  return body.name === "" || body.managerModel === "" || body.pool?.length === 0 ? null : body;
}
