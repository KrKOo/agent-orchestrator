import type { FlowDefinition, Step, StepStatus } from "@orch/protocol";
import { type RefObject, useState } from "react";
import type { StepView } from "../runState";
import { type InputText, passLabels, type PickedPass, pickPass, shownPass, stepInputModel, templateParts, templateReason } from "../stepInput";
import { Collapsible, Tabs } from "../ui";
import { RefLink } from "./RunParameters";
import { TextBlock } from "./TextBlock";

/** One text of the step: what was sent, the flow's template, or both behind tabs. */
function StepText({ text, status, loaded }: { text: InputText; status: StepStatus; loaded: boolean }) {
  const [view, setView] = useState<"sent" | "template">("sent");
  const { sent, template } = text;
  const both = sent !== undefined && template !== undefined && sent.text !== template;
  const showTemplate = template !== undefined && (sent === undefined || (both && view === "template"));
  return (
    <div className="step-input-text">
      <TextBlock
        // Expanding one view must not carry over to the other.
        key={showTemplate ? "template" : "sent"}
        label={text.label}
        text={showTemplate ? template : sent!.text}
        markdown={text.markdown}
        head={
          both ? (
            <Tabs
              label={`${text.label}: version`}
              tabs={[
                { id: "sent", label: "As sent" },
                { id: "template", label: "Template" },
              ]}
              value={view}
              onChange={setView}
            />
          ) : (
            <span className="tag">{showTemplate ? "Template" : "As sent"}</span>
          )
        }
      >
        {showTemplate ? (
          <pre>
            {templateParts(template).map((p, i) =>
              p.ref ? (
                <mark key={i} className="template-ref">
                  {p.text}
                </mark>
              ) : (
                p.text
              ),
            )}
          </pre>
        ) : undefined}
      </TextBlock>
      {!showTemplate && sent?.fullLength !== undefined && (
        <p className="small step-input-cut">
          Cut: only the first {sent.text.length.toLocaleString()} of {sent.fullLength.toLocaleString()} characters were recorded. The step received all of it.
        </p>
      )}
      {!showTemplate && text.sentNote && <p className="small muted">{text.sentNote}</p>}
      {sent === undefined && <p className="small muted">{text.unsentNote ?? templateReason(status, loaded)}</p>}
      {showTemplate && text.refs.length > 0 && (
        <ul className="small step-input-refs">
          {text.refs.map((r) => (
            <li key={r.path}>
              <code>{`{{${r.path}}}`}</code> {r.source}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/**
 * What the selected step was given: its texts as sent (per loop pass) or as the flow's template, and its settings.
 * `onResize` runs after an action in here may have changed its height, so the pane can re-check whether it still
 * follows the end of the transcript.
 */
export function StepInput({
  step,
  view,
  attempt,
  loaded,
  status,
  definition,
  inputs,
  manager,
  headingRef,
  onResize,
}: {
  step: Step;
  view: StepView;
  /** Current attempt of the run (`RunViewState.attempt`). */
  attempt: number;
  /** Whether the run's event history, which holds the reported inputs, has arrived. */
  loaded: boolean;
  status: StepStatus;
  definition: FlowDefinition;
  inputs: Record<string, unknown>;
  manager: boolean;
  headingRef: RefObject<HTMLHeadingElement | null>;
  onResize: () => void;
}) {
  /** Null follows the latest pass. */
  const [picked, setPicked] = useState<PickedPass | null>(null);
  const passes = passLabels(view.inputs);
  const latest = view.inputs.length - 1;
  const shown = shownPass(view.inputs, picked, attempt);
  const reported = view.inputs[shown];
  const model = stepInputModel(step, definition, inputs, reported?.fields, manager);
  // React has rendered by the next frame, whichever control in here was used.
  const resized = () => requestAnimationFrame(onResize);
  return (
    <section className="step-input" aria-label="Step input" onClick={resized} onKeyUp={resized} onChange={resized}>
      <div className="step-input-head">
        <h4 ref={headingRef} tabIndex={-1}>
          Input
        </h4>
        {passes.length > 1 ? (
          <select aria-label="Loop pass" value={shown} onChange={(e) => setPicked(pickPass(view.inputs, Number(e.target.value), attempt))}>
            {passes.map((label, i) => (
              <option key={i} value={i}>
                {label}
              </option>
            ))}
          </select>
        ) : (
          reported && (reported.iteration > 1 || !view.inputCurrent) && <span className="tag">{passes[0]}</span>
        )}
      </div>
      {reported && !view.inputCurrent && shown === latest && (
        <p className="small muted">From {passes[shown]!.toLowerCase()}; nothing is reported for the current pass.</p>
      )}
      {model.texts.map((t) => (
        <StepText key={t.name} text={t} status={status} loaded={loaded} />
      ))}
      {model.rows.length > 0 && (
        <dl className="input-rows small">
          {model.rows.map((r) => (
            <div key={r.label}>
              <dt>{r.label}</dt>
              <dd>
                {r.ref ? <RefLink githubRef={r.ref} /> : r.value}
                {r.code !== undefined && r.code !== r.value && <code>{r.code}</code>}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {model.submitted.length > 0 && (
        <Collapsible className="small" summary={<span>Must submit {model.submitted.length === 1 ? "1 field" : `${model.submitted.length} fields`}: {model.submitted.map((f) => f.name).join(", ")}</span>}>
          <dl className="input-rows">
            {model.submitted.map((f) => (
              <div key={f.name}>
                <dt className="mono">{f.name}</dt>
                <dd>{f.description}</dd>
              </div>
            ))}
          </dl>
        </Collapsible>
      )}
    </section>
  );
}
