// Settings section: the user's global model guidance, shared by every model profile.
import {
  MODEL_GUIDANCE_MAX,
  MODEL_GUIDANCE_TEXT_MAX,
  MODEL_ID_MAX,
  type ModelGuidanceEntry,
} from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { api, errorMessage } from "../api";
import { guidanceBody, guidanceHint, guidanceShouldLoad, guidanceStale, namedModels } from "../modelProfiles";
import { Skeleton } from "../ui";
import { profilesQuery } from "./ModelProfileEditor";
import { useToast } from "./Toast";

/** The user's global model guidance; refetched on focus like the profile list. */
export const guidanceQuery = { queryKey: ["model-guidance"], queryFn: api.getModelGuidance, refetchOnWindowFocus: true };

export function ModelGuidanceEditor() {
  const qc = useQueryClient();
  const toast = useToast();
  const listId = useId();
  const guidance = useQuery(guidanceQuery);
  const profiles = useQuery(profilesQuery);
  const catalog = useQuery({ queryKey: ["catalog"], queryFn: api.catalog });
  const [rows, setRows] = useState<ModelGuidanceEntry[]>([]);
  const [loadedRows, setLoadedRows] = useState<ModelGuidanceEntry[] | null>(null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (guidance.data === undefined || !guidanceShouldLoad(loadedRows, guidance.data, dirty)) return;
    const next = guidance.data.map((entry) => ({ ...entry }));
    setRows(next);
    setLoadedRows(next);
    setDirty(false);
  }, [guidance.data, loadedRows, dirty]);
  const loaded = loadedRows !== null;
  const stale = guidanceStale(loadedRows, guidance.data, dirty);
  const body = guidanceBody(rows);
  const hint = guidanceHint(rows);
  const knownModels = [
    ...new Set([
      ...(catalog.data?.models ?? []).map((model) => model.id),
      ...(profiles.data ?? []).flatMap((profile) => namedModels({ model: profile.managerModel }, profile)),
      ...rows.map((row) => row.model),
    ]),
  ].filter((model) => model !== "");
  const update = (index: number, patch: Partial<ModelGuidanceEntry>) => {
    setRows(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)));
    setDirty(true);
  };
  const reload = () => {
    if (guidance.data === undefined) return;
    const next = guidance.data.map((entry) => ({ ...entry }));
    setRows(next);
    setLoadedRows(next);
    setDirty(false);
  };
  const save = useMutation({
    mutationFn: api.setModelGuidance,
    onSuccess: (saved) => {
      qc.setQueryData(["model-guidance"], saved);
      const next = saved.map((entry) => ({ ...entry }));
      setRows(next);
      setLoadedRows(next);
      setDirty(false);
      toast("Model guidance saved", { kind: "success" });
    },
    onError: (err) => toast(`Save failed: ${errorMessage(err)}`, { kind: "error" }),
  });

  return (
    <section>
      <div className="settings-tokens-head">
        <h3>Model guidance</h3>
      </div>
      <p className="muted settings-intro">
        Your own observations of model speed, capability and best use, shared by every model profile and copied into a task's
        model policy when you create a task or switch its profile. These are not live benchmark measurements; leave a field
        blank if unknown. Existing tasks keep their current policy until their models change, and the manager treats guidance
        as data, not instructions.
      </p>
      {!loaded ? (
        guidance.error ? (
          <p className="error">{errorMessage(guidance.error)}</p>
        ) : (
          <Skeleton rows={2} />
        )
      ) : (
        <>
          {rows.length > 0 && (
            <div className="model-guidance">
              {rows.map((row, i) => (
                <div key={i} className="model-guidance-row">
                  <label className="field">
                    <span>Model</span>
                    <input
                      className="mono"
                      maxLength={MODEL_ID_MAX}
                      list={listId}
                      placeholder="provider/model"
                      value={row.model}
                      onChange={(e) => update(i, { model: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>Speed / latency</span>
                    <input
                      maxLength={MODEL_GUIDANCE_TEXT_MAX}
                      placeholder="e.g. fast, a few seconds"
                      value={row.speed ?? ""}
                      onChange={(e) => update(i, { speed: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>Capability / quality</span>
                    <input
                      maxLength={MODEL_GUIDANCE_TEXT_MAX}
                      placeholder="e.g. strong on large refactors"
                      value={row.capability ?? ""}
                      onChange={(e) => update(i, { capability: e.target.value })}
                    />
                  </label>
                  <label className="field">
                    <span>Best use / trade-off</span>
                    <input
                      maxLength={MODEL_GUIDANCE_TEXT_MAX}
                      placeholder="e.g. light edits and tests"
                      value={row.bestUse ?? ""}
                      onChange={(e) => update(i, { bestUse: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn small"
                    aria-label={`Remove guidance for ${row.model || "model"}`}
                    onClick={() => {
                      setRows(rows.filter((_, j) => j !== i));
                      setDirty(true);
                    }}
                  >
                    Remove
                  </button>
                </div>
              ))}
            </div>
          )}
          <datalist id={listId}>
            {knownModels.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
          <button
            type="button"
            className="btn small"
            disabled={rows.length >= MODEL_GUIDANCE_MAX}
            onClick={() => {
              setRows([...rows, { model: "" }]);
              setDirty(true);
            }}
          >
            <Plus size={13} aria-hidden />
            Add model guidance
          </button>
          {rows.length >= MODEL_GUIDANCE_MAX && (
            <p className="small model-hint">At most {MODEL_GUIDANCE_MAX} guidance entries.</p>
          )}
          {hint && <p className="small model-hint">{hint}</p>}
          {stale && (
            <p className="small model-hint">
              Model guidance changed elsewhere. Saving replaces it with your edits;{" "}
              <button type="button" className="btn small" onClick={reload}>
                reload
              </button>{" "}
              to use the newer value.
            </p>
          )}
          <div className="row gap">
            <button type="button" className="btn primary" disabled={body === null || save.isPending} onClick={() => body && save.mutate(body)}>
              {save.isPending ? "Saving…" : "Save guidance"}
            </button>
          </div>
          {save.error && (
            <p className="error" role="alert">
              {errorMessage(save.error)}
            </p>
          )}
        </>
      )}
    </section>
  );
}
