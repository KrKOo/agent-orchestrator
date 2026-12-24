// Read-only page of a built-in flow: the editor's canvas, with the selected step or the flow settings as text beside it.
import type { BuiltinFlowDefinition, BuiltinFlowRow } from "@orch/protocol";
import { useQuery } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, Settings2 } from "lucide-react";
import { type ReactNode, useCallback, useState } from "react";
import { Link } from "react-router";
import { api, errorMessage } from "../api";
import { builtinKindLabel, type Detail, fieldsSetBy, inputSummary, stepDetails } from "../builtinFlow";
import { FlowCanvas, FlowSidePanel, type Selection } from "../components/FlowCanvas";
import { KindIcon } from "../components/icons";
import { sandboxResourcesText } from "../sandboxResources";
import { Skeleton, usePageTitle } from "../ui";

const SETTINGS_TITLE = "Inputs & Settings";
const ACCESS_LABEL = { ro: "read-only", rw: "read-write" } as const;

export function BuiltinFlow({ id }: { id: string }) {
  const flow = useQuery({ queryKey: ["flow", id], queryFn: () => api.getBuiltinFlow(id) });
  usePageTitle(flow.data ? `Flow · ${flow.data.name}` : "Flow");
  const [selection, setSelection] = useState<Selection>("inputs");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const closeDrawer = useCallback(() => setDrawerOpen(false), []);

  if (flow.error) return <p className="error pad">{errorMessage(flow.error)}</p>;
  if (!flow.data) return <Skeleton rows={4} />;
  const { name, version, definition } = flow.data;

  return (
    <div className="editor">
      <div className="editor-header">
        <h2>{name}</h2>
        <span className="muted small">v{version}</span>
        <span className="tag">built-in</span>
        <span className="muted small">read-only</span>
        <span className="grow" />
        <Link className="btn" to={`/runs?flowId=${id}`}>
          Runs
        </Link>
      </div>
      <div className="editor-body">
        <FlowCanvas
          def={definition}
          settingsTitle={SETTINGS_TITLE}
          settingsSubtitle={`the task's repository · ${ACCESS_LABEL[definition.workspaceAccess]}`}
          kindLabel={builtinKindLabel}
          selection={selection}
          onSelect={(next) => {
            setDrawerOpen(true);
            setSelection(next);
          }}
        />
        <FlowSidePanel open={drawerOpen} onClose={closeDrawer}>
          {typeof selection === "number" ? (
            <StepView def={definition} index={selection} onSelect={setSelection} />
          ) : (
            <SettingsView flow={flow.data} onSelect={setSelection} />
          )}
        </FlowSidePanel>
      </div>
    </div>
  );
}

/** Steps through the flow in order; the settings come before the first step. */
function StepNav({ index, count, onSelect }: { index: number; count: number; onSelect: (selection: Selection) => void }) {
  return (
    <>
      <span className="grow" />
      <button
        type="button"
        className="icon-btn"
        disabled={index < 0}
        onClick={() => onSelect(index === 0 ? "inputs" : index - 1)}
        title="Previous step"
        aria-label="Show previous step"
      >
        <ArrowUp size={16} aria-hidden />
      </button>
      <button
        type="button"
        className="icon-btn"
        disabled={index === count - 1}
        onClick={() => onSelect(index + 1)}
        title="Next step"
        aria-label="Show next step"
      >
        <ArrowDown size={16} aria-hidden />
      </button>
    </>
  );
}

function StepView({ def, index, onSelect }: { def: BuiltinFlowDefinition; index: number; onSelect: (selection: Selection) => void }) {
  const step = def.steps[index]!;
  return (
    <div className="panel-body">
      <div className="panel-title">
        <span className="kind-icon">
          <KindIcon kind={step.kind} size={15} />
        </span>
        <div className="panel-title-text">
          <h3>{step.name}</h3>
          <div className="small muted">
            Step {index + 1} of {def.steps.length} · {builtinKindLabel(step.kind)} · <span className="step-id">{step.id}</span>
          </div>
        </div>
        <StepNav index={index} count={def.steps.length} onSelect={onSelect} />
      </div>
      {stepDetails(def, index).map((d) => (
        <DetailView key={d.label} detail={d} />
      ))}
    </div>
  );
}

