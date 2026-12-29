// The models of a task in its side pane, and the switch to another model profile.
import { MODEL_PURPOSES, taskModelsOf, type ModelProfileRow, type TaskRow } from "@orch/protocol";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { api, errorMessage } from "../api";
import { EMPTY_PROFILE, MANAGER_PICKS, namedModels, poolText, profileSummary, selectedProfile } from "../modelProfiles";
import { ModelProfileEditor, profilesQuery, UnavailableModels } from "./ModelProfileEditor";
import { useToast } from "./Toast";

export function TaskModelFacts({ task, onChanged }: { task: TaskRow; onChanged: () => void }) {
  const { managerModels, modelPolicy } = task.settings;
  const [switching, setSwitching] = useState(false);
  const pool = modelPolicy && poolText(modelPolicy);
  return (
    <>
      <dl className="task-facts small">
        <dt>Model profile</dt>
        <dd>{modelPolicy ? (modelPolicy.profile?.name ?? "Custom limits") : "No limits"}</dd>
        <dt>Manager model</dt>
        <dd className="mono">{managerModels.model}</dd>
        {modelPolicy &&
          MODEL_PURPOSES.map(({ key, label }) => (
            <div key={key} className="task-fact-row">
              <dt>{label}</dt>
              <dd className={modelPolicy[key] === null ? undefined : "mono"}>{modelPolicy[key] ?? MANAGER_PICKS}</dd>
            </div>
          ))}
        {pool && (
          <>
            <dt>Manager picks from</dt>
            <dd className={modelPolicy.pool === null ? undefined : "mono"}>{pool}</dd>
          </>
        )}
      </dl>
      {modelPolicy && <UnavailableModels models={namedModels(managerModels, modelPolicy)} />}
      {task.status !== "archived" &&
        (switching ? (
          <SwitchProfile task={task} onClose={() => setSwitching(false)} onChanged={onChanged} />
        ) : (
          <button type="button" className="btn small" onClick={() => setSwitching(true)}>
            Switch profile
          </button>
        ))}
    </>
  );
}

function SwitchProfile({ task, onClose, onChanged }: { task: TaskRow; onClose: () => void; onChanged: () => void }) {
  const toast = useToast();
  const profiles = useQuery(profilesQuery);
  const [picked, setPicked] = useState<string | null>(task.settings.modelPolicy?.profile?.id ?? null);
  const [creating, setCreating] = useState(false);
  const selected = selectedProfile(profiles.data ?? [], picked);
  const apply = useMutation({
    mutationFn: (profile: ModelProfileRow) => api.updateTask(task.id, { models: taskModelsOf(profile) }),
    onSuccess: (_, profile) => {
      toast(`Now using “${profile.name}”`, { kind: "success" });
      onChanged();
      onClose();
    },
    onError: (err) => {
      toast(`Switch failed: ${errorMessage(err)}`, { kind: "error" });
      onChanged();
    },
  });
  return (
    <div className="task-switch-profile">
      {profiles.isPending ? (
        <p className="small muted">Loading profiles…</p>
      ) : !profiles.data ? (
        <p className="error small">{errorMessage(profiles.error)}</p>
      ) : selected ? (
        <>
          <label className="field">
            <span>Model profile</span>
            <select value={selected.id} onChange={(e) => setPicked(e.target.value)}>
              {profiles.data.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
          <p className="small muted profile-summary">{profileSummary(selected)}</p>
          <UnavailableModels models={namedModels(taskModelsOf(selected).managerModels, selected)} />
          <p className="small muted">
            Applies to runs the manager starts or retries, and switches the live manager now (at its next agent turn when its
            harness must restart); child runs already started keep their models. Applying the same profile again takes over its
            latest version.
          </p>
        </>
      ) : (
        <button type="button" className="btn small" onClick={() => setCreating(true)}>
          Create a model profile
        </button>
      )}
      <div className="row gap">
        {selected && (
          <button type="button" className="btn small primary" disabled={apply.isPending} onClick={() => apply.mutate(selected)}>
            {apply.isPending ? "Applying…" : "Apply"}
          </button>
        )}
        <button type="button" className="btn small" disabled={apply.isPending} onClick={onClose}>
          Cancel
        </button>
      </div>
      {creating && <ModelProfileEditor initial={EMPTY_PROFILE} onClose={() => setCreating(false)} onSaved={(p) => setPicked(p.id)} />}
    </div>
  );
}
