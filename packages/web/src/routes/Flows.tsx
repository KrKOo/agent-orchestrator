// Flows list: cards-in-a-table grid, step pills, run dialog, and delete behind a confirm dialog.
import type { BuiltinFlowRow, FlowRow, Step, StepKind } from "@orch/protocol";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUpRight, Play, Plus, Trash2, Workflow } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Link } from "react-router";
import { api, errorMessage } from "../api";
import { builtinKindLabel, type FlowFilter, flowSections } from "../builtinFlow";
import { RunDialog } from "../components/RunDialog";
import { KIND_LABEL } from "../components/StepPanel";
import { KindIcon } from "../components/icons";
import { workspaceLabel } from "../gitHost";
import { EmptyState, PageHeader, RelativeTime, Skeleton, Tabs, useConfirm, usePageTitle } from "../ui";
import { useToast } from "../components/Toast";

/** Step pills beyond this count collapse into a `+N` overflow pill. */
const MAX_STEP_PILLS = 8;

export function Flows() {
  usePageTitle("Flows");
  const qc = useQueryClient();
  const toast = useToast();
  const [confirm, confirmDialog] = useConfirm();
  const [running, setRunning] = useState<FlowRow | null>(null);
  // Manager-created flows are left out by default: they belong to their task's chat, where they start runs.
  const [filter, setFilter] = useState<FlowFilter>("user");
  const flows = useQuery({ queryKey: ["flows"], queryFn: api.listFlows });
  const promote = useMutation({
    mutationFn: api.promoteFlow,
    onSuccess: (flow) => {
      qc.invalidateQueries({ queryKey: ["flows"] });
      toast(`“${flow.name}” is now one of your flows`, { kind: "success" });
    },
    onError: (err) => toast(`Promote failed: ${errorMessage(err)}`, { kind: "error" }),
  });
  const del = useMutation({
    mutationFn: api.deleteFlow,
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["flows"] });
      toast("Flow deleted", { kind: "success" });
    },
    onError: (err) => toast(`Delete failed: ${errorMessage(err)}`, { kind: "error" }),
  });

  const remove = async (flow: FlowRow) => {
    const ok = await confirm({
      title: `Delete “${flow.name}”?`,
      body: `Flow “${flow.name}” stops receiving pull request triggers. Existing runs keep going and keep their history.`,
      confirmLabel: "Delete",
      danger: true,
    });
    if (ok) del.mutate(flow.id);
  };

  const { stored, builtin } = flowSections(flows.data ?? [], filter);

  return (
    <div className="page">
      <PageHeader
        title="Flows"
        actions={
          <Link className="btn primary" to="/flows/new">
            <Plus size={15} aria-hidden />
            New flow
          </Link>
        }
      />
      {confirmDialog}
      {flows.isPending ? (
        <Skeleton rows={5} />
      ) : flows.error && !flows.data ? (
        <p className="error">{errorMessage(flows.error)}</p>
      ) : (
        <>
          <div className="runs-toolbar">
            <Tabs
              label="Filter flows by origin"
              tabs={[
                { id: "user", label: "User" },
                { id: "builtin", label: "Built-in" },
                { id: "manager", label: "Manager-created" },
                { id: "all", label: "All" },
              ]}
              value={filter}
              onChange={setFilter}
            />
          </div>
          {stored === null ? null : stored.length === 0 ? (
            filter === "manager" ? (
              <EmptyState title="No manager-created flows">
                Flows a task's manager saved appear here; promote one to keep it after the task is gone.
              </EmptyState>
            ) : (
              <EmptyState
                icon={<Workflow size={32} />}
                title="No flows of your own yet"
                action={
                  <Link className="btn primary" to="/flows/new">
                    Create your first flow
                  </Link>
                }
              >
                A flow is a pipeline of steps that runs in a sandbox.
              </EmptyState>
            )
          ) : (
            <FlowTable label="Flows" metaLabel="Trigger / workspace / version / updated">
              {stored.map((f) => (
                <div role="row" key={f.id} className="list-grid flows-grid list-row">
                  <div role="cell" className="cell-name">
                    <Link to={`/flows/${f.id}`} className="list-row-link run-name">
                      {f.name}
                    </Link>
                  </div>
                  <div role="cell" className="cell-steps">
                    <StepPills steps={f.definition.steps} />
                  </div>
                  <div role="cell" className="cell-meta">
                    <span className="cell-trigger small">
                      {f.definition.trigger.kind === "github_pull_request"
                        ? `PRs · ${f.definition.trigger.repos.join(", ")}`
                        : "manual"}
                    </span>
                    <span className="cell-workspace mono small">
                      {f.definition.workspace.kind === "local_path"
                        ? `${f.definition.workspace.path}${f.definition.bindings?.["workspace.path"] ? ` · input ${f.definition.bindings["workspace.path"]}` : ""}`
                        : f.definition.workspace.kind === "github_repo"
                          ? `${workspaceLabel(f.definition.workspace)}${f.definition.bindings?.["workspace.repo"] ? ` · input ${f.definition.bindings["workspace.repo"]}` : ""}`
                          : "PR checkout"}
                    </span>
                    <span className="cell-version">v{f.version}</span>
                    <span className="cell-updated">
                      <RelativeTime ts={f.updatedAt} />
                    </span>
                  </div>
                  <div role="cell" className="cell-actions">
                    {/* Buttons sit above the stretched row link so they stay independently clickable. */}
                    <button type="button" className="btn small" title={`Run ${f.name}`} onClick={() => setRunning(f)}>
                      <Play size={13} aria-hidden />
                      Run
                    </button>
                    <Link className="btn small" to={`/runs?flowId=${f.id}`}>
                      Runs
                    </Link>
                    {f.origin === "manager" && f.taskId && (
                      <>
                        <button
                          type="button"
                          className="btn small"
                          disabled={promote.isPending}
                          title="Turn this manager-created flow into a user flow so it outlives its task"
                          onClick={() => promote.mutate(f.id)}
                        >
                          <ArrowUpRight size={13} aria-hidden />
                          Promote
                        </button>
                        <Link className="btn small" to={`/tasks/${f.taskId}`}>
                          Task
                        </Link>
                      </>
                    )}
                    <button
                      type="button"
                      className="btn small danger"
                      title={`Delete ${f.name}`}
                      disabled={del.isPending}
                      onClick={() => void remove(f)}
                    >
                      <Trash2 size={13} aria-hidden />
                      Delete
                    </button>
                  </div>
                </div>
              ))}
            </FlowTable>
          )}
          {builtin.length > 0 && <BuiltinSection flows={builtin} />}
        </>
      )}
      {running && <RunDialog flow={running} onClose={() => setRunning(null)} />}
    </div>
  );
}

