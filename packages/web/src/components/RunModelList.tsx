import type { RunModel } from "../runModels";

/** One row per role: its label (the harness role name as tooltip) and model, or that it uses the main one. */
export function RunModelList({ models }: { models: RunModel[] }) {
  return models.map((m) => (
    <div key={m.role} className="row gap-tight wrap">
      <span className="muted" title={`Harness role: ${m.role}`}>
        {m.label}
      </span>
      {m.sameAsMain ? <span className="muted">same as main</span> : <span className="mono">{m.model}</span>}
    </div>
  ));
}