function DetailView({ detail }: { detail: Detail }) {
  return (
    <Field label={detail.label}>
      {"text" in detail && <div className="flow-text">{detail.text}</div>}
      {"block" in detail && <pre className="flow-block">{detail.block}</pre>}
      {"items" in detail && <Items items={detail.items} />}
      {detail.note && <small className="muted">{detail.note}</small>}
    </Field>
  );
}

function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="field">
      <span>{label}</span>
      {children}
    </div>
  );
}

function Items({ items }: { items: { name: string; description: ReactNode }[] }) {
  return (
    <dl className="flow-items">
      {items.map((i) => (
        <div key={i.name}>
          <dt className="mono">{i.name}</dt>
          <dd>{i.description}</dd>
        </div>
      ))}
    </dl>
  );
}

function SettingsView({ flow, onSelect }: { flow: BuiltinFlowRow; onSelect: (selection: Selection) => void }) {
  const def = flow.definition;
  const { image, network } = def.sandbox;
  const resourceInputs = ["sandbox.cpus", "sandbox.memoryMb"].flatMap((path) => def.bindings?.[path] ?? []);
  const modelInputs = Object.entries(def.bindings ?? {}).flatMap(([path, key]) => (path.startsWith("harness.") ? [key] : []));
  const networkInput = def.bindings?.["sandbox.network.mode"];
  return (
    <div className="panel-body">
      <div className="panel-title">
        <span className="kind-icon">
          <Settings2 size={15} aria-hidden />
        </span>
        <h3>{SETTINGS_TITLE}</h3>
        <StepNav index={-1} count={def.steps.length} onSelect={onSelect} />
      </div>
      <p>{flow.description}</p>
      <p className="muted small">
        This is the flow as this server ships it now. Each run keeps the definition it started with, so an earlier run may differ from
        what you see here.
      </p>

      <section>
        <h4>Inputs</h4>
        {def.inputs.length === 0 ? (
          <p className="muted small">No inputs.</p>
        ) : (
          <Items
            items={def.inputs.map((input) => {
              const sets = fieldsSetBy(def, input.key);
              return {
                name: input.key,
                description: (
                  <>
                    {input.label}
                    <div className="muted small">{inputSummary(input)}</div>
                    {sets.length > 0 && <div className="muted small">Sets {sets.join(", ")}</div>}
                  </>
                ),
              };
            })}
          />
        )}
      </section>

      <section>
        <h4>Workspace</h4>
        <div className="flow-text">The task's repository, {ACCESS_LABEL[def.workspaceAccess]}</div>
      </section>

      <section>
        <h4>Models</h4>
        <div className="flow-text">
          The task's models
          {modelInputs.length > 0 && `, unless the run sets others with ${modelInputs.join(", ")}`}
        </div>
      </section>

      <section>
        <h4>Sandbox</h4>
        <Field label="Network">
          <div className="flow-text">
            {network.mode === "gateway_only" ? "gateway only (model calls)" : network.mode}
            {network.allow.length > 0 && `: ${network.allow.join(", ")}`}
          </div>
          {networkInput !== undefined && (
            <small className="muted">The input {networkInput} replaces this value unless it is empty. The task limits the modes a run may use.</small>
          )}
        </Field>
        <Field label="Image">
          <div className="flow-text mono">{image}</div>
          <small className="muted">A Kubernetes runner uses the image from its own configuration.</small>
        </Field>
        <Field label="Resources">
          <div className="flow-text">
            {sandboxResourcesText(def.sandbox)}
            {resourceInputs.length > 0 && `, unless the run sets others with ${resourceInputs.join(", ")}`}
          </div>
        </Field>
        <Field label="Tool approval">
          <div className="flow-text">{def.approval === "auto" ? "auto (no prompts)" : "ask"}</div>
        </Field>
      </section>
    </div>
  );
}