function FlowTable({ label, metaLabel, children }: { label: string; metaLabel: string; children: ReactNode }) {
  return (
    <div role="table" aria-label={label} className="list">
      <div role="row" className="list-grid flows-grid list-head">
        <div role="columnheader" className="cell-name">
          Name
        </div>
        <div role="columnheader" className="cell-steps">
          Steps
        </div>
        <div role="columnheader" className="cell-meta">
          {metaLabel}
        </div>
        <div role="columnheader" className="cell-actions" />
      </div>
      {children}
    </div>
  );
}

/** Built-in flows can be looked at, not run or changed: their only action leads to their runs. */
function BuiltinSection({ flows }: { flows: BuiltinFlowRow[] }) {
  return (
    <section className="flows-section">
      <h4>Built-in flows</h4>
      <p className="muted small">
        Tasks run these on their own repository and with their own models. You can open them to see what they do, but not run or change
        them here.
      </p>
      <FlowTable label="Built-in flows" metaLabel="Workspace / models / version">
        {flows.map((f) => (
          <div role="row" key={f.id} className="list-grid flows-grid list-row">
            <div role="cell" className="cell-name">
              <Link to={`/flows/${f.id}`} className="list-row-link run-name">
                {f.name}
              </Link>{" "}
              <span className="tag">built-in</span>
              <div className="muted small">{f.description}</div>
            </div>
            <div role="cell" className="cell-steps">
              <StepPills steps={f.definition.steps} kindLabel={builtinKindLabel} />
            </div>
            <div role="cell" className="cell-meta small">
              <span>the task's repository{f.definition.workspaceAccess === "ro" ? " (read-only)" : ""}</span>
              <span>the task's models</span>
              <span className="cell-version">v{f.version}</span>
            </div>
            <div role="cell" className="cell-actions">
              <Link className="btn small" to={`/runs?flowId=${f.id}`}>
                Runs
              </Link>
            </div>
          </div>
        ))}
      </FlowTable>
    </section>
  );
}

/** One pill per step; loops show a repeat icon titled with their jump target. */
function StepPills({ steps, kindLabel = (kind) => KIND_LABEL[kind] }: { steps: Step[]; kindLabel?: (kind: StepKind) => string }) {
  const shown = steps.slice(0, MAX_STEP_PILLS);
  const extra = steps.length - shown.length;
  return (
    <div className="step-pills">
      {shown.map((step) =>
        step.kind === "loop" ? (
          <span key={step.id} className="step-pill" title={`Loop back to ${step.to}`}>
            <KindIcon kind="loop" size={13} label={`Loop back to ${step.to}`} />
          </span>
        ) : (
          <span key={step.id} className="step-pill" title={`${step.name} (${kindLabel(step.kind)})`}>
            <KindIcon kind={step.kind} size={13} label={step.name} />
          </span>
        ),
      )}
      {extra > 0 && (
        <span className="step-pill step-pill-more" title={`${extra} more step${extra === 1 ? "" : "s"}`}>
          +{extra}
        </span>
      )}
    </div>
  );
}
