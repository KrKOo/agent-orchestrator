import { describe, expect, test } from "bun:test";
import { FlowDefinition, STEP_KINDS, type StepInputField, UNTRUSTED_PREAMBLE } from "@orch/protocol";
import type { StepInputView } from "../src/runState";
import { describeRef, formatTimeout, passLabels, pickPass, shownPass, stepInputModel, templateParts, templateReason } from "../src/stepInput";

const issue = { url: "https://github.com/a/b/issues/7", repo: "a/b", number: 7, title: "Boot", body: "" };
/** One step of every kind; only parsed, so rules between steps do not matter. */
const def = FlowDefinition.parse({
  name: "all",
  inputs: [
    { key: "task", label: "Task", type: "text" },
    { key: "issue", label: "Issue", type: "github_issue" },
  ],
  workspace: { kind: "local_path", path: "/r" },
  harness: { id: "omp", model: "m" },
  steps: [
    { kind: "prompt", id: "plan", name: "Plan", prompt: "Do {{inputs.task}}, {{ inputs.issue.title }}, {{inputs.task}}", freshSession: true, structured: { fields: [{ name: "ok", description: "Whether" }] } },
    { kind: "skill", id: "sk", name: "Skill", skill: "tidy", args: "{{steps.plan.output}}", timeoutSec: 90 },
    { kind: "command", id: "cmd", name: "Cmd", command: "msg" },
    { kind: "slash", id: "sl", name: "Slash", command: "review", args: " {{inputs.task}} " },
    { kind: "shell", id: "sh", name: "Shell", command: "echo {{inputs.task}}", timeoutSec: 0 },
    { kind: "git_snapshot", id: "snap", name: "Snap", since: "start" },
    { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "cmd" },
    { kind: "git_push", id: "push", name: "Push" },
    { kind: "github_pr", id: "pr", name: "PR", titleFrom: "plan.structured.title", bodyFrom: "plan", draft: true },
    { kind: "gitea_pr", id: "gpr", name: "GPR", titleFrom: "plan", bodyFrom: "plan", base: "dev" },
    { kind: "intervention", id: "gate", name: "Gate", message: "Look at {{steps.plan.structured}}", choices: [{ id: "go", label: "Go on" }, { id: "fix", label: "Fix it" }] },
    { kind: "github_comment", id: "post", name: "Post", target: "issue", bodyFrom: "plan.output" },
    { kind: "loop", id: "again", name: "Again", to: "plan", maxIterations: 3, stop: { when: "value", ref: "plan.structured.ok", is: "truthy" }, onExhausted: "fail" },
    { kind: "condition", id: "if", name: "If", ref: "steps.gate.structured.choice", op: "equals", value: "fix", thenEnd: "t2", elseEnd: "e1" },
    { kind: "shell", id: "t1", name: "Then 1", command: "a" },
    { kind: "shell", id: "t2", name: "Then 2", command: "b" },
    { kind: "shell", id: "e1", name: "Else", command: "c" },
  ],
});
const model = (id: string, reported?: StepInputField[], manager?: boolean) =>
  stepInputModel(def.steps.find((s) => s.id === id)!, def, { task: "x", issue }, reported, manager);
/** Rows as `label: value [code]`. */
const rows = (id: string, reported?: StepInputField[]) => model(id, reported).rows.map((r) => `${r.label}: ${r.value}${r.code !== undefined ? ` [${r.code}]` : ""}`);

test("the fixture has every step kind", () => {
  expect(new Set(def.steps.map((s) => s.kind))).toEqual(new Set(STEP_KINDS));
});

