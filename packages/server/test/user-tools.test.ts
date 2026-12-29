import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { integrationBranch, type RunEvent, type ServerMessage, type TaskMessage } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { api } from "../../web/src/api";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { EXCLUDED_WEB_METHODS, runUserTool, USER_TOOLS, userToolJsonSchema, type UserToolContext } from "../src/user-tools";
import { bounded, CUT_MARK, type Json, RESULT_MAX, textOf, toJson, valueAt, versionOf } from "../src/user-tools/bounded";
import { addRun, addRunner, addTask, caps, connectRunner, FakeLink, flowDef, OVERSIZED_GUIDANCE_COUNT, testDeps } from "./helpers";

const USER = { id: "1001", login: "octocat" };
const SETTINGS = { repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }], managerModels: { model: "m" } };

/** Results are JSON of any shape. */
type Any = any;

function setup(opts: Parameters<typeof testDeps>[0] = {}, user: UserToolContext["user"] = USER) {
  const deps = testDeps(opts);
  const ctx: UserToolContext = { deps, user };
  const call = (name: string, args?: unknown) => runUserTool(ctx, name, args);
  /** The result of a call that must succeed. */
  const ok = async (name: string, args?: unknown): Promise<Any> => {
    const out = await call(name, args);
    if (!out.ok) throw new Error(`${name}: ${out.error}`);
    expect(out.text.length).toBeLessThanOrEqual(RESULT_MAX);
    return JSON.parse(out.text);
  };
  /** The error of a call that must fail. */
  const fails = async (name: string, args?: unknown): Promise<string> => {
    const out = await call(name, args);
    if (out.ok) throw new Error(`${name} succeeded: ${out.text.slice(0, 200)}`);
    return out.error;
  };
  return { deps, call, ok, fails };
}
type Setup = ReturnType<typeof setup>;

interface Marker {
  /** What is shown before the marker. */
  shown: string;
  args: { source: string; pointer: string; offset: number; version: string };
}

function parseMarker(text: string): Marker | null {
  const at = text.lastIndexOf(CUT_MARK);
  if (at === -1) return null;
  const m = /read_text (\{.*\})\]\]$/s.exec(text.slice(at));
  if (!m) throw new Error(`unreadable marker: ${text.slice(at)}`);
  return { shown: text.slice(0, at), args: JSON.parse(m[1]!) };
}

/** Every cut marker in a result. */
function markers(value: unknown): Marker[] {
  if (typeof value === "string") return [parseMarker(value)].filter((m) => m !== null);
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(markers);
}

/** Everything `read_text` returns from the marker on. */
async function readRest(ok: Setup["ok"], { args }: Marker): Promise<string> {
  let text = "";
  for (let offset: number | undefined = args.offset; offset !== undefined; ) {
    const part = await ok("read_text", { ...args, offset });
    text += part.text;
    offset = part.more ? part.next.offset : undefined;
  }
  return text;
}

function addEvent(deps: AppDeps, runId: string, seq: number, type: RunEvent["type"], payload: unknown, stepId?: string): void {
  deps.db
    .insert(schema.runEvents)
    .values({ runId, seq, ts: seq, type, payload, ...(stepId === undefined ? {} : { stepId }) })
    .run();
}

function setStep(deps: AppDeps, runId: string, set: Partial<typeof schema.runSteps.$inferInsert>): void {
  deps.db.update(schema.runSteps).set(set).where(eq(schema.runSteps.runId, runId)).run();
}

/** Resolves with the next `rpc.call` the server sends over `link`. */
function nextRpc(link: FakeLink): Promise<Extract<ServerMessage, { t: "rpc.call" }>> {
  const { promise, resolve } = Promise.withResolvers<Extract<ServerMessage, { t: "rpc.call" }>>();
  const send = link.send.bind(link);
  link.send = (msg) => {
    send(msg);
    if (msg.t === "rpc.call") {
      link.send = send;
      resolve(msg);
    }
  };
  return promise;
}

describe("registry", () => {
  test("every method of the web api has a tool or a listed exclusion, and nothing else is listed", () => {
    const covered = [...USER_TOOLS.flatMap((t) => t.webMethods), ...Object.keys(EXCLUDED_WEB_METHODS)];
    expect(covered.toSorted()).toEqual(Object.keys(api).toSorted());
    expect(Object.values(EXCLUDED_WEB_METHODS).every((reason) => reason.length > 10)).toBe(true);
    expect(USER_TOOLS.filter((t) => t.webMethods.length === 0).map((t) => t.name)).toEqual(["validate_flow", "read_text"]);
  });

  test("names are unique, and hints mark the destructive tools", () => {
    const names = USER_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(USER_TOOLS.filter((t) => t.destructive).map((t) => t.name).toSorted()).toEqual([
      "cancel_run",
      "delete_flow",
      "delete_model_profile",
      "delete_runner",
      "respond_intervention",
      "retry_run",
      "set_model_guidance",
      "update_flow",
      "update_model_profile",
      "update_task",
    ]);
    expect(USER_TOOLS.filter((t) => t.readOnly && t.destructive)).toEqual([]);
  });

  test("every tool has a closed JSON Schema without unresolved references; only create_flow has the flow schema", () => {
    const sizes: Record<string, number> = {};
    for (const tool of USER_TOOLS) {
      const root = userToolJsonSchema(tool) as Any;
      expect([tool.name, root.type, root.additionalProperties]).toEqual([tool.name, "object", false]);
      const visit = (node: Any) => {
        if (node === null || typeof node !== "object") return;
        if (typeof node.$ref === "string") {
          expect(node.$ref).toStartWith("#");
          expect(valueAt(toJson(root), node.$ref.slice(1))).toBeDefined();
        }
        Object.values(node).forEach(visit);
      };
      visit(root);
      for (const [name, property] of Object.entries<Any>(root.properties)) {
        expect([tool.name, name, typeof property.description]).toEqual([tool.name, name, "string"]);
      }
      sizes[tool.name] = JSON.stringify(root).length;
    }
    expect(sizes.create_flow).toBeGreaterThan(10_000);
    expect(sizes.update_flow).toBeLessThan(1_000);
    expect(sizes.validate_flow).toBeLessThan(1_000);
  });

  test("neither Hono nor MCP is in the module graph", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const seen = new Set<string>();
    const packages = new Set<string>();
    const queue = [join(import.meta.dir, "../src/user-tools/index.ts")];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file)) continue;
      seen.add(file);
      for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
        if (path.startsWith(".") || path.startsWith("@orch/")) queue.push(Bun.resolveSync(path, dirname(file)));
        else packages.add(path);
      }
    }
    expect([...packages].filter((p) => /hono|mcp|modelcontextprotocol/i.test(p))).toEqual([]);
    // The walk did follow the graph.
    expect([...packages]).toContain("drizzle-orm");
    expect(seen).toContain(join(import.meta.dir, "../src/run-ops.ts"));
  });
});

