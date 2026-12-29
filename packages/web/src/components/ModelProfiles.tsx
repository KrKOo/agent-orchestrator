// Settings section: the user's model profiles.
import { taskModelsOf, type ModelProfileBody, type ModelProfileRow } from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Cpu, Plus } from "lucide-react";
import { useState } from "react";
import { api, errorMessage } from "../api";
import { EMPTY_PROFILE, guidanceText, namedModels, profileDraft, profileSummary } from "../modelProfiles";
import { EmptyState, Skeleton, useConfirm } from "../ui";
import { ModelProfileEditor, profilesQuery, UnavailableModels } from "./ModelProfileEditor";
import { useToast } from "./Toast";

export function ModelProfiles() {
  const qc = useQueryClient();
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [editing, setEditing] = useState<{ id?: string; initial: ModelProfileBody } | null>(null);
  const profiles = useQuery(profilesQuery);
  // Also after a failure: a 404 means the profile was deleted elsewhere.
  const onSettled = () => qc.invalidateQueries({ queryKey: ["model-profiles"] });
  const setDefault = useMutation({
    mutationFn: api.setDefaultModelProfile,
    onError: (err) => toast(`Change failed: ${errorMessage(err)}`, { kind: "error" }),
    onSettled,
  });
  const remove = useMutation({
    mutationFn: api.deleteModelProfile,
    onSuccess: () => toast("Model profile deleted", { kind: "success" }),
    onError: (err) => toast(`Delete failed: ${errorMessage(err)}`, { kind: "error" }),
    onSettled,
  });
  const askRemove = async (p: ModelProfileRow) => {
    const ok = await confirm({
      title: `Delete “${p.name}”?`,
      body: "Tasks created with this profile keep its models.",
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) remove.mutate(p.id);
  };
  const busy = setDefault.isPending || remove.isPending;

  return (
    <section>
      <div className="settings-tokens-head">
        <h3>Model profiles</h3>
        <button type="button" className="btn primary" onClick={() => setEditing({ initial: EMPTY_PROFILE })}>
          <Plus size={15} aria-hidden />
          Create profile
        </button>
      </div>
      <p className="muted settings-intro">
        A profile sets which models a task uses. You pick one when you create a task; the default is preselected. Changes here
        never reach existing tasks.
      </p>
      {editing && <ModelProfileEditor {...editing} onClose={() => setEditing(null)} />}
      {confirmDialog}
      {profiles.isPending ? (
        <Skeleton rows={2} />
      ) : !profiles.data ? (
        <p className="error">{errorMessage(profiles.error)}</p>
      ) : profiles.data.length === 0 ? (
        <EmptyState icon={<Cpu size={32} />} title="No model profiles">
          Create one to choose the models of your tasks.
        </EmptyState>
      ) : (
        <div className="runner-grid">
          {profiles.data.map((p) => (
            <div key={p.id} className="runner-card">
              <div className="runner-card-head">
                <strong className="token-name">{p.name}</strong>
                {p.isDefault && <span className="tag">default</span>}
              </div>
              <p className="small muted profile-summary">{profileSummary(p)}</p>
              {(p.modelGuidance?.length ?? 0) > 0 && (
                <ul className="small muted profile-guidance">
                  {p.modelGuidance!.map((g) => (
                    <li key={g.model}>
                      <code>{g.model}</code>: {guidanceText(g)}
                    </li>
                  ))}
                </ul>
              )}
              <UnavailableModels models={namedModels(taskModelsOf(p).managerModels, p)} />
              <div className="row gap wrap">
                <button type="button" className="btn small" onClick={() => setEditing({ id: p.id, initial: profileDraft(p) })}>
                  Edit
                </button>
                <button type="button" className="btn small" onClick={() => setEditing({ initial: profileDraft(p, true) })}>
                  Duplicate
                </button>
                {!p.isDefault && (
                  <button type="button" className="btn small" disabled={busy} onClick={() => setDefault.mutate(p.id)}>
                    Set as default
                  </button>
                )}
                <button type="button" className="btn small danger" disabled={busy} onClick={() => void askRemove(p)}>
                  Delete
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
