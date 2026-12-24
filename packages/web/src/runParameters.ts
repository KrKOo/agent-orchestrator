// Pure mapping of a run's inputs to what the run view's parameter bar shows.
import { type FlowDefinition, type InputDef, isEmptyInputValue, isGitHubInput, unwrapUntrustedText } from "@orch/protocol";
import { type GithubRef, githubRefOf, toJson } from "./ui";

export type ParameterValue =
  | { kind: "unset" }
  /** `mono`: a path, model id or JSON. */
  | { kind: "text"; text: string; mono: boolean }
  /** `body`: the issue's or pull request's description, when it has one. */
  | { kind: "ref"; ref: GithubRef; body?: string };

export interface RunParameter {
  key: string;
  label: string;
  /** False for an input the run has but its flow definition does not list. */
  declared: boolean;
  value: ParameterValue;
}

function parameterValue(value: unknown, def?: InputDef): ParameterValue {
  if (isEmptyInputValue(value)) return { kind: "unset" };
  if (typeof value === "boolean") return { kind: "text", text: value ? "Yes" : "No", mono: false };
  if (typeof value === "object") {
    // Undeclared: only pull request inputs carry a head commit.
    const pull = def ? def.type === "github_pull_request" : "headSha" in value!;
    const ref = !def || isGitHubInput(def) ? githubRefOf(pull ? "pull_request" : "issue", value) : null;
    if (!ref) return { kind: "text", text: toJson(value), mono: true };
    const raw = (value as { body?: unknown }).body;
    const body = typeof raw === "string" ? unwrapUntrustedText(raw).trim() : "";
    return { kind: "ref", ref, ...(body ? { body } : {}) };
  }
  const text = String(value);
  if (def?.type === "select") {
    const label = def.options.find((o) => o.value === text)?.label?.trim();
    return { kind: "text", text: label && label !== text ? `${label} (${text})` : text, mono: false };
  }
  return { kind: "text", text, mono: def?.type === "path" || def?.type === "model" };
}

/** The run's parameters in the flow's order, then any input the definition does not list. */
export function runParameters(def: Pick<FlowDefinition, "inputs">, inputs: Record<string, unknown>): RunParameter[] {
  const declared = new Set(def.inputs.map((d) => d.key));
  const valueOf = (key: string) => (Object.hasOwn(inputs, key) ? inputs[key] : undefined);
  return [
    ...def.inputs.map((d) => ({ key: d.key, label: d.label.trim() || d.key, declared: true, value: parameterValue(valueOf(d.key), d) })),
    ...Object.keys(inputs)
      .filter((key) => !declared.has(key))
      .map((key) => ({ key, label: key, declared: false, value: parameterValue(inputs[key]) })),
  ];
}

/** One line per set parameter for the closed bar: `Task: Fix the login…`. */
export function parameterPreview(params: RunParameter[]): string {
  const parts = params.flatMap((p) => {
    if (p.value.kind === "unset") return [];
    const text = p.value.kind === "ref" ? `${p.value.ref.repo}#${p.value.ref.number} ${p.value.ref.title}` : p.value.text;
    const line = text.trim().split("\n")[0]!;
    return [`${p.label}: ${line.length > 80 ? `${line.slice(0, 80).trimEnd()}…` : line}`];
  });
  return parts.length > 0 ? parts.join(" · ") : "none set";
}
