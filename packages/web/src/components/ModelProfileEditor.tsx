// Create/edit dialog of a model profile, shared by the settings page, the "New task" form and the task page. Render it
// outside any <form>: React submits bubble to the surrounding one.
import {
  managerPicks,
  MODEL_GUIDANCE_MAX,
  MODEL_GUIDANCE_TEXT_MAX,
  MODEL_ID_MAX,
  MODEL_PROFILE_NAME_MAX,
  MODEL_PURPOSES,
  type ModelGuidanceEntry,
  type ModelPoolKey,
  type ModelProfileBody,
  type ModelProfileRow,
} from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api";
import {
  guidanceHint,
  MANAGER_PICKS,
  namedModels,
  purposePoolHint,
  profileBody,
  sharedPoolHint,
  type TypedPools,
  unavailableHint,
} from "../modelProfiles";
import { Modal } from "../ui";
import { ModelListPicker, ModelSelect } from "./ModelPickers";
import { useToast } from "./Toast";

/** The user's profiles. Refetched on focus: "Manage profiles" opens another tab. */
export const profilesQuery = { queryKey: ["model-profiles"], queryFn: api.listModelProfiles, refetchOnWindowFocus: true };

/** Hint when no online runner offers some of `models`; the models still work. */
export function UnavailableModels({ models }: { models: string[] }) {
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: api.catalog });
  const hint = catalog.data ? unavailableHint(models, catalog.data.models) : null;
  return hint && <p className="small model-hint">{hint}</p>;
}

