// Pure mapping of a step definition, the run's inputs and the runner's `step.input` report to what the run view's
// "Input" section shows.
import {
  choiceGateOf,
  conditionNeedsValue,
  type FlowDefinition,
  isAgentStep,
  type Step,
  type StepInputField,
  type StepInputName,
  type StepStatus,
  TEMPLATE_RE,
  templateRefs,
  UNTRUSTED_PREAMBLE,
} from "@orch/protocol";
import { OP_LABEL } from "./components/StepPanel";
import type { StepInputView } from "./runState";
import { type GithubRef, githubRefOf } from "./ui";

/** One short fact of a step's input or settings; `code`: the raw path or id behind `value`. */
export interface InputRow {
  label: string;
  value: string;
  code?: string;
  /** The issue or pull request `value` names. */
  ref?: GithubRef;
}

/** One text a step gets. `sent` is what the runner reported, `template` what the flow says; either can be missing. */
export interface InputText {
  name: StepInputName;
  label: string;
  template?: string;
  sent?: StepInputField;
  /** What the template's variables are, one entry per distinct variable. */
  refs: { path: string; source: string }[];
  markdown?: boolean;
  /** Explains how the sent text differs from the template; only shown with the sent text. */
  sentNote?: string;
  /** Why there is no sent text, when the report itself tells; else `templateReason` applies. */
  unsentNote?: string;
}

export interface StepInputModel {
  texts: InputText[];
  rows: InputRow[];
  /** Fields the step must submit (`structured`). */
  submitted: { name: string; description: string }[];
}

type FlowParts = Pick<FlowDefinition, "steps" | "inputs">;

const inputLabel = (def: FlowParts, key: string) => def.inputs.find((i) => i.key === key)?.label.trim() || key;
const stepName = (def: FlowParts, id: string) => def.steps.find((s) => s.id === id)?.name ?? id;

/** Where the value at template path `path` comes from: `Input “Task”`, `Output of “Plan”`, `“Plan”, field approved`. */
export function describeRef(path: string, def: FlowParts): string {
  const [root, id = "", ...rest] = path.split(".");
  if (root === "inputs") return `Input “${inputLabel(def, id)}”${rest.length ? `, ${rest.join(".")}` : ""}`;
  if (root !== "steps") return path;
  const name = `“${stepName(def, id)}”`;
  if (rest[0] !== "structured") return `Output of ${name}`;
  return rest.length === 1 ? `Submitted fields of ${name}` : `${name}, field ${rest.slice(1).join(".")}`;
}

/** Splits a template into its literal parts and its `{{…}}` references, for highlighting. */
export function templateParts(template: string): { text: string; ref: boolean }[] {
  const parts: { text: string; ref: boolean }[] = [];
  let end = 0;
  for (const m of template.matchAll(TEMPLATE_RE)) {
    if (m.index > end) parts.push({ text: template.slice(end, m.index), ref: false });
    parts.push({ text: m[0], ref: true });
    end = m.index + m[0].length;
  }
  if (end < template.length) parts.push({ text: template.slice(end), ref: false });
  return parts;
}

/** `90` → `1m 30s`; `0` is a step without a timeout. */
export function formatTimeout(sec: number): string {
  if (sec === 0) return "none";
  const parts = [
    [Math.floor(sec / 3600), "h"],
    [Math.floor((sec % 3600) / 60), "m"],
    [sec % 60, "s"],
  ] as const;
  return parts.flatMap(([n, unit]) => (n > 0 ? [`${n}${unit}`] : [])).join(" ");
}

/**
 * Why only the template is shown, for a step in `status` without a reported text. `loaded`: the run's event history
 * has arrived; the status is known before it, from the REST response.
 */
export function templateReason(status: StepStatus, loaded: boolean): string {
  if (status === "pending") return "The step has not started, so its variables are not filled in yet.";
  if (!loaded) return "What the step received is still loading.";
  if (status === "skipped") return "The step was skipped: this text was never sent.";
  return "The text this step received was not reported.";
}

/** What the orchestrator put around the flow's own text in the agent prompt `sent`. */
function addedNote(sent: string | undefined, submits: boolean): Partial<InputText> {
  if (sent === undefined) return {};
  const added = [
    ...(sent.startsWith(UNTRUSTED_PREAMBLE) ? ["the safety notice about untrusted text at the start"] : []),
    ...(submits ? ["the instructions for the submitted fields at the end"] : []),
  ];
  return added.length > 0 ? { sentNote: `The orchestrator added ${added.join(" and ")}.` } : {};
}