describe("arguments", () => {
  test("unknown arguments are refused, at the top and nested ones the schemas would drop", async () => {
    const { ok, fails } = setup();
    expect(await fails("list_flows", { nope: 1 })).toContain("nope");
    expect(await fails("get_current_user", { user: "me" })).toContain("user");
    expect(await fails("get_run", {})).toStartWith("runId: ");
    expect(await fails("get_run", "x")).not.toBe("");
    expect(await fails("missing_tool")).toBe('Unknown tool "missing_tool"');
    expect(await fails("constructor")).toContain("Unknown tool");

    const typo = { ...flowDef(), sandbox: { memoryMB: 1 } };
    const { flow } = { flow: await ok("create_flow", { definition: flowDef() }) };
    for (const [name, args] of [["create_flow", {}], ["update_flow", { flowId: flow.id }]] as const) {
      expect(await fails(name, { ...args, definition: typo })).toContain("sandbox.memoryMB: unknown field");
    }
    expect(await ok("validate_flow", { definition: typo })).toEqual({ valid: false, errors: ["sandbox.memoryMB: unknown field"] });
    const settings = { ...SETTINGS, repos: [{ github: "acme/app", localpath: "/x" }] };
    expect(await fails("create_task", { title: "t", message: "m", settings })).toContain("settings.repos.0.localpath: unknown field");

    // Fields of another union branch are stripped by that branch, so they must still be reported.
    const crossBranch = {
      ...flowDef(),
      inputs: [{ key: "note", label: "Note", type: "text", options: [{ value: "a" }] }],
      workspace: { kind: "local_path", path: "/Users/me/Documents/repo", repo: "acme/app" },
      steps: [{ id: "impl", name: "Implement", kind: "prompt", prompt: "do it", command: "review" }],
    };
    for (const field of ["inputs.0.options", "workspace.repo", "steps.0.command"]) {
      expect(await fails("create_flow", { definition: crossBranch })).toContain(`${field}: unknown field`);
      expect(await fails("update_flow", { flowId: flow.id, definition: crossBranch })).toContain(`${field}: unknown field`);
    }
    const validated = await ok("validate_flow", { definition: crossBranch });
    expect(validated).toEqual({
      valid: false,
      errors: ["inputs.0.options: unknown field", "workspace.repo: unknown field", "steps.0.command: unknown field"],
    });
  });

  test("refinements survive the strict schemas", async () => {
    const { deps, ok, fails } = setup();
    const flow = await ok("create_flow", { definition: flowDef() });
    expect(await fails("start_run", { flowId: flow.id, name: "x", autoName: true })).toBe("name: Pass either name or autoName, not both");
    expect(await fails("start_run", { flowId: flow.id, bogus: 1 })).toContain("bogus");
    expect((await ok("start_run", { flowId: flow.id, name: "x" })).name).toBe("x");

    const taskId = addTask(deps);
    expect(await fails("post_task_message", { taskId })).toContain("write a message or pick a choice");
    expect(await fails("post_task_message", { taskId, choice: "yes" })).toContain("choice and answerTo go together");
    const answer = { runId: "r", requestId: "q", stepId: "s", action: "message" };
    expect(await fails("respond_intervention", answer)).toContain("pick a session and write a message");
    expect(await fails("create_task", { title: "t", message: "m", settings: { ...SETTINGS, managerModels: { model: "m", modelRoles: { smol: "x" } } } })).toContain(
      "set smolModel instead",
    );
    expect(await fails("set_run_models", { runId: "r", model: "m", modelRoles: { default: "x" } })).toContain("set model instead");
  });

  test("cut markers are refused in definitions, settings, models and run inputs, as values and as keys", async () => {
    const { deps, ok, fails } = setup();
    const prompt = `do it ${CUT_MARK}: 5 of 10 characters left out`;
    const cut = { ...flowDef(), steps: [{ id: "a", name: "A", kind: "prompt", prompt }] };
    const flow = await ok("create_flow", { definition: flowDef() });
    const before = await ok("get_flow", { flowId: flow.id });
    for (const args of [{ definition: cut }, { definition: { ...flowDef(), [`${CUT_MARK}]]`]: "x" } }]) {
      expect(await fails("create_flow", args)).toContain("definition: contains a cut marker");
      expect(await fails("validate_flow", args)).toContain("cut marker");
      expect(await fails("update_flow", { flowId: flow.id, ...args })).toContain("cut marker");
    }
    // A whole object replaced by its cut text.
    expect(await fails("create_flow", { definition: { ...flowDef(), harness: prompt } })).toContain("cut marker");
    expect(await ok("get_flow", { flowId: flow.id })).toEqual(before);
    const settings = { ...SETTINGS, managerModels: { model: prompt } };
    expect(await fails("create_task", { title: "t", message: "m", settings })).toContain("settings: contains a cut marker");
    const taskId = addTask(deps);
    expect(await fails("update_task", { taskId, settings })).toContain("settings: contains a cut marker");
    expect(await fails("set_run_models", { runId: addRun(deps), model: prompt })).toContain("model: contains a cut marker");
    expect(await fails("start_run", { flowId: flow.id, inputs: { task: prompt } })).toContain("inputs: contains a cut marker");
    expect(deps.db.select().from(schema.tasks).all()).toHaveLength(1);
  });
});