/** `id`: the profile to replace; without one a new profile is created from `initial`. */
export function ModelProfileEditor({
  id,
  initial,
  onClose,
  onSaved,
}: {
  id?: string;
  initial: ModelProfileBody;
  onClose: () => void;
  onSaved?: (profile: ModelProfileRow) => void;
}) {
  const qc = useQueryClient();
  const toast = useToast();
  const formId = useId();
  const guidanceListId = useId();
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: api.catalog });
  const models = catalog.data?.models ?? [];
  const [draft, setDraft] = useState(initial);
  /** Text typed into each pool's "add" field; saved with the profile. */
  const [typed, setTyped] = useState<TypedPools>({});
  const body = profileBody(draft, typed);
  const sharedHint = sharedPoolHint(draft, typed);
  const guidanceRows = draft.modelGuidance ?? [];
  const gHint = guidanceHint(draft);
  const knownModels = [...new Set([...models.map((m) => m.id), ...namedModels({ model: draft.managerModel }, draft), ...guidanceRows.map((g) => g.model)])].filter(
    (model) => model !== "",
  );
  const setRolePool = (key: ModelPoolKey, value: string[] | null | undefined) =>
    setDraft((current) => {
      const next = { ...current };
      switch (key) {
        case "implementationPool":
          if (value === undefined) delete next.implementationPool;
          else next.implementationPool = value;
          break;
        case "reviewPool":
          if (value === undefined) delete next.reviewPool;
          else next.reviewPool = value;
          break;
        case "lightPool":
          if (value === undefined) delete next.lightPool;
          else next.lightPool = value;
          break;
      }
      return next;
    });
  const setPurposeModel = (key: "implementation" | "review" | "light", value: string | null) => {
    if (key === "implementation") setDraft({ ...draft, implementation: value });
    else if (key === "review") setDraft({ ...draft, review: value });
    else setDraft({ ...draft, light: value });
  };
  const setGuidance = (rows: ModelGuidanceEntry[]) => setDraft((current) => ({ ...current, modelGuidance: rows }));
  const updateGuidance = (index: number, patch: Partial<ModelGuidanceEntry>) =>
    setGuidance(
      guidanceRows.map((row, i) => {
        if (i !== index) return row;
        const next = { ...row };
        if (patch.model !== undefined) next.model = patch.model;
        if (patch.speed !== undefined) next.speed = patch.speed;
        if (patch.capability !== undefined) next.capability = patch.capability;
        if (patch.bestUse !== undefined) next.bestUse = patch.bestUse;
        return next;
      }),
    );
  const save = useMutation({
    mutationFn: (profile: ModelProfileBody) => (id === undefined ? api.createModelProfile(profile) : api.updateModelProfile(id, profile)),
    onSuccess: (saved) => {
      // At once, so the caller can select the new profile before the list is loaded again.
      qc.setQueryData<ModelProfileRow[]>(["model-profiles"], (list = []) =>
        list.some((p) => p.id === saved.id) ? list.map((p) => (p.id === saved.id ? saved : p)) : [...list, saved],
      );
      void qc.invalidateQueries({ queryKey: ["model-profiles"] });
      toast(id === undefined ? "Model profile created" : "Model profile saved", { kind: "success" });
      onSaved?.(saved);
      onClose();
    },
  });

  return (
    <Modal
      title={id === undefined ? "New model profile" : "Edit model profile"}
      onClose={save.isPending ? undefined : onClose}
      wide
      footer={
        <>
          <button type="button" className="btn" disabled={save.isPending} onClick={onClose}>
            Cancel
          </button>
          <button type="submit" form={formId} className="btn primary" disabled={body === null || save.isPending}>
            {save.isPending ? "Saving…" : "Save profile"}
          </button>
        </>
      }
    >
      <form
        id={formId}
        onSubmit={(e) => {
          e.preventDefault();
          if (body && !save.isPending) save.mutate(body);
        }}
      >
        <label className="field">
          <span>Name</span>
          <input
            autoFocus
            maxLength={MODEL_PROFILE_NAME_MAX}
            placeholder="e.g. Everyday work"
            value={draft.name}
            onChange={(e) => setDraft({ ...draft, name: e.target.value })}
          />
        </label>
        <ModelSelect
          label="Manager (plans the task and talks to you)"
          value={draft.managerModel}
          models={models}
          onChange={(managerModel) => setDraft({ ...draft, managerModel })}
        />
        <h4>Models of the runs it starts</h4>
        {MODEL_PURPOSES.map(({ key, label, poolKey }) => {
          const own = draft[poolKey];
          const hint = purposePoolHint(draft, key, typed);
          return (
            <div key={key} className="model-purpose">
              <ModelSelect
                label={label}
                value={draft[key] ?? ""}
                models={models}
                emptyLabel={MANAGER_PICKS}
                onChange={(model) => setPurposeModel(key, model === "" ? null : model)}
              />
              {draft[key] === null && (
                <fieldset className="model-pool">
                  <legend>{label} picks from</legend>
                  <label className="check">
                    <input
                      type="radio"
                      name={`${formId}-${poolKey}`}
                      checked={own === undefined}
                      onChange={() => setRolePool(poolKey, undefined)}
                    />
                    the shared pool
                  </label>
                  <label className="check">
                    <input type="radio" name={`${formId}-${poolKey}`} checked={own === null} onChange={() => setRolePool(poolKey, null)} />
                    any model
                  </label>
                  <label className="check">
                    <input
                      type="radio"
                      name={`${formId}-${poolKey}`}
                      checked={Array.isArray(own)}
                      onChange={() => setRolePool(poolKey, Array.isArray(own) ? own : [])}
                    />
                    only these models
                  </label>
                  {Array.isArray(own) && (
                    <ModelListPicker
                      value={own}
                      models={models}
                      typed={typed[poolKey] ?? ""}
                      onType={(text) => setTyped({ ...typed, [poolKey]: text })}
                      onChange={(pool) => setRolePool(poolKey, pool)}
                    />
                  )}
                  {hint && <p className="small model-hint">{hint}</p>}
                </fieldset>
              )}
            </div>
          );
        })}
        {managerPicks(draft) && (
          <fieldset className="model-pool">
            <legend>Shared pool (used by purposes set to inherit it)</legend>
            <label className="check">
              <input type="radio" name={`${formId}-pool`} checked={draft.pool === null} onChange={() => setDraft({ ...draft, pool: null })} />
              any model
            </label>
            <label className="check">
              <input type="radio" name={`${formId}-pool`} checked={draft.pool !== null} onChange={() => setDraft({ ...draft, pool: draft.pool ?? [] })} />
              only these models, and the fixed ones above
            </label>
            {draft.pool !== null && (
              <ModelListPicker
                value={draft.pool}
                models={models}
                typed={typed.pool ?? ""}
                onType={(text) => setTyped({ ...typed, pool: text })}
                onChange={(pool) => setDraft({ ...draft, pool })}
              />
            )}
            {sharedHint && <p className="small model-hint">{sharedHint}</p>}
          </fieldset>
        )}
        <h4>Model guidance (optional)</h4>
        <p className="small muted">
          Your own observations of speed, capability and best use, shown to the manager when it picks models. These are not live
          benchmark measurements; leave a field blank if unknown.
        </p>
        {guidanceRows.length > 0 && (
          <div className="model-guidance">
            {guidanceRows.map((row, i) => (
              <div key={i} className="model-guidance-row">
                <label className="field">
                  <span>Model</span>
                  <input
                    className="mono"
                    maxLength={MODEL_ID_MAX}
                    list={guidanceListId}
                    placeholder="provider/model"
                    value={row.model}
                    onChange={(e) => updateGuidance(i, { model: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Speed / latency</span>
                  <input
                    maxLength={MODEL_GUIDANCE_TEXT_MAX}
                    placeholder="e.g. fast, a few seconds"
                    value={row.speed ?? ""}
                    onChange={(e) => updateGuidance(i, { speed: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Capability / quality</span>
                  <input
                    maxLength={MODEL_GUIDANCE_TEXT_MAX}
                    placeholder="e.g. strong on large refactors"
                    value={row.capability ?? ""}
                    onChange={(e) => updateGuidance(i, { capability: e.target.value })}
                  />
                </label>
                <label className="field">
                  <span>Best use / trade-off</span>
                  <input
                    maxLength={MODEL_GUIDANCE_TEXT_MAX}
                    placeholder="e.g. light edits and tests"
                    value={row.bestUse ?? ""}
                    onChange={(e) => updateGuidance(i, { bestUse: e.target.value })}
                  />
                </label>
                <button
                  type="button"
                  className="btn small"
                  aria-label={`Remove guidance for ${row.model || "model"}`}
                  onClick={() => setGuidance(guidanceRows.filter((_, j) => j !== i))}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
        <datalist id={guidanceListId}>
          {knownModels.map((model) => (
            <option key={model} value={model} />
          ))}
        </datalist>
        <button
          type="button"
          className="btn small"
          disabled={guidanceRows.length >= MODEL_GUIDANCE_MAX}
          onClick={() => setGuidance([...guidanceRows, { model: "" }])}
        >
          Add model guidance
        </button>
        {guidanceRows.length >= MODEL_GUIDANCE_MAX && (
          <p className="small model-hint">At most {MODEL_GUIDANCE_MAX} guidance entries.</p>
        )}
        {gHint && <p className="small model-hint">{gHint}</p>}
        <UnavailableModels models={namedModels({ model: draft.managerModel }, draft)} />
        {save.error && (
          <p className="error" role="alert">
            {errorMessage(save.error)}
          </p>
        )}
      </form>
    </Modal>
  );
}