/** One label per reported pass. Passes of nested loops can share an iteration number, so those are also counted. */
export function passLabels(inputs: Pick<StepInputView, "iteration">[]): string[] {
  const unique = new Set(inputs.map((i) => i.iteration)).size === inputs.length;
  return inputs.map((i, n) => (unique ? `Iteration ${i.iteration}` : `Pass ${n + 1} · iteration ${i.iteration}`));
}

/** A pass the user picked over the latest one, in attempt `attempt` of the run. */
export interface PickedPass {
  attempt: number;
  input: StepInputView;
}

/** The pick for choosing `inputs[index]`; null for the latest pass, so the section keeps following new ones. */
export function pickPass(inputs: readonly StepInputView[], index: number, attempt: number): PickedPass | null {
  const input = inputs[index];
  return input === undefined || index === inputs.length - 1 ? null : { attempt, input };
}

/**
 * Index of the pass to show: the picked one, else the latest (-1 without any). A pick ends with a retry. It holds the
 * entry and not its index: after a retry, a step's old passes can stay listed until it runs again, and the new ones
 * must not take a pick over by position.
 */
export function shownPass(inputs: readonly StepInputView[], picked: PickedPass | null, attempt: number): number {
  const index = picked?.attempt === attempt ? inputs.indexOf(picked.input) : -1;
  return index === -1 ? inputs.length - 1 : index;
}

/** Steps `from`..`to` as one phrase. */
function stepSpan(def: FlowParts, from: number, toId: string): string {
  const first = def.steps[from];
  if (!first || first.id === toId) return `“${stepName(def, toId)}”`;
  return `“${first.name}” to “${stepName(def, toId)}”`;
}

