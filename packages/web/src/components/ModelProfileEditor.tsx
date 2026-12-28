// Create/edit dialog of a model profile, shared by the settings page, the "New task" form and the task page. Render it
// outside any <form>: React submits bubble to the surrounding one.
import { managerPicks, MODEL_PROFILE_NAME_MAX, MODEL_PURPOSES, type ModelProfileBody, type ModelProfileRow } from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useId, useState } from "react";
import { api, errorMessage } from "../api";
import { MANAGER_PICKS, namedModels, poolHint, profileBody, unavailableHint } from "../modelProfiles";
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
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: api.catalog });
  const models = catalog.data?.models ?? [];
  const [draft, setDraft] = useState(initial);
  /** The id typed into the pool's "add" field; saved with the profile. */
  const [typed, setTyped] = useState("");
  const body = profileBody(draft, typed);
  const hint = poolHint(draft, typed);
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
        {MODEL_PURPOSES.map(({ key, label }) => (
          <ModelSelect
            key={key}
            label={label}
            value={draft[key] ?? ""}
            models={models}
            emptyLabel={MANAGER_PICKS}
            onChange={(model) => setDraft({ ...draft, [key]: model === "" ? null : model })}
          />
        ))}
        {managerPicks(draft) && (
          <fieldset className="model-pool">
            <legend>The manager picks from</legend>
            <label className="check">
              <input type="radio" name={`${formId}-pool`} checked={draft.pool === null} onChange={() => setDraft({ ...draft, pool: null })} />
              any model
            </label>
            <label className="check">
              <input type="radio" name={`${formId}-pool`} checked={draft.pool !== null} onChange={() => setDraft({ ...draft, pool: draft.pool ?? [] })} />
              only these models, and the fixed ones above
            </label>
            {draft.pool !== null && (
              <ModelListPicker value={draft.pool} models={models} typed={typed} onType={setTyped} onChange={(pool) => setDraft({ ...draft, pool })} />
            )}
            {hint && <p className="small model-hint">{hint}</p>}
          </fieldset>
        )}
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
