import { describe, expect, test } from "bun:test";
import { ASSISTANT_PAGE_MAX, AssistantPage, AssignedRun, FlowDefinition, materializeFlow, validateFlow, validateRunDefinition } from "../src";

const definition = {
  name: "Assistant",
  workspace: { kind: "empty" },
  harness: { id: "omp", model: "m" },
  steps: [{ id: "assistant", name: "Assistant", kind: "prompt", prompt: "help", timeoutSec: 0 }],
};

describe("empty workspace", () => {
  test("a run definition may have it, a flow never", () => {
    expect(validateRunDefinition(definition)).toMatchObject({ ok: true, flow: { workspace: { kind: "empty" } } });
    expect(AssignedRun.safeParse({ runId: "r", trust: "owner", definition, inputs: {} }).success).toBe(true);
    expect(validateFlow(definition).ok).toBe(false);
    expect(FlowDefinition.safeParse(definition).success).toBe(false);
    expect(materializeFlow(definition as unknown as FlowDefinition, {}).ok).toBe(false);
  });

  test("steps that need a repository, and bindings, are refused with it", () => {
    const push = { id: "push", name: "Push", kind: "git_push" };
    expect(validateRunDefinition({ ...definition, steps: [...definition.steps, push] }).ok).toBe(false);
    expect(validateRunDefinition({ ...definition, bindings: { "harness.model": "model" } }).ok).toBe(false);
  });

  test("other definitions are validated as flows", () => {
    expect(validateRunDefinition({ ...definition, workspace: { kind: "local_path", path: "relative" } }).ok).toBe(false);
    expect(validateRunDefinition({ ...definition, workspace: { kind: "local_path", path: "/src" } }).ok).toBe(true);
  });
});

test("the page context is a short path on one line", () => {
  for (const page of ["/", "/runs/01ABC?tab=log#x"]) expect(AssistantPage.safeParse(page).success).toBe(true);
  for (const page of ["", "runs", "https://x.test/", "/a\nb", "/a\u2028b", `/${"a".repeat(ASSISTANT_PAGE_MAX)}`]) expect(AssistantPage.safeParse(page).success).toBe(false);
});
