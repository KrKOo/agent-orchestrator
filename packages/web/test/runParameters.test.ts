import { describe, expect, test } from "bun:test";
import { FlowDefinition, wrapUntrustedText } from "@orch/protocol";
import { parameterPreview, runParameters } from "../src/runParameters";

const { inputs } = FlowDefinition.pick({ inputs: true }).parse({
  inputs: [
    { key: "task", label: "Task", type: "text" },
    { key: "dry", label: " ", type: "boolean" },
    { key: "level", label: "Level", type: "select", options: [{ value: "hi", label: "High" }, { value: "low" }] },
    { key: "count", label: "Count", type: "number" },
    { key: "dir", label: "Folder", type: "path" },
    { key: "model", label: "Model", type: "model", required: false },
    { key: "issue", label: "Issue", type: "github_issue" },
    { key: "pr", label: "PR", type: "github_pull_request", required: false },
  ],
});
const issue = { host: "gitea", url: "https://git.test/o/r/issues/3", repo: "o/r", number: 3, title: "Crash", body: "Steps\n1. boot" };

describe("runParameters", () => {
  test("keeps the flow's order and shows each type readably, then inputs the flow does not list", () => {
    const params = runParameters({ inputs }, { extra: { a: 1 }, issue, dir: "/srv", count: 0, level: "hi", dry: false, task: "Fix\nit", model: "", pr: null });
    expect(params.map((p) => [p.key, p.label, p.declared])).toEqual([
      ["task", "Task", true],
      ["dry", "dry", true],
      ["level", "Level", true],
      ["count", "Count", true],
      ["dir", "Folder", true],
      ["model", "Model", true],
      ["issue", "Issue", true],
      ["pr", "PR", true],
      ["extra", "extra", false],
    ]);
    expect(params.map((p) => p.value)).toEqual([
      { kind: "text", text: "Fix\nit", mono: false },
      { kind: "text", text: "No", mono: false },
      { kind: "text", text: "High (hi)", mono: false },
      { kind: "text", text: "0", mono: false },
      { kind: "text", text: "/srv", mono: true },
      { kind: "unset" },
      { kind: "ref", ref: { kind: "issue", repo: "o/r", number: 3, title: "Crash", url: issue.url }, body: issue.body },
      { kind: "unset" },
      { kind: "text", text: '{\n  "a": 1\n}', mono: true },
    ]);
  });

  test("a missing input is not set, inherited names are no values, and pull request text is unwrapped", () => {
    const pr = { ...issue, headSha: "a", title: wrapUntrustedText("Fix boot"), body: wrapUntrustedText("Why") };
    const def = { inputs: [{ key: "constructor", label: "C", type: "text", required: false } as const] };
    const [missing, listed] = runParameters(def, { pr });
    expect(missing!.value).toEqual({ kind: "unset" });
    expect(listed!.value).toMatchObject({ kind: "ref", ref: { kind: "pull_request", title: "Fix boot" }, body: "Why" });
  });

  test("the preview has the first line of every set parameter", () => {
    const params = runParameters({ inputs }, { task: `${"x".repeat(100)}\nmore`, dry: true, issue });
    expect(parameterPreview(params)).toBe(`Task: ${"x".repeat(80)}… · dry: Yes · Issue: o/r#3 Crash`);
    expect(parameterPreview(runParameters({ inputs }, {}))).toBe("none set");
  });
});