describe("stepInputModel before a report: templates and settings", () => {
  test("prompt", () => {
    const m = model("plan");
    expect(m.texts).toHaveLength(1);
    expect(m.texts[0]).toMatchObject({ label: "Prompt", template: "Do {{inputs.task}}, {{ inputs.issue.title }}, {{inputs.task}}" });
    expect(m.texts[0]!.sent).toBeUndefined();
    expect(m.texts[0]!.refs).toEqual([
      { path: "inputs.task", source: "Input “Task”" },
      { path: "inputs.issue.title", source: "Input “Issue”, title" },
    ]);
    expect(rows("plan")).toEqual(["Session: Starts a new agent session", "Timeout: 30m"]);
    expect(m.submitted).toEqual([{ name: "ok", description: "Whether" }]);
  });

  test("skill, command, slash and shell", () => {
    expect(rows("sk")).toEqual(["Skill: tidy", "Timeout: 1m 30s"]);
    expect(model("sk").texts.map((t) => [t.label, t.template])).toEqual([["Arguments", "{{steps.plan.output}}"]]);
    expect(rows("cmd")).toEqual(["Command: msg", "Timeout: 30m"]);
    expect(model("cmd").texts).toEqual([]);
    expect(model("sl").texts.map((t) => t.template)).toEqual(["/review {{inputs.task}}"]);
    expect(model("sh").texts.map((t) => t.template)).toEqual(["echo {{inputs.task}}"]);
    expect(rows("sh")).toEqual(["Timeout: none"]);
  });

  test("git and pull request steps name their sources", () => {
    expect(rows("snap")[0]).toBe("Compares with: The workspace when the run began");
    expect(rows("commit")[0]).toBe("Message from: Output of “Cmd” [cmd]");
    expect(rows("push")[0]).toBe("Branch: The run's own branch, unless a task sets another");
    expect(rows("pr").slice(0, 4)).toEqual([
      "Title from: “Plan”, field title [plan.structured.title]",
      "Body from: Output of “Plan” [plan]",
      "Into branch: The repository's default branch, unless a task sets another",
      "Draft: Yes",
    ]);
    expect(rows("gpr").slice(2, 4)).toEqual(["Into branch: dev, unless a task sets another", "Draft: No"]);
    expect(rows("post").slice(0, 2)).toEqual(["Comments on: Input “Issue”", "Text from: Output of “Plan” [plan.output]"]);
    expect(model("post").rows[0]!.ref).toMatchObject({ kind: "issue", number: 7, title: "Boot" });
  });

  test("intervention, loop and condition", () => {
    expect(model("gate").texts[0]).toMatchObject({ label: "Message", refs: [{ source: "Submitted fields of “Plan”" }] });
    expect(rows("gate")).toEqual(["Choices: Go on, Fix it [go, fix]"]);
    expect(rows("again")).toEqual([
      "Repeats from: “Plan” [plan]",
      "Limit: 3 iterations",
      "Stops when: “Plan”, field ok is truthy (non-empty) [plan.structured.ok]",
      "At the limit: The step fails",
    ]);
    expect(rows("if")).toEqual([
      "Checks: “Gate”, field choice [steps.gate.structured.choice]",
      "Comparison: equals",
      "Compared with: Fix it [fix]",
      "If true, runs: “Then 1” to “Then 2”",
      "Otherwise: Runs “Else”",
    ]);
  });

  test("an asking loop has its message and wait cap; a truthy condition compares with nothing", () => {
    const loop = { ...def.steps.find((s) => s.kind === "loop")!, stop: { when: "ask", message: "More?" } as const, timeoutSec: 3600 };
    const asked = stepInputModel(loop, def, {});
    expect(asked.texts).toMatchObject([{ label: "Message", template: "More?" }]);
    expect(asked.rows.slice(2)).toEqual([
      { label: "Stops", value: "When you choose to continue; asks after each iteration" },
      { label: "Waits at most", value: "1h" },
    ]);
    const cond = def.steps.find((s) => s.kind === "condition")!;
    const truthy = stepInputModel({ ...cond, op: "truthy", value: undefined, elseEnd: undefined }, def, {});
    expect(truthy.rows.map((r) => r.label)).not.toContain("Compared with");
    expect(truthy.rows).toContainEqual({ label: "If true, runs", value: "“Then 1” to “Then 2”" });
    expect(truthy.rows.at(-1)).toEqual({ label: "Otherwise", value: "Skips them" });
  });
});

describe("stepInputModel with a report", () => {
  test("keeps the template beside the sent text, with its cut", () => {
    const sent = { name: "prompt", text: "Do x", fullLength: 99 } as const;
    expect(model("plan", [sent]).texts[0]).toMatchObject({ template: expect.stringContaining("{{inputs.task}}"), sent });
    expect(model("plan", [sent], true).texts[0]!.sentNote).toContain("first message");
  });

  test("names what the orchestrator added to an agent prompt", () => {
    const plain = { ...def.steps.find((s) => s.id === "cmd")!, args: "{{inputs.task}}" };
    const noteOf = (step: Parameters<typeof stepInputModel>[0], text: string) =>
      stepInputModel(step, def, {}, [{ name: "prompt", text }]).texts.find((t) => t.name === "prompt")!.sentNote;
    const plan = def.steps.find((s) => s.id === "plan")!;
    const untrusted = `${UNTRUSTED_PREAMBLE}\n\nDo x`;
    expect(noteOf(plan, untrusted)).toBe("The orchestrator added the safety notice about untrusted text at the start and the instructions for the submitted fields at the end.");
    expect(noteOf(plan, "Do x")).toBe("The orchestrator added the instructions for the submitted fields at the end.");
    expect(noteOf(plain, untrusted)).toBe("The orchestrator added the safety notice about untrusted text at the start.");
    expect(noteOf(plain, "Do x")).toBeUndefined();
  });

  test("a command reported without its arguments says they were not used", () => {
    const step = { ...def.steps.find((s) => s.id === "cmd")!, args: "{{inputs.task}}" };
    const args = (reported?: StepInputField[]) => stepInputModel(step, def, {}, reported).texts.find((t) => t.name === "args")!;
    const unused = args([{ name: "prompt", text: "Write" }]);
    expect(unused).toMatchObject({ template: "{{inputs.task}}", unsentNote: "Not sent: the command does not use its arguments." });
    expect(unused.sent).toBeUndefined();
    expect(args([{ name: "prompt", text: "Write x" }, { name: "args", text: "x" }]).sent).toEqual({ name: "args", text: "x" });
    // No report at all says nothing about the arguments.
    expect(args().unsentNote).toBeUndefined();
  });

  test("texts the flow only names a source for appear once reported", () => {
    expect(model("cmd", [{ name: "prompt", text: "Write" }]).texts).toMatchObject([{ label: "Full prompt", sent: { text: "Write" } }]);
    expect(model("commit", [{ name: "message", text: "fix: x" }]).texts).toMatchObject([{ label: "Commit message", sent: { text: "fix: x" } }]);
    expect(model("pr", [{ name: "title", text: "T" }, { name: "body", text: "B" }]).texts.map((t) => [t.label, t.sent?.text])).toEqual([["Title", "T"], ["Body", "B"]]);
    expect(rows("gpr", [{ name: "base", text: "orch/task-1" }])).toContain("Into branch: orch/task-1");
    // Reported without a base: the default branch it is.
    expect(rows("pr", [{ name: "title", text: "T" }])).toContain("Into branch: The repository's default branch");
    expect(model("post", [{ name: "body", text: "Done" }]).texts).toMatchObject([{ label: "Comment", markdown: true, sent: { text: "Done" } }]);
    expect(rows("push", [{ name: "branch", text: "orch/r1" }])[0]).toBe("Branch: orch/r1");
    expect(model("if", [{ name: "value", text: "" }]).texts).toMatchObject([{ label: "Value checked", sent: { text: "" }, sentNote: "The value was empty or missing." }]);
  });
});

