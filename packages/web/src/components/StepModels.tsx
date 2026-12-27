import type { HarnessModels, Step } from "@orch/protocol";
import { modelsTitle, shortModel, stepModels } from "../runModels";

/** The run's current models behind an agent or slash step, compact; nothing for other steps. */
export function StepModels({ step, harness }: { step: Step; harness: HarnessModels }) {
  const models = stepModels(step, harness);
  if (models.length === 0) return null;
  return (
    <span
      className="step-models muted"
      title={`${modelsTitle(models)}\nThe run's current models, which can be switched while it runs; this step may have used others`}
    >
      {models.map((m, i) => (i === 0 ? shortModel(m.model) : `${m.short}: ${m.sameAsMain ? "same as main" : shortModel(m.model)}`)).join(" · ")}
    </span>
  );
}
