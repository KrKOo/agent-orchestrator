// Pure logic behind the pages that show built-in flows: the sections of the flows list, and a step or input as
// readable details. Built-in flows are read-only, so they are shown as text and not in the editor's form controls.
import {
  type BuiltinFlowDefinition,
  type BuiltinFlowRow,
  conditionBranches,
  type FlowListItem,
  type FlowRow,
  type InputDef,
  isAgentStep,
  isGitHubInput,
  type Step,
  type StepKind,
} from "@orch/protocol";
import { conditionSubtitle, KIND_LABEL } from "./components/StepPanel";

export type FlowFilter = "user" | "builtin" | "manager" | "all";

/**
 * What the flows page lists under `filter`. `stored` is null where the filter leaves stored flows out; `builtin` is a
 * section of its own below them, shown by default too, so the user's flows stay on top.
 */
export function flowSections(flows: readonly FlowListItem[], filter: FlowFilter): { stored: FlowRow[] | null; builtin: BuiltinFlowRow[] } {
  return {
    stored: filter === "builtin" ? null : flows.filter((f): f is FlowRow => f.origin !== "builtin" && (filter === "all" || f.origin === filter)),
    builtin: filter === "manager" ? [] : flows.filter((f) => f.origin === "builtin"),
  };
}

/** Like `KIND_LABEL`, but the host of a built-in flow's pull request is the task repository's, whatever the step says. */
export function builtinKindLabel(kind: StepKind): string {
  return kind === "github_pr" || kind === "gitea_pr" ? "Pull request" : KIND_LABEL[kind];
}

/** One detail of a step: a short text, a long one (prompt, arguments), or named entries (submitted fields, choices). */
export type Detail = { label: string; note?: string } & (
  | { text: string }
  | { block: string }
  | { items: { name: string; description: string }[] }
);

function duration(sec: number): string {
  if (sec % 3600 === 0) return `${sec / 3600} h`;
  return sec % 60 === 0 ? `${sec / 60} min` : `${sec} s`;
}

/** `<name> (<id>)` of a step, or the id alone when there is no such step. */
function stepName(steps: readonly Step[], id: string): string {
  const step = steps.find((s) => s.id === id);
  return step ? `${step.name} (${id})` : id;
}

/** A `*From` or loop reference (`<id>` or `<id>.structured.<field>`) with the step's name. */
function refName(steps: readonly Step[], ref: string): string {
  const [id, ...rest] = ref.split(".");
  const field = rest[0] === "structured" ? rest.slice(1).join(".") : "";
  return field ? `${field} of ${stepName(steps, id!)}` : stepName(steps, id!);
}

function range(steps: readonly Step[], start: number, end: number): string {
  return steps
    .slice(start, end + 1)
    .map((s) => s.name)
    .join(" → ");
}