test("describeRef falls back to keys and ids it does not know", () => {
  expect(describeRef("inputs.gone", def)).toBe("Input “gone”");
  expect(describeRef("steps.gone.output", def)).toBe("Output of “gone”");
});

test("templateParts splits out references and loses no text", () => {
  const template = "{{inputs.a}} and {{ steps.b.output }}!";
  const parts = templateParts(template);
  expect(parts.filter((p) => p.ref).map((p) => p.text)).toEqual(["{{inputs.a}}", "{{ steps.b.output }}"]);
  expect(parts.map((p) => p.text).join("")).toBe(template);
  expect(templateParts("plain")).toEqual([{ text: "plain", ref: false }]);
});

test("passLabels counts passes whose iteration numbers repeat (nested loops)", () => {
  expect(passLabels([{ iteration: 1 }, { iteration: 2 }])).toEqual(["Iteration 1", "Iteration 2"]);
  expect(passLabels([{ iteration: 1 }, { iteration: 2 }, { iteration: 2 }])).toEqual(["Pass 1 · iteration 1", "Pass 2 · iteration 2", "Pass 3 · iteration 2"]);
});

describe("shownPass", () => {
  const pass = (iteration: number, attempt = 1): StepInputView => ({ iteration, attempt, fields: [{ name: "prompt", text: `${attempt}.${iteration}` }] });
  const [p1, p2, p3] = [pass(1), pass(2), pass(3)];

  test("without a pick, or after picking the latest, it follows the latest pass", () => {
    expect(shownPass([], null, 1)).toBe(-1);
    expect(shownPass([p1, p2], null, 1)).toBe(1);
    const latest = pickPass([p1, p2], 1, 1);
    expect(shownPass([p1, p2, p3], latest, 1)).toBe(2);
  });

  test("a pick of an earlier pass stays while new passes arrive", () => {
    const picked = pickPass([p1, p2], 0, 1);
    expect(shownPass([p1, p2], picked, 1)).toBe(0);
    expect(shownPass([p1, p2, p3], picked, 1)).toBe(0);
  });

  test("a retry ends a pick, whether it drops the old passes at once or when the step runs again", () => {
    const picked = pickPass([p1, p2], 0, 1);
    expect(shownPass([pass(1, 2), pass(2, 2)], picked, 2)).toBe(1);
    // A step before the resume point still lists its old passes.
    expect(shownPass([p1, p2], picked, 2)).toBe(1);
    // Picked there after the retry: ends when the new attempt's passes replace them.
    const kept = pickPass([p1, p2], 0, 2);
    expect(shownPass([p1, p2], kept, 2)).toBe(0);
    expect(shownPass([pass(2, 2), pass(3, 2)], kept, 2)).toBe(1);
  });
});

test("formatTimeout and templateReason", () => {
  expect([0, 45, 3661].map(formatTimeout)).toEqual(["none", "45s", "1h 1m 1s"]);
  expect(templateReason("pending", true)).toContain("not started");
  expect(templateReason("skipped", true)).toContain("never sent");
  expect(templateReason("succeeded", true)).toContain("not reported");
  // The REST status is there before the event history: nothing is known about a report yet.
  expect(templateReason("succeeded", false)).toContain("still loading");
  expect(templateReason("running", false)).toContain("still loading");
  expect(templateReason("pending", false)).toContain("not started");
});