export function stepInputModel(
  step: Step,
  def: FlowParts,
  inputs: Record<string, unknown>,
  reported?: readonly StepInputField[],
  manager = false,
): StepInputModel {
  const sentOf = (name: StepInputName) => reported?.find((f) => f.name === name);
  const text = (name: StepInputName, label: string, template: string | undefined, extra: Partial<InputText> = {}): InputText[] => {
    const sent = sentOf(name);
    if (template === undefined && !sent) return [];
    const refs = [...new Set(template === undefined ? [] : templateRefs(template))].map((path) => ({ path, source: describeRef(path, def) }));
    return [{ name, label, refs, ...(template !== undefined ? { template } : {}), ...(sent ? { sent } : {}), ...extra }];
  };
  /** A `*From` source or loop stop ref: a step id, optionally with `.output` or `.structured.<field>`. */
  const from = (label: string, ref: string): InputRow => ({ label, value: describeRef(`steps.${ref}`, def), code: ref });

  const texts: InputText[] = [];
  const rows: InputRow[] = [];
  const submitted = isAgentStep(step) ? (step.structured?.fields ?? []) : [];

  switch (step.kind) {
    case "prompt":
      texts.push(
        ...text(
          "prompt",
          "Prompt",
          step.prompt,
          manager
            ? { sentNote: "The manager's first message, with the task brief. Later messages are in the task's chat." }
            : addedNote(sentOf("prompt")?.text, submitted.length > 0),
        ),
      );
      break;
    case "skill":
    case "command":
      rows.push(step.kind === "skill" ? { label: "Skill", value: step.skill } : { label: "Command", value: step.command });
      texts.push(
        // Reported without its arguments: the command file has no $ARGUMENTS.
        ...text("args", "Arguments", step.args || undefined, step.kind === "command" && reported ? { unsentNote: "Not sent: the command does not use its arguments." } : {}),
        ...text("prompt", "Full prompt", undefined, addedNote(sentOf("prompt")?.text, submitted.length > 0)),
      );
      break;
    case "slash":
      texts.push(...text("prompt", "Command", step.args?.trim() ? `/${step.command} ${step.args.trim()}` : `/${step.command}`));
      break;
    case "shell":
      texts.push(
        ...text("command", "Command", step.command, {
          ...(templateRefs(step.command).length > 0 ? { sentNote: "Values are passed as ORCH_REF_… variables, so the shell never runs them as code." } : {}),
        }),
      );
      break;
    case "git_snapshot":
      rows.push({ label: "Compares with", value: step.since === "start" ? "The workspace when the run began" : "This step's previous snapshot (the run's start on the first pass)" });
      break;
    case "git_commit":
      rows.push(from("Message from", step.messageFrom));
      texts.push(...text("message", "Commit message", undefined));
      break;
    case "git_push":
      rows.push({ label: "Branch", value: sentOf("branch")?.text ?? "The run's own branch, unless a task sets another" });
      break;
    case "github_pr":
    case "gitea_pr":
      rows.push(
        from("Title from", step.titleFrom),
        from("Body from", step.bodyFrom),
        // A task's override of the base is known only from the report, which has no base for the default branch.
        {
          label: "Into branch",
          value: reported
            ? (sentOf("base")?.text ?? "The repository's default branch")
            : `${step.base ?? "The repository's default branch"}, unless a task sets another`,
        },
        { label: "Draft", value: step.draft ? "Yes" : "No" },
      );
      texts.push(...text("title", "Title", undefined), ...text("body", "Body", undefined, { markdown: true }));
      break;
    case "github_comment": {
      const target = def.inputs.find((i) => i.key === step.target);
      const ref = githubRefOf(target?.type === "github_pull_request" ? "pull_request" : "issue", inputs[step.target]);
      rows.push({ label: "Comments on", value: describeRef(`inputs.${step.target}`, def), ...(ref ? { ref } : {}) }, from("Text from", step.bodyFrom));
      texts.push(...text("body", "Comment", undefined, { markdown: true }));
      break;
    }
    case "intervention":
      texts.push(...text("message", "Message", step.message || undefined));
      if (step.choices) rows.push({ label: "Choices", value: step.choices.map((c) => c.label).join(", "), code: step.choices.map((c) => c.id).join(", ") });
      break;
    case "loop": {
      const { stop } = step;
      rows.push(
        { label: "Repeats from", value: `“${stepName(def, step.to)}”`, code: step.to },
        { label: "Limit", value: step.maxIterations === 1 ? "1 iteration" : `${step.maxIterations} iterations` },
      );
      if (stop.when === "max") rows.push({ label: "Stops", value: "After the last iteration" });
      else if (stop.when === "ask") {
        rows.push({ label: "Stops", value: "When you choose to continue; asks after each iteration" });
        texts.push(...text("message", "Message", stop.message || undefined));
      } else {
        const ref = from("", stop.ref);
        rows.push(
          { label: "Stops when", value: `${ref.value} ${OP_LABEL[stop.is]}`, code: stop.ref },
          { label: "At the limit", value: step.onExhausted === "fail" ? "The step fails" : "The run continues" },
        );
      }
      break;
    }
    case "condition": {
      const idx = def.steps.findIndex((s) => s.id === step.id);
      rows.push({ label: "Checks", value: describeRef(step.ref, def), code: step.ref }, { label: "Comparison", value: OP_LABEL[step.op] });
      if (conditionNeedsValue(step.op)) {
        const choice = choiceGateOf(def, step.ref)?.choices?.find((c) => c.id === step.value);
        rows.push(choice ? { label: "Compared with", value: choice.label, code: choice.id } : { label: "Compared with", value: step.value || "(empty)" });
      }
      const thenIdx = def.steps.findIndex((s) => s.id === step.thenEnd);
      rows.push(
        { label: "If true, runs", value: stepSpan(def, idx + 1, step.thenEnd) },
        { label: "Otherwise", value: step.elseEnd === undefined ? "Skips them" : `Runs ${stepSpan(def, thenIdx + 1, step.elseEnd)}` },
      );
      texts.push(...text("value", "Value checked", undefined, sentOf("value")?.text === "" ? { sentNote: "The value was empty or missing." } : {}));
      break;
    }
  }

  if (isAgentStep(step) && step.freshSession) rows.push({ label: "Session", value: "Starts a new agent session" });
  // Conditions and loops that do not ask decide at once; gates wait without a cap unless one is set.
  const waits = step.kind === "intervention" || (step.kind === "loop" && step.stop.when === "ask");
  if (waits ? !!step.timeoutSec : step.kind !== "loop" && step.kind !== "condition") {
    rows.push({ label: waits ? "Waits at most" : "Timeout", value: formatTimeout(step.timeoutSec!) });
  }
  return { texts, rows, submitted };
}