describe("model profiles", () => {
  const RULES = { implementation: "p/impl", review: null, light: "p/light", pool: ["p/a", "p/b"] };

  test("the tools act on the caller's profiles, and taskModels fits a new and an existing task", async () => {
    const { deps, ok, fails } = setup();
    const first = await ok("create_model_profile", { name: "First", managerModel: "p/m", ...RULES });
    expect(first).toMatchObject({ isDefault: true, taskModels: { managerModels: { model: "p/m", smolModel: "p/light" } } });
    const second = await ok("create_model_profile", { name: "Second", managerModel: "p/n", ...RULES, pool: null });
    expect((await ok("set_default_model_profile", { profileId: second.id })).isDefault).toBe(true);
    const listed = await ok("list_model_profiles");
    expect(listed.profiles.map((p: Any) => [p.name, p.isDefault])).toEqual([["First", false], ["Second", true]]);

    const created = await ok("create_task", { title: "t", message: "m", settings: { repos: SETTINGS.repos, ...first.taskModels } });
    expect(created.settings.modelPolicy).toEqual({ profile: { id: first.id, name: "First" }, ...RULES });
    const updated = await ok("update_task", { taskId: created.id, models: second.taskModels });
    expect(updated.settings).toEqual({ ...created.settings, ...second.taskModels });

    expect((await ok("update_model_profile", { profileId: first.id, name: "Renamed", managerModel: "p/m", ...RULES })).name).toBe("Renamed");
    expect(await ok("delete_model_profile", { profileId: second.id })).toEqual({ ok: true });
    expect((await ok("list_model_profiles")).profiles).toMatchObject([{ name: "Renamed", isDefault: true }]);

    const other = (name: string, args: unknown) => runUserTool({ deps, user: { id: "2", login: "bob" } }, name, args);
    expect(await other("list_model_profiles", {})).toEqual({ ok: true, text: JSON.stringify({ profiles: [], more: false }) });
    for (const name of ["delete_model_profile", "set_default_model_profile"]) {
      expect(await other(name, { profileId: first.id })).toEqual({ ok: false, error: "Model profile not found" });
    }
    expect(await fails("create_model_profile", { name: "x", managerModel: "p/m", ...RULES, pool: [] })).toContain("pool: ");
    expect(await fails("create_model_profile", { name: "x", managerModel: "p/m", ...RULES, light: `${CUT_MARK}` })).toContain("light: contains a cut marker");
    expect(await fails("update_task", { taskId: created.id, models: { managerModels: { model: CUT_MARK } } })).toContain("models: contains a cut marker");
  });

  test("update_task switches a live manager over job.setModels and reports its refusals", async () => {
    const { deps, ok, fails } = setup();
    const link = connectRunner(deps, "runner1", caps());
    const taskId = addTask(deps);
    const managerRunId = addRun(deps, { taskId, role: "manager", status: "running", runnerId: "runner1" });
    const next = await ok("create_model_profile", { name: "Next", managerModel: "p/new", ...RULES });
    const later = await ok("create_model_profile", { name: "Later", managerModel: "p/later", ...RULES });
    const before = deps.tasks.get(taskId)!.settings;
    const switchedHarness = { id: "omp", ...next.taskModels.managerModels };

    const sent = nextRpc(link);
    const pending = ok("update_task", { taskId, models: next.taskModels });
    const rpc = await sent;
    expect(rpc).toMatchObject({ method: "job.setModels", params: { runId: managerRunId, models: next.taskModels.managerModels } });
    expect(deps.tasks.get(taskId)!.settings).toEqual(before);
    deps.hub.resolveRpc("runner1", rpc.rpcId, { ok: true, result: { applied: "restart" } });
    const updated = await pending;
    expect(updated.settings).toEqual({ ...before, ...next.taskModels });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(switchedHarness);

    const sentRefused = nextRpc(link);
    const refused = fails("update_task", { taskId, models: later.taskModels });
    const rpc2 = await sentRefused;
    expect(rpc2.method).toBe("job.setModels");
    deps.hub.resolveRpc("runner1", rpc2.rpcId, { ok: false, error: "no such run" });
    expect(await refused).toBe("Runner did not switch models: no such run");
    expect(deps.tasks.get(taskId)!.settings).toEqual(updated.settings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(switchedHarness);

    deps.hub.detachRunner("runner1", link);
    expect(await fails("update_task", { taskId, models: later.taskModels })).toBe("Runner offline");
    expect(deps.tasks.get(taskId)!.settings).toEqual(updated.settings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(switchedHarness);
  });

  test("role pools are copied into taskModels, global guidance attaches to them, and profiles reject per-profile guidance", async () => {
    const { deps, ok, fails } = setup();
    const profile = await ok("create_model_profile", {
      name: "Guided",
      managerModel: "p/m",
      implementation: null,
      review: null,
      light: null,
      pool: ["p/shared"],
      implementationPool: ["p/i1", "p/i2"],
      reviewPool: null,
      lightPool: ["p/l1"],
    });
    expect(profile.taskModels).toEqual({
      managerModels: { model: "p/m" },
      modelPolicy: {
        profile: { id: profile.id, name: "Guided" },
        implementation: null,
        review: null,
        light: null,
        pool: ["p/shared"],
        implementationPool: ["p/i1", "p/i2"],
        reviewPool: null,
        lightPool: ["p/l1"],
      },
    });
    const base = { name: "x", managerModel: "p/m", ...RULES };
    for (const [field, extra] of [
      ["implementationPool", { implementationPool: [CUT_MARK] }],
      ["reviewPool", { reviewPool: [CUT_MARK] }],
      ["lightPool", { lightPool: [CUT_MARK] }],
    ] as const) {
      expect(await fails("create_model_profile", { ...base, ...extra })).toContain(`${field}: contains a cut marker`);
      expect(await fails("update_model_profile", { profileId: profile.id, ...base, ...extra })).toContain(`${field}: contains a cut marker`);
    }
    expect(await fails("create_model_profile", { ...base, reviewPool: [] })).toContain("reviewPool: ");
    expect(await fails("create_model_profile", { ...base, modelGuidance: [] })).toContain("modelGuidance");
    expect(await fails("update_model_profile", { profileId: profile.id, ...base, modelGuidance: [] })).toContain("modelGuidance");

    expect(await ok("get_model_guidance")).toEqual({ guidance: [] });
    const noGuidanceOverBound = Array.from({ length: 51 }, (_, i) => ({ model: `p/no-global${i}`, speed: "fast" }));
    expect(
      await fails("create_task", {
        title: "no global guidance",
        message: "m",
        settings: {
          ...SETTINGS,
          modelPolicy: { implementation: null, review: null, light: null, pool: null, modelGuidance: noGuidanceOverBound },
        },
      }),
    ).toContain("at most 50 entries");
    const saved = await ok("set_model_guidance", {
      guidance: [
        { model: " p/i1 ", speed: " fast ", capability: " strong ", bestUse: " small edits " },
        { model: "p/a", speed: "", capability: " strong " },
      ],
    });
    expect(saved).toEqual({
      guidance: [
        { model: "p/i1", speed: "fast", capability: "strong", bestUse: "small edits" },
        { model: "p/a", capability: "strong" },
      ],
    });
    expect(await ok("get_model_guidance")).toEqual(saved);
    expect((await ok("list_model_profiles")).profiles[0].taskModels.modelPolicy).not.toHaveProperty("modelGuidance");

    const created = await ok("create_task", {
      title: "t",
      message: "m",
      settings: { repos: SETTINGS.repos, ...(await ok("list_model_profiles")).profiles[0].taskModels },
    });
    expect(created.settings.modelPolicy.modelGuidance).toEqual(saved.guidance);
    const second = await ok("create_model_profile", { ...base, name: "Second" });
    const updated = await ok("update_task", { taskId: created.id, models: second.taskModels });
    expect(updated.settings.modelPolicy.modelGuidance).toEqual(saved.guidance);

    // Validation and bounds stay on the global replace; legacy task snapshots with guidance remain readable.
    expect(await fails("set_model_guidance", { guidance: [{ model: "p/a", speed: CUT_MARK }] })).toContain("guidance: contains a cut marker");
    expect(await fails("set_model_guidance", { guidance: [{ model: "p/a", speed: "fast", typo: "x" }] })).toContain("typo");
    expect(await fails("set_model_guidance", { guidance: [{ model: "p/a" }] })).toContain("at least one");
    expect(await fails("set_model_guidance", { guidance: [{ model: "p/a", speed: "a\nb" }] })).toContain("single line");
    const legacy = await ok("create_task", {
      title: "legacy",
      message: "m",
      settings: {
        repos: SETTINGS.repos,
        managerModels: { model: "p/m" },
        modelPolicy: {
          implementation: null,
          review: null,
          light: null,
          pool: null,
          modelGuidance: [{ model: "p/a", speed: "", capability: "strong" }],
        },
      },
    });
    expect(legacy.settings.modelPolicy.modelGuidance).toEqual([{ model: "p/a", capability: "strong" }]);

    const other = runUserTool({ deps, user: { id: "2", login: "bob" } }, "get_model_guidance", {});
    expect(await other).toEqual({ ok: true, text: JSON.stringify({ guidance: [] }) });

    const callAs = async (user: UserToolContext["user"], name: string, args: unknown) => {
      const out = await runUserTool({ deps, user }, name, args);
      if (!out.ok) throw new Error(`${name}: ${out.error}`);
      return JSON.parse(out.text);
    };
    const bobGuidance = [{ model: "p/b", capability: "bob only" }];
    const ownerlessGuidance = [{ model: "p/n", bestUse: "no login" }];
    expect(await callAs({ id: "2", login: "bob" }, "set_model_guidance", { guidance: bobGuidance })).toEqual({ guidance: bobGuidance });
    expect(await callAs(null, "set_model_guidance", { guidance: ownerlessGuidance })).toEqual({ guidance: ownerlessGuidance });
    expect(await ok("get_model_guidance")).toEqual(saved);
    expect(await callAs({ id: "2", login: "bob" }, "get_model_guidance", {})).toEqual({ guidance: bobGuidance });
    expect(await callAs(null, "get_model_guidance", {})).toEqual({ guidance: ownerlessGuidance });

    const overBound = Array.from({ length: 51 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" }));
    const oversized = Array.from({ length: OVERSIZED_GUIDANCE_COUNT + 1 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" }));
    const malformedOverBound = Array.from({ length: 51 }, () => ({ model: "", speed: "bad\nline" }));
    for (const modelGuidance of [overBound, oversized, malformedOverBound]) {
      const policy = { implementation: null, review: null, light: null, pool: null, modelGuidance };
      expect(
        await fails("create_task", {
          title: "too much guidance",
          message: "m",
          settings: { ...SETTINGS, modelPolicy: policy },
        }),
      ).toContain("at most 50 entries");
      expect(
        await fails("update_task", {
          taskId: created.id,
          models: { managerModels: { model: "p/m" }, modelPolicy: policy },
        }),
      ).toContain("at most 50 entries");
    }
  });

  test("global guidance edits reach later snapshots but leave existing task policies unchanged", async () => {
    const { deps, ok } = setup();
    await ok("create_model_profile", { name: "First", managerModel: "p/m", ...RULES });
    const guidanceA = [{ model: "p/a", speed: "fast" }];
    const guidanceB = [{ model: "p/b", capability: "strong" }];
    await ok("set_model_guidance", { guidance: guidanceA });
    const firstProfile = (await ok("list_model_profiles")).profiles[0];
    const first = await ok("create_task", {
      title: "first",
      message: "m",
      settings: { repos: SETTINGS.repos, ...firstProfile.taskModels },
    });
    expect(first.settings.modelPolicy.modelGuidance).toEqual(guidanceA);

    const secondProfile = await ok("create_model_profile", { name: "Second", managerModel: "p/n", ...RULES });
    await ok("set_model_guidance", { guidance: guidanceB });
    expect((await ok("get_task", { taskId: first.id })).task.settings.modelPolicy.modelGuidance).toEqual(guidanceA);

    const latest = (await ok("list_model_profiles")).profiles.find((p: Any) => p.id === secondProfile.id);
    expect(latest.taskModels.modelPolicy).not.toHaveProperty("modelGuidance");
    const second = await ok("create_task", {
      title: "second",
      message: "m",
      settings: { repos: SETTINGS.repos, ...latest.taskModels },
    });
    expect(second.settings.modelPolicy.modelGuidance).toEqual(guidanceB);
    const switched = await ok("update_task", { taskId: first.id, models: latest.taskModels });
    expect(switched.settings.modelPolicy.modelGuidance).toEqual(guidanceB);
    expect(deps.tasks.list(false)).toHaveLength(2);
  });

  test("stale or bare profile-shaped policies get the current global guidance", async () => {
    const { deps, ok } = setup();
    await ok("create_model_profile", { name: "Daily", managerModel: "p/m", ...RULES });
    const oldGuidance = [{ model: "p/old", speed: "fast" }];
    const currentGuidance = [{ model: "p/current", capability: "strong" }];
    await ok("set_model_guidance", { guidance: oldGuidance });
    const listed = (await ok("list_model_profiles")).profiles[0];
    const first = await ok("create_task", {
      title: "first",
      message: "m",
      settings: { repos: SETTINGS.repos, ...listed.taskModels },
    });
    expect(first.settings.modelPolicy.modelGuidance).toEqual(oldGuidance);

    await ok("set_model_guidance", { guidance: currentGuidance });
    const stale = await ok("create_task", {
      title: "stale",
      message: "m",
      settings: { repos: SETTINGS.repos, ...listed.taskModels },
    });
    expect(stale.settings.modelPolicy.modelGuidance).toEqual(currentGuidance);

    const bare = {
      managerModels: listed.taskModels.managerModels,
      modelPolicy: { profile: listed.taskModels.modelPolicy.profile, implementation: null, review: null, light: null, pool: null },
    };
    const bareTask = await ok("create_task", {
      title: "bare",
      message: "m",
      settings: { repos: SETTINGS.repos, ...bare },
    });
    expect(bareTask.settings.modelPolicy.modelGuidance).toEqual(currentGuidance);
    expect((await ok("get_task", { taskId: first.id })).task.settings.modelPolicy.modelGuidance).toEqual(oldGuidance);
    const switched = await ok("update_task", { taskId: first.id, models: bare });
    expect(switched.settings.modelPolicy.modelGuidance).toEqual(currentGuidance);
    expect(deps.tasks.list(false)).toHaveLength(3);
  });

  test("a long profile is cut, and only its owner reads the rest", async () => {
    const { deps, ok } = setup();
    const pool = Array.from({ length: 200 }, (_, i) => `provider/model-with-a-long-name-${i}`);
    const profile = await ok("create_model_profile", { name: "Long", managerModel: "p/m", ...RULES, pool });
    const marker = markers(profile.pool)[0]!;
    expect(marker.args.source).toBe(`model-profiles/${profile.id}`);
    expect(await readRest(ok, marker)).toContain("model-with-a-long-name-199");
    const other = await runUserTool({ deps, user: null }, "read_text", marker.args);
    expect(other).toMatchObject({ ok: false, error: expect.stringContaining("There is no such value") });
  });
});

describe("bounded results", () => {
  const LONG = "🙂 line\n\"quoted\" \\ \u0000".repeat(8_000);

  /** Joins what a cut value shows with what its marker leaves out. */
  function whole(source: Json, marker: Marker): string {
    const text = textOf(valueAt(source, marker.args.pointer)!);
    expect(marker.args.version).toBe(versionOf(text));
    return text;
  }

  test("any value fits its room, and every marker names exactly the rest", () => {
    let deep: Json = "x".repeat(5_000);
    for (let i = 0; i < 3_000; i++) deep = i % 2 ? [deep] : { "a/b~c": deep };
    const cases: Record<string, Json> = {
      text: LONG,
      loneSurrogates: "\ud83d\ud83d\ude00\ude00x".repeat(5_000),
      manyItems: Array.from({ length: 60_000 }, (_, i) => i),
      longItems: Array.from({ length: 30 }, (_, i) => ({ i, text: LONG.slice(i, 9_000) })),
      manyKeys: Object.fromEntries(Array.from({ length: 20_000 }, (_, i) => [`key ${i}`, i])),
      longKeys: { short: 1, ["k".repeat(80_000)]: "v", last: LONG },
      longKeyLargeValue: { ["k".repeat(1_000)]: LONG },
      markerKeys: { [`${CUT_MARK}]]`]: 1, ...Object.fromEntries(Array.from({ length: 9_000 }, (_, i) => [`k${i}`, "v"])) },
      deep,
      mixed: { id: "r1", steps: [{ id: "a", output: LONG }, { id: "b", output: "short" }], deep, note: "kept" },
    };
    for (const [name, value] of Object.entries(cases)) {
      for (const room of [600, 4_000, RESULT_MAX]) {
        const out = bounded(value, { source: "runs/01JRUN", pointer: "" }, room);
        expect([name, room, JSON.stringify(out).length <= room]).toEqual([name, room, true]);
        const found = markers(out);
        if (JSON.stringify(value).length > room) expect(found.length).toBeGreaterThan(0);
        else expect(out).toEqual(value);
        for (const m of found) {
          const text = whole(value, m);
          if (m.shown !== "") expect(m.shown).toBe(text.slice(0, m.args.offset));
          // Never between the halves of a surrogate pair.
          expect(/[\ud800-\udbff]$/.test(text.slice(0, m.args.offset)) && /^[\udc00-\udfff]/.test(text.slice(m.args.offset))).toBe(false);
        }
      }
    }
    const items = bounded(cases.manyItems!, { source: "s", pointer: "" }, 4_000) as Json[];
    const { args } = parseMarker(items.at(-1) as string)!;
    const kept = items.slice(0, -1);
    // What is shown and what is left out are the whole list, without overlap.
    expect([...kept, ...(JSON.parse(`[${JSON.stringify(cases.manyItems).slice(args.offset)}`) as Json[])]).toEqual(cases.manyItems as Json[]);
    const mixed = bounded(cases.mixed!, { source: "s", pointer: "" }, 4_000) as Any;
    expect([mixed.id, mixed.note, mixed.steps[1].output]).toEqual(["r1", "kept", "short"]);
  });

  test("read_text returns the exact rest of step outputs, submitted fields and events", async () => {
    const { deps, ok } = setup();
    const runId = addRun(deps, { status: "failed", error: LONG });
    const structured = { [LONG.slice(0, 3_000)]: LONG, list: Array.from({ length: 30_000 }, (_, i) => `item ${i}`) };
    setStep(deps, runId, { status: "failed", output: LONG, structured });
    addEvent(deps, runId, 1, "sandbox.log", { stream: "stdout", text: LONG });
    const detail = await ok("get_run", { runId });
    expect(detail.run.status).toBe("failed");
    const found = markers(detail);
    const output = found.find((m) => m.args.pointer === "/steps/0/output")!;
    expect(output.shown.length).toBeGreaterThan(500);
    expect(output.shown + (await readRest(ok, output))).toBe(LONG);
    const fields = found.find((m) => m.args.pointer === "/steps/0/structured")!;
    expect(fields.shown + (await readRest(ok, fields))).toBe(JSON.stringify(structured));

    const { runs } = await ok("list_runs");
    const error = markers(runs[0]).find((m) => m.args.pointer === "/run/error")!;
    expect(error.shown + (await readRest(ok, error))).toBe(LONG);
    const { events } = await ok("list_run_events", { runId });
    const log = markers(events)[0]!;
    expect(log.shown + (await readRest(ok, log))).toBe(LONG);
  });

  test("read_text refuses a value that changed or is gone, and an offset past the end", async () => {
    const { deps, ok, fails } = setup();
    const runId = addRun(deps);
    setStep(deps, runId, { output: LONG });
    const [marker] = markers(await ok("get_run", { runId }));
    expect(await fails("read_text", { ...marker!.args, offset: LONG.length + 1 })).toContain("offset");
    // Another field changing does not matter.
    deps.db.update(schema.runs).set({ status: "running" }).where(eq(schema.runs.id, runId)).run();
    await ok("read_text", marker!.args);
    setStep(deps, runId, { output: `${LONG}.` });
    expect(await fails("read_text", marker!.args)).toContain("changed");
    setStep(deps, runId, { output: null });
    expect(await fails("read_text", marker!.args)).toContain("changed");
    for (const source of [`runs/none`, "nothing", "%", "", "runs/x/events/y"]) expect(await fails("read_text", { ...marker!.args, source })).not.toContain("Internal");
    for (const pointer of ["/steps/99", "/steps/length", "/constructor", "steps"]) expect(await fails("read_text", { ...marker!.args, pointer })).toContain("no such value");
  });

  test("flows and task messages round trip; a flow read in full can be saved again", async () => {
    const { deps, ok } = setup();
    const prompt = "Ünïcode 🙂 \\ prompt\n".repeat(5_000);
    const flow = await ok("create_flow", { definition: flowDef({ steps: [{ id: "a", name: "A", kind: "prompt", prompt }] }) });
    const shown = await ok("get_flow", { flowId: flow.id });
    const marker = markers(shown).find((m) => m.args.pointer === "/definition/steps/0/prompt")!;
    shown.definition.steps[0].prompt = marker.shown + (await readRest(ok, marker));
    expect(shown.definition.steps[0].prompt).toBe(prompt);
    expect((await ok("update_flow", { flowId: flow.id, definition: shown.definition })).version).toBe(2);

    const taskId = addTask(deps);
    const text = "🙂".repeat(10_000);
    deps.tasks.append({ taskId, role: "manager", text });
    const message = markers(await ok("list_task_messages", { taskId }))[0]!;
    expect(message.shown + (await readRest(ok, message))).toBe(text);
  });
});

describe("lists", () => {
  /** All rows of a paged list, following `next`. */
  async function all(ok: Setup["ok"], name: string, key: string, args: Record<string, unknown> = {}): Promise<{ rows: Any[]; pages: number }> {
    const rows: Any[] = [];
    for (let pages = 1, next: Record<string, unknown> = {}; ; pages++) {
      const out = await ok(name, { ...args, ...next });
      rows.push(...out[key]);
      if (!out.more) {
        expect(out.next).toBeUndefined();
        return { rows, pages };
      }
      next = out.next;
    }
  }

  test("every list pages through all rows once, in order", async () => {
    const { deps, ok, fails } = setup();
    const taskId = addTask(deps, { id: "T" });
    const error = "e".repeat(1_000);
    const runIds = Array.from({ length: 250 }, (_, i) => addRun(deps, { id: `r${String(i).padStart(3, "0")}`, createdAt: 1_000 + (i >> 1), taskId, role: "worker", error }));
    const runs = await all(ok, "list_runs", "runs", { taskId });
    expect(runs.rows.map((r) => r.id)).toEqual(runIds.toReversed());
    expect(runs.pages).toBeGreaterThan(2);
    expect((await all(ok, "list_task_runs", "runs", { taskId })).rows.map((r) => r.id).toSorted()).toEqual(runIds);

    for (let seq = 1; seq <= 1_200; seq++) addEvent(deps, runIds[0]!, seq, "sandbox.log", { stream: "stdout", text: "x" });
    expect((await all(ok, "list_run_events", "events", { runId: runIds[0] })).rows.map((e) => e.seq)).toEqual(Array.from({ length: 1_200 }, (_, i) => i + 1));
    for (let i = 0; i < 40; i++) deps.tasks.append({ taskId, role: "manager", text: `${i} `.repeat(1_000) });
    expect((await all(ok, "list_task_messages", "messages", { taskId })).rows.map((m: TaskMessage) => m.seq)).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));

    for (let i = 0; i < 300; i++) await ok("create_flow", { definition: flowDef({ name: `flow ${i}` }) });
    const flows = await all(ok, "list_flows", "flows");
    expect(new Set(flows.rows.map((f) => f.id)).size).toBe(flows.rows.length);
    expect(flows.rows.filter((f) => f.origin === "user")).toHaveLength(300);
    expect(flows.rows.some((f) => f.id === "builtin:manager" && !("definition" in f))).toBe(true);
    expect(await fails("list_flows", { after: "gone" })).toContain("start again");

    for (let i = 0; i < 150; i++) addTask(deps, { title: `t${i}`, status: i % 2 ? "archived" : "active" });
    expect((await all(ok, "list_tasks", "tasks")).rows).toHaveLength(76);
    expect((await all(ok, "list_tasks", "tasks", { archived: true })).rows).toHaveLength(151);
  });

  test("list_runs takes every filter of the web UI", async () => {
    const { deps, ok, fails } = setup();
    const a = addRun(deps, { flowId: "f1", status: "failed", name: "Fix parser", createdAt: 1 });
    const b = addRun(deps, { flowId: "f2", status: "running", createdAt: 2, taskId: "T", role: "worker", interventionHandler: "manager" });
    const c = addRun(deps, { flowId: "f2", status: "awaiting_approval", createdAt: 3 });
    const ids = async (args: object) => (await ok("list_runs", args)).runs.map((r: Any) => r.id);
    expect(await ids({})).toEqual([c, b, a]);
    expect(await ids({ flowId: "f2" })).toEqual([c, b]);
    expect(await ids({ status: ["failed", "running"] })).toEqual([b, a]);
    expect(await ids({ status: [], q: "" })).toEqual([c, b, a]);
    expect(await ids({ q: "PARSER" })).toEqual([a]);
    expect(await ids({ taskId: "T" })).toEqual([b]);
    expect(await ids({ handler: "manager" })).toEqual([b]);
    expect(await ids({ handler: "user" })).toEqual([c, a]);
    expect(await ids({ before: `2:${b}` })).toEqual([a]);
    expect(await fails("list_runs", { before: "x" })).toContain("before: expected <createdAt>:<id>");
  });
});

describe("runs", () => {
  test("get_run has the open requests with what is needed to answer them; openRequests stays without elicitations", async () => {
    const { deps, ok, fails } = setup();
    const link = connectRunner(deps, "runner1", caps());
    const definition = flowDef({ steps: [{ id: "gate", name: "Gate", kind: "intervention", choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] }] });
    const runId = addRun(deps, { status: "awaiting_input", runnerId: "runner1", definition });
    const permission = (requestId: string) => ({ requestId, toolCall: { title: "bash" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }] });
    addEvent(deps, runId, 1, "acp.elicitation_request", { requestId: "old", message: "?", requestedSchema: {} });
    addEvent(deps, runId, 2, "run.status", { status: "queued" });
    addEvent(deps, runId, 3, "acp.permission_request", permission("p1"), "gate");
    addEvent(deps, runId, 4, "acp.permission_resolved", { requestId: "p1", optionId: "allow" });
    addEvent(deps, runId, 5, "acp.permission_request", permission("p2"), "gate");
    addEvent(deps, runId, 6, "acp.elicitation_request", { requestId: "e1", message: "Name?", requestedSchema: { type: "object" } }, "gate");
    addEvent(deps, runId, 7, "acp.elicitation_request", { requestId: "e2", message: "Age?", requestedSchema: {} }, "gate");
    addEvent(deps, runId, 8, "acp.elicitation_resolved", { requestId: "e1", action: "accept" });
    addEvent(deps, runId, 9, "intervention.request", { requestId: "i1", message: "Go?", sessions: [{ id: "s1", label: "Main", output: "x".repeat(200_000) }], choices: [{ id: "yes", label: "Yes" }] }, "gate");

    const { openRequests } = await ok("get_run", { runId });
    expect(openRequests.permissions).toEqual([{ stepId: "gate", ts: 5, ...permission("p2") }]);
    expect(openRequests.elicitations).toEqual([{ stepId: "gate", ts: 7, requestId: "e2", message: "Age?", requestedSchema: {} }]);
    expect(openRequests.interventions).toMatchObject([{ stepId: "gate", requestId: "i1", message: "Go?", sessions: [{ id: "s1", label: "Main" }], choices: [{ id: "yes", label: "Yes" }] }]);
    expect(deps.manager.openRequests(runId).map((e) => e.payload.requestId)).toEqual(["p2", "i1"]);
    expect(deps.manager.openElicitations(runId).map((e) => e.payload.requestId)).toEqual(["e2"]);

    await ok("respond_permission", { runId, requestId: "p2", optionId: null });
    await ok("respond_elicitation", { runId, requestId: "e2", action: "accept", content: { age: 3 } });
    await ok("respond_intervention", { runId, requestId: "i1", stepId: "gate", action: "continue", choice: "yes" });
    expect(await fails("respond_intervention", { runId, requestId: "i1", stepId: "gate", action: "continue" })).toContain("requires a choice (yes, no)");
    expect(link.sent.slice(-3)).toEqual([
      { t: "permission.respond", runId, requestId: "p2", optionId: null },
      { t: "elicitation.respond", runId, requestId: "e2", action: "accept", content: { age: 3 } },
      { t: "intervention.respond", runId, requestId: "i1", action: "continue", choice: "yes" },
    ]);

    // Nobody can answer the requests of an ended run.
    deps.db.update(schema.runs).set({ status: "cancelled" }).where(eq(schema.runs.id, runId)).run();
    expect((await ok("get_run", { runId })).openRequests).toEqual({ permissions: [], elicitations: [], interventions: [] });
  });

  test("models are stored only after the runner took them", async () => {
    const { deps, call, ok, fails } = setup();
    const link = connectRunner(deps, "runner1", caps());
    const runId = addRun(deps, { status: "running", runnerId: "runner1" });
    const pending = call("set_run_models", { runId, model: "new", modelRoles: { slow: "s" } });
    await Bun.sleep(0);
    const { rpcId, ...sent } = link.of("rpc.call")[0]! as Any;
    expect(sent).toMatchObject({ method: "job.setModels", params: { runId, models: { model: "new", modelRoles: { slow: "s" } } } });
    expect(deps.runs.get(runId)!.definition.harness.model).not.toBe("new");
    deps.hub.resolveRpc("runner1", rpcId, { ok: true, result: { applied: "live" } });
    expect((await pending).ok).toBe(true);
    expect(deps.runs.get(runId)!.definition.harness).toEqual({ id: "omp", model: "new", modelRoles: { slow: "s" } });

    await ok("cancel_run", { runId });
    expect(link.of("job.cancel")).toEqual([{ t: "job.cancel", runId }]);
    expect(await fails("retry_run", { runId })).toContain("only failed or cancelled runs can be retried");
    expect(await fails("cancel_run", { runId: "none" })).toBe("Run not found");
  });

  test("a handler change reaches the manager service", async () => {
    const { deps, ok, fails } = setup();
    const changed = spyOn(deps.manager, "onHandlerChanged");
    const runId = addRun(deps, { taskId: addTask(deps), role: "worker" });
    expect((await ok("set_run_handler", { runId, handler: "user" })).interventionHandler).toBe("user");
    expect(changed.mock.calls).toEqual([[runId, "manager"]]);
    expect(await fails("set_run_handler", { runId: addRun(deps), handler: "user" })).toContain("Only a task's worker runs");
  });
});

describe("flows, tasks and runners", () => {
  test("built-in flows can be read but not changed or started", async () => {
    const { ok, fails } = setup();
    const flowId = "builtin:implement";
    expect(await ok("get_flow", { flowId })).toMatchObject({ id: flowId, origin: "builtin" });
    for (const name of ["delete_flow", "promote_flow", "start_run"]) expect(await fails(name, { flowId })).toContain("Built-in flows cannot be");
    expect(await fails("update_flow", { flowId, definition: {} })).toContain("Built-in flows cannot be changed");
    expect(await fails("get_flow", { flowId: "none" })).toBe("Flow not found");
  });

  test("validate_flow saves nothing and lists the errors", async () => {
    const { deps, ok } = setup();
    expect(await ok("validate_flow", { definition: flowDef() })).toEqual({ valid: true });
    const bad = await ok("validate_flow", { definition: { name: "x" } });
    expect(bad.valid).toBe(false);
    expect(bad.errors.length).toBeGreaterThan(1);
    expect(deps.db.select().from(schema.flows).all()).toEqual([]);
  });

  test("get_task has the open question with its choices and the latest messages", async () => {
    const { deps, ok, fails } = setup();
    const taskId = addTask(deps);
    for (let i = 0; i < 60; i++) deps.tasks.append({ taskId, role: "manager", text: `${i} `.padEnd(1_000, "x") });
    expect((await ok("get_task", { taskId })).openQuestion).toBeNull();
    const question = deps.tasks.append({ taskId, role: "manager", text: "Merge?", choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
    const task = await ok("get_task", { taskId });
    expect(task.openQuestion).toEqual(question);
    expect(task.task.id).toBe(taskId);
    expect(task.earlierMessages).toBe(true);
    const seqs = task.latestMessages.map((m: TaskMessage) => m.seq);
    expect(seqs.at(-1)).toBe(question.seq);
    expect(seqs).toEqual(seqs.toSorted((a: number, b: number) => a - b));
    await ok("post_task_message", { taskId, choice: "yes", answerTo: question.seq });
    expect((await ok("get_task", { taskId })).openQuestion).toBeNull();
    for (const name of ["get_task", "list_task_messages", "list_task_runs"]) expect(await fails(name, { taskId: "none" })).toBe("Task not found");
    expect(await fails("update_task", { taskId: "none", title: "x" })).toBe("Task not found");
    expect((await ok("update_task", { taskId, title: "New", status: "archived" })).title).toBe("New");
    expect(await fails("post_task_message", { taskId, text: "hi" })).toBe("Task is archived");
  });

  test("actions are attributed to the acting user, as in REST", async () => {
    for (const user of [USER, null]) {
      const { deps, ok } = setup({}, user);
      const id = user?.id ?? null;
      expect(await ok("get_current_user")).toEqual({ authMode: "none", user });
      const flow = await ok("create_flow", { definition: flowDef() });
      expect((await ok("start_run", { flowId: flow.id })).createdBy).toBe(id);
      expect((await ok("create_task", { title: "t", message: "m", settings: SETTINGS })).createdBy).toBe(id);
      const { runnerId } = await ok("create_runner_token", { name: "laptop" });
      expect((await ok("list_runners")).runners).toMatchObject([{ id: runnerId, ownerUserId: id }]);
      const log = spyOn(console, "log").mockImplementation(() => {});
      const runId = addRun(deps, { status: "awaiting_approval" });
      await ok("approve_run", { runId });
      expect(log.mock.calls.flat()).toContain(`[runs] run ${runId} approved by ${user?.login ?? "local user"}`);
      log.mockRestore();
    }
  });

  test("a runner token is returned once, and no token, hash or secret otherwise", async () => {
    const { deps, ok, fails } = setup({ config: { gitea: { url: "https://git.test", org: "orch", token: "gitea-secret" } } });
    const { runnerId, token } = await ok("create_runner_token", { name: "laptop", labels: ["mac"] });
    const { tokenHash } = deps.db.select().from(schema.runners).get()!;
    const outputs = [await ok("list_runners"), await ok("get_gitea_info"), await ok("get_catalog"), await ok("get_current_user")];
    expect(outputs[1]).toEqual({ url: "https://git.test", org: "orch" });
    for (const secret of [token, tokenHash, "gitea-secret"]) expect(JSON.stringify(outputs)).not.toContain(secret);
    await ok("delete_runner", { runnerId });
    expect(await fails("delete_runner", { runnerId })).toBe("Runner not found");
  });

  test("list_runner_directory pages through the runner's answer and passes its errors on", async () => {
    const { deps, call, fails } = setup();
    addRunner(deps, "off");
    expect(await fails("list_runner_directory", { runnerId: "off" })).toBe("Runner offline");
    const link = connectRunner(deps, "r1", caps());
    const entries = Array.from({ length: 2_000 }, (_, i) => ({ name: `d${i}`, path: `/repos/d${i}`, isDir: true, isGitRepo: false }));
    const list = async (args: object) => {
      const pending = call("list_runner_directory", { runnerId: "r1", path: "/repos", ...args });
      await Bun.sleep(0);
      deps.hub.resolveRpc("r1", link.of("rpc.call").at(-1)!.rpcId, { ok: true, result: { path: "/repos", entries } });
      const out = await pending;
      if (!out.ok) throw new Error(out.error);
      expect(out.text.length).toBeLessThanOrEqual(RESULT_MAX);
      return JSON.parse(out.text);
    };
    const seen: unknown[] = [];
    for (let next = {}; ; ) {
      const out = await list(next);
      seen.push(...out.entries);
      if (!out.more) break;
      next = out.next;
    }
    expect(seen).toEqual(entries);
  });
});

describe("handoff", () => {
  const taskId = "01JTASKAAAAAAAAAAAAABCDEFG";
  const REPO = "orch/copy-x";
  const upstream = "acme/app";

  function handoffSetup(diff: Uint8Array<ArrayBuffer>, body = "Why") {
    const s = setup({ config: { gitea: { url: "https://git.test", org: "orch", token: "t" } } });
    s.deps.gitea!.getPullDiff = async () => Buffer.from(diff);
    addTask(s.deps, {
      id: taskId,
      copies: {
        [upstream]: { upstream, repo: REPO, status: "ready", attempt: "1", defaultBranch: "main", baseSha: "b".repeat(40), handoff: { title: "Fix", body } },
      },
      integration: { [`gitea:${REPO}`]: { branch: integrationBranch(taskId), finalPr: { number: 7, url: "https://git.test/pulls/7" } } },
    });
    return s;
  }
  const bytes = (text: string) => new TextEncoder().encode(text);

  test("text and patch are exact, however long", async () => {
    const patch = `\ufeffdiff --git a/x b/x\r\n${"+🙂\t\"é\"\n".repeat(15_000)}`;
    const body = "Because 🙂\n".repeat(10_000);
    const { ok } = handoffSetup(bytes(patch), body);
    const out = await ok("get_task_patch", { taskId, upstream });
    expect(out).toMatchObject({ patchFile: "app-aaaabcdefg.patch", bytes: bytes(patch).length });
    const marker = parseMarker(out.patch)!;
    expect(marker.shown + (await readRest(ok, marker))).toBe(patch);
    const text = await ok("get_task_handoff", { taskId, upstream: "ACME/App" });
    expect(text).toMatchObject({ upstream, title: "Fix", branch: "change-aaaabcdefg" });
    const rest = parseMarker(text.body)!;
    expect(rest.shown + (await readRest(ok, rest))).toBe(body);
  });

  test("a patch is refused above 200,000 bytes or when it is not UTF-8, with its size and where to get it", async () => {
    expect((await handoffSetup(bytes("x".repeat(200_000))).ok("get_task_patch", { taskId, upstream })).bytes).toBe(200_000);
    const large = await handoffSetup(bytes("x".repeat(200_001))).fails("get_task_patch", { taskId, upstream });
    // é is two bytes: the limit counts bytes, not characters.
    const wide = await handoffSetup(bytes("é".repeat(100_001))).fails("get_task_patch", { taskId, upstream });
    const binary = await handoffSetup(new Uint8Array([0x2b, 0xff, 0x0a])).fails("get_task_patch", { taskId, upstream });
    for (const [error, size] of [[large, "200001 bytes"], [wide, "200002 bytes"], [binary, "3 bytes"]] as const) {
      expect(error).toContain(size);
      expect(error).toContain('"Take to GitHub" on the task page');
    }
    expect(binary).toContain("not valid UTF-8");
    expect(await handoffSetup(bytes("x")).fails("get_task_patch", { taskId, upstream: "acme/other" })).toBe("The task has no copy of this repository");
  });
});

describe("unexpected errors", () => {
  afterEach(() => {
    spyOn(console, "error").mockRestore();
  });

  test("are logged, and the caller gets a generic message", async () => {
    const { deps, fails } = setup();
    const log = spyOn(console, "error").mockImplementation(() => {});
    const err = new Error("SQLITE_CORRUPT at /secret/path");
    deps.tasks.list = () => {
      throw err;
    };
    expect(await fails("list_tasks")).toBe("Internal error; the server log has the details");
    expect(log.mock.calls).toEqual([["[user-tools] list_tasks failed:", err]]);
  });

  test("arguments no JSON can hold do not make a call throw", async () => {
    const { fails } = setup();
    spyOn(console, "error").mockImplementation(() => {});
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(await fails("create_flow", { definition: circular })).toBe("Internal error; the server log has the details");
  });

  test("errors stay bounded however long the input they quote is", async () => {
    const { fails } = setup();
    expect((await fails("list_flows", { ["k".repeat(100_000)]: 1 })).length).toBeLessThan(11_000);
    expect((await fails("x".repeat(100_000))).length).toBeLessThan(11_000);
  });
});