/** Everything the definition says about step `index`, in reading order. */
export function stepDetails(def: Pick<BuiltinFlowDefinition, "steps">, index: number): Detail[] {
  const { steps } = def;
  const step = steps[index]!;
  const details: Detail[] = [];
  /** `note` of a field an input can set. */
  const bound = (field: string): { note?: string } => {
    const key = step.bindings?.[field];
    return key === undefined ? {} : { note: `The input ${key} replaces this value unless it is empty.` };
  };
  const timeout = (unset: string) => {
    const text = step.timeoutSec === undefined || step.timeoutSec === 0 ? unset : duration(step.timeoutSec);
    details.push({ label: "Timeout", text, ...bound("timeoutSec") });
  };

  switch (step.kind) {
    case "prompt":
      details.push({ label: "Prompt", block: step.prompt });
      break;
    case "skill":
      details.push({ label: "Skill", text: step.skill, ...bound("skill") });
      break;
    case "command":
      details.push({ label: "Command", text: `/${step.command}`, ...bound("command") });
      break;
    case "slash":
      details.push({ label: "Slash command", text: `/${step.command}, in a separate headless session`, ...bound("command") });
      break;
    case "shell":
      details.push({ label: "Command", block: step.command });
      break;
    case "git_snapshot":
      details.push({ label: "Diff since", text: step.since === "start" ? "the start of the run" : "the previous pass of this step" });
      break;
    case "git_commit":
      details.push({ label: "Commit message", text: refName(steps, step.messageFrom) });
      break;
    case "git_push":
      details.push({ label: "Action", text: "Pushes the run's commits to the task's repository" });
      break;
    case "github_pr":
    case "gitea_pr":
      details.push(
        { label: "Opened on", text: "GitHub or Gitea, wherever the task's repository is" },
        { label: "Title", text: refName(steps, step.titleFrom) },
        { label: "Body", text: refName(steps, step.bodyFrom) },
        { label: "Base branch", text: step.base ?? "set by the task, else the repository's default branch", ...bound("base") },
        { label: "Draft", text: step.draft ? "yes" : "no", ...bound("draft") },
      );
      break;
    case "intervention":
      if (step.message !== undefined) details.push({ label: "Message", block: step.message });
      if (step.choices) details.push({ label: "Choices", items: step.choices.map((c) => ({ name: c.id, description: c.label })) });
      break;
    case "github_comment":
      details.push({ label: "Comment on", text: `the input ${step.target}` }, { label: "Body", text: refName(steps, step.bodyFrom) });
      break;
    case "loop": {
      const { stop } = step;
      details.push(
        { label: "Repeat from", text: stepName(steps, step.to) },
        { label: "Max iterations", text: String(step.maxIterations), ...bound("maxIterations") },
      );
      if (stop.when === "max") details.push({ label: "Stop", text: "after the max iterations" });
      if (stop.when === "value") {
        details.push(
          { label: "Stop", text: `as soon as ${refName(steps, stop.ref)} is ${stop.is}` },
          { label: "When the max iterations are reached", text: step.onExhausted === "fail" ? "the run fails" : "the run continues with the next step" },
        );
      }
      if (stop.when === "ask") {
        details.push({ label: "Stop", text: "asks each time" });
        if (stop.message !== undefined) details.push({ label: "Question", block: stop.message });
        timeout("waits until answered");
      }
      break;
    }
    case "condition": {
      const branches = conditionBranches(def).get(index);
      details.push({ label: "Condition", text: conditionSubtitle(step, def), ...bound("value") });
      if (branches) {
        const then = range(steps, index + 1, branches.thenEnd);
        details.push(
          { label: "Then", text: then },
          { label: "Else", text: branches.elseEnd === undefined ? `skips ${then}` : range(steps, branches.thenEnd + 1, branches.elseEnd) },
        );
      }
      break;
    }
  }

  if ((step.kind === "skill" || step.kind === "command" || step.kind === "slash") && step.args !== undefined) {
    details.push({ label: "Arguments", block: step.args });
  }
  if (isAgentStep(step)) {
    if (step.structured) details.push({ label: "Submitted fields", items: step.structured.fields });
    details.push({ label: "Agent session", text: step.freshSession ? "starts a new one" : "uses the run's shared session", ...bound("freshSession") });
  }
  if (step.kind === "intervention") timeout("none, waits until answered");
  else if (step.kind !== "loop" && step.kind !== "condition") timeout("none");
  return details;
}

/** Fields the input `key` sets: flow field paths, and step fields as `steps.<id>.<field>`. */
export function fieldsSetBy(def: Pick<BuiltinFlowDefinition, "steps" | "bindings">, key: string): string[] {
  const of = (bindings: Record<string, string> | undefined, prefix: string) =>
    Object.entries(bindings ?? {}).flatMap(([field, input]) => (input === key ? [prefix + field] : []));
  return [...of(def.bindings, ""), ...def.steps.flatMap((s) => of(s.bindings, `steps.${s.id}.`))];
}

/** Type, whether it is required, default and options of an input, in one line. */
export function inputSummary(input: InputDef): string {
  const parts: string[] = [input.type, input.required ? "required" : "optional"];
  if (!isGitHubInput(input) && input.default !== undefined && input.default !== "") parts.push(`default ${input.default}`);
  if (input.type === "select") parts.push(`one of ${input.options.map((o) => o.value).join(", ")}`);
  return parts.join(" · ");
}
