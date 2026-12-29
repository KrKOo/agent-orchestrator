import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  taskModelsOf,
  type ModelProfileBody,
  type ServerMessage,
  type TaskRow,
  type TaskSettings,
} from "@orch/protocol";
import { eq } from "drizzle-orm";
import { createApp, createDeps } from "../src/app";
import { parseServerConfig } from "../src/config";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { addRun, addTask, caps, connectRunner, FakeLink, flowDef, testDeps } from "./helpers";

const settings: TaskSettings = {
  repos: [{ host: "github", github: "acme/app", localPath: "/Users/me/Documents/repo" }],
  interventions: "manager",
  merge: "integration",
  autoMergeFinal: false,
  managerModels: { model: "anthropic/claude-sonnet-4-5" },
  allowNetworkModes: ["gateway_only", "allowlist"],
  maxParallelRuns: 3,
};

type Client = (method: string, path: string, body?: unknown) => Promise<{ status: number; json: unknown }>;

function client(deps: AppDeps): Client {
  const app = createApp(deps);
  return async (method, path, body) => {
    const res = await app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
}

const profile = (name: string, over: Partial<ModelProfileBody> = {}): ModelProfileBody & { id: string } => ({
  id: name.toLowerCase(),
  name,
  managerModel: "p/main",
  implementation: "p/impl",
  review: null,
  light: "p/light",
  pool: ["p/a"],
  ...over,
});

function modelsOf(name: string, over: Partial<ModelProfileBody> = {}) {
  return taskModelsOf(profile(name, over));
}

type RpcCall = Extract<ServerMessage, { t: "rpc.call"; method: "job.setModels" }>;

/** Resolves with each `job.setModels` RPC the server sends, in order. */
function rpcCalls(link: FakeLink): () => Promise<RpcCall> {
  const waiting: ((msg: RpcCall) => void)[] = [];
  const queued: RpcCall[] = [];
  const send = link.send.bind(link);
  link.send = (msg) => {
    send(msg);
    if (msg.t === "rpc.call" && msg.method === "job.setModels") {
      const waiter = waiting.shift();
      if (waiter) waiter(msg);
      else queued.push(msg);
    }
  };
  return () => {
    const next = queued.shift();
    if (next) return Promise.resolve(next);
    const { promise, resolve } = Promise.withResolvers<RpcCall>();
    waiting.push(resolve);
    return promise;
  };
}

async function liveTask(deps: AppDeps, call: Client) {
  const link = connectRunner(deps, "r1", caps({ maxConcurrentJobs: 10 }));
  const res = await call("POST", "/api/tasks", { title: "Fix it", message: "please", settings });
  expect(res.status).toBe(201);
  const task = res.json as TaskRow;
  expect(task.managerRunId).not.toBeNull();
  const managerRunId = task.managerRunId!;
  deps.scheduler.kick();
  expect(deps.tasks.run(managerRunId)!.runnerId).toBe("r1");
  deps.db.update(schema.runs).set({ status: "running" }).where(eq(schema.runs.id, managerRunId)).run();
  return { taskId: task.id, managerRunId, link, nextRpc: rpcCalls(link) };
}

describe("task model profile switch on a live manager", () => {
  test("a running manager switches over job.setModels before task settings and the run definition change", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeTask = deps.tasks.get(taskId)!;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const models = modelsOf("Next");
    const stream: unknown[] = [];
    deps.tasks.subscribe(taskId, (item) => stream.push(item));

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;
    expect(rpc).toMatchObject({ method: "job.setModels", params: { runId: managerRunId, models: models.managerModels } });
    expect(rpc.params.models).toEqual(models.managerModels);
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeTask.settings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(stream).toEqual([]);

    // The runner reports the switch before its RPC result: the definition and task stream still wait for acceptance.
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(stream).toEqual([]);

    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "restart" } });
    const res = await pending;
    expect(res.status).toBe(200);
    const task = res.json as TaskRow;
    expect(task.settings).toEqual({ ...beforeTask.settings, ...models });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
    expect(stream).toContainEqual({
      t: "task",
      task: expect.objectContaining({ id: taskId, settings: expect.objectContaining(models) }),
    });
    expect(stream).toContainEqual({
      t: "run",
      run: expect.objectContaining({
        id: managerRunId,
        definition: expect.objectContaining({ harness: { id: "omp", ...models.managerModels } }),
      }),
    });

    const notes = deps.tasks.messages(taskId).filter((m) => m.event === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain("The manager's models switch now, or at its next agent turn when its harness must restart");
    expect(notes[0]!.text).toContain("child runs already started keep their models");
    expect(link.of("manager.inbox").at(-1)!.items.some((item) => item.seq === notes[0]!.seq)).toBe(true);
  });

  test("runner refusal and offline leave task settings and the manager definition unchanged", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const stream: unknown[] = [];
    deps.tasks.subscribe(taskId, (item) => stream.push(item));

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models: modelsOf("Rejected") });
    const rpc = await sent;
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "Run is not running on this runner" });
    expect(await pending).toEqual({
      status: 502,
      json: { error: "Runner did not switch models: Run is not running on this runner" },
    });
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(stream).toEqual([]);
    expect(deps.tasks.messages(taskId).filter((m) => m.event === "note")).toEqual([]);

    deps.hub.detachRunner("r1", link);
    expect(await call("PATCH", `/api/tasks/${taskId}`, { models: modelsOf("Offline") })).toEqual({
      status: 409,
      json: { error: "Runner offline" },
    });
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    expect(link.of("rpc.call")).toHaveLength(1);
  });

  test("a later run.models event does not commit a refused or offline-before-send profile", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;

    const refused = modelsOf("Refused");
    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models: refused });
    const rpc = await sent;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect((await pending).status).toBe(502);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: refused.managerModels, applied: "live" },
      },
    ]);
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);

    deps.hub.detachRunner("r1", link);
    const offline = modelsOf("Offline-before-send");
    expect(await call("PATCH", `/api/tasks/${taskId}`, { models: offline })).toEqual({
      status: 409,
      json: { error: "Runner offline" },
    });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: offline.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
  });

  test("a policy-only profile change stores while the manager runner is offline without an RPC", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link } = await liveTask(deps, call);
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const models = modelsOf("PolicyOnly", {
      managerModel: settings.managerModels.model,
      light: null,
      implementation: "p/impl-new",
      review: "p/review-new",
    });
    expect(models.managerModels).toEqual(settings.managerModels);

    deps.hub.detachRunner("r1", link);
    const res = await call("PATCH", `/api/tasks/${taskId}`, { models });
    expect(res.status).toBe(200);
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(models);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(link.of("rpc.call")).toEqual([]);
  });
  test("a manager auto-started by the same PATCH gets a note that it starts with the new models", async () => {
    const deps = testDeps();
    const call = client(deps);
    connectRunner(deps, "r1", caps({ maxConcurrentJobs: 10 }));
    const taskId = addTask(deps);
    deps.tasks.append({ taskId, role: "user", text: "please" }, { deliver: false });
    const models = modelsOf("Auto");

    const res = await call("PATCH", `/api/tasks/${taskId}`, { status: "active", models });
    expect(res.status).toBe(200);
    const manager = deps.tasks.liveManagerRun(deps.tasks.get(taskId)!)!;
    expect(manager).toBeDefined();
    expect(deps.tasks.run(manager.id)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
    const notes = deps.tasks.messages(taskId).filter((m) => m.event === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain("The manager uses the task's current models from its start");
    expect(notes[0]!.text).not.toContain("The manager's models switch now");
  });

  test("a stored policy note for a closed task does not claim an immediate manager switch", async () => {
    const deps = testDeps();
    const call = client(deps);
    const taskId = addTask(deps, { status: "done" });
    deps.tasks.append(
      { taskId, role: "event", event: "note", text: "The user changed the models of this task. An older policy." },
      { deliver: false },
    );
    const models = modelsOf("Closed");

    const res = await call("PATCH", `/api/tasks/${taskId}`, { models });
    expect(res.status).toBe(200);
    const notes = deps.tasks.messages(taskId).filter((m) => m.event === "note");
    expect(notes.at(-1)!.text).toContain("The manager uses the task's current models from its start");
    expect(notes.at(-1)!.text).not.toContain("The manager's models switch now");
  });

  test("a failed in-flight switch when its manager ends leaves the replacement on the old models", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const models = modelsOf("Terminal");

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    await sent;
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
    ]);
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.status",
        payload: { status: "succeeded" },
      },
    ]);
    const managers = deps.tasks.taskRuns(taskId).filter((r) => r.role === "manager");
    expect(managers).toHaveLength(2);
    const replacement = managers.find((r) => r.id !== managerRunId)!;
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(replacement.definition.harness).toEqual({ id: "omp", ...beforeSettings.managerModels });

    deps.hub.detachRunner("r1", link);
    expect(await pending).toEqual({ status: 409, json: { error: "Runner offline" } });
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(replacement.id)!.definition.harness).toEqual({ id: "omp", ...beforeSettings.managerModels });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
  });

  test("equivalent smolModel fallbacks need no live switch and work offline", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link } = await liveTask(deps, call);
    const model = settings.managerModels.model;
    const run = deps.tasks.run(managerRunId)!;
    deps.db
      .update(schema.runs)
      .set({ definition: { ...run.definition, harness: { id: "omp", model, smolModel: model } } })
      .where(eq(schema.runs.id, managerRunId))
      .run();
    const target = modelsOf("Equivalent", { managerModel: model, light: null });
    expect(target.managerModels).toEqual({ model });
    deps.hub.detachRunner("r1", link);
    const res = await call("PATCH", `/api/tasks/${taskId}`, { models: target });
    expect(res.status).toBe(200);
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(target);
    expect(link.of("rpc.call")).toEqual([]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", model, smolModel: model });
  });

  test("a refused switch whose manager already ended leaves no stale rejection", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const models = modelsOf("Terminal refused");

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.status",
        payload: { status: "succeeded" },
      },
    ]);
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect(await pending).toEqual({ status: 502, json: { error: "Runner did not switch models: no" } });
    expect(deps.tasks.run(managerRunId)!.status).toBe("succeeded");
    expect(deps.tasks.acceptManagerModelEvent(managerRunId, models.managerModels)).toBe(true);
  });

  test("a manager ended only by job.finished clears its rejected models and pending switches", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const refused = modelsOf("Finished refused", { managerModel: "p/refused", light: null });
    const uncertain = modelsOf("Finished uncertain", { managerModel: "p/uncertain", light: null });

    const sent = nextRpc();
    const refusedPending = call("PATCH", `/api/tasks/${taskId}`, { models: refused });
    const rpc = await sent;
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect((await refusedPending).status).toBe(502);
    expect(deps.tasks.acceptManagerModelEvent(managerRunId, refused.managerModels)).toBe(false);

    const sentAgain = nextRpc();
    const uncertainPending = call("PATCH", `/api/tasks/${taskId}`, { models: uncertain });
    await sentAgain;
    deps.hub.detachRunner("r1", link);
    expect(await uncertainPending).toEqual({ status: 409, json: { error: "Runner offline" } });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);

    deps.runs.finish(managerRunId, "succeeded");
    expect(deps.tasks.run(managerRunId)!.status).toBe("succeeded");
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    expect(deps.tasks.acceptManagerModelEvent(managerRunId, refused.managerModels)).toBe(true);
    expect(deps.tasks.acceptManagerModelEvent(managerRunId, uncertain.managerModels)).toBe(true);
  });

  test("a live manager that already has the profile models gets an unchanged note, not started", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const models = modelsOf("Already");
    const run = deps.tasks.run(managerRunId)!;
    deps.db
      .update(schema.runs)
      .set({ definition: { ...run.definition, harness: { id: "omp", ...models.managerModels } } })
      .where(eq(schema.runs.id, managerRunId))
      .run();

    const res = await call("PATCH", `/api/tasks/${taskId}`, { models });
    expect(res.status).toBe(200);
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...beforeSettings, ...models });
    expect(link.of("rpc.call")).toEqual([]);
    const notes = deps.tasks.messages(taskId).filter((m) => m.event === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain("The manager's models stay as they are");
    expect(notes[0]!.text).not.toContain("from its start");
    expect(notes[0]!.text).not.toContain("switch now");
  });

  test("a pending switch left by a crash reconciles on run.models replay after restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const beforeSettings = before.tasks.get(taskId)!.settings;
      const models = modelsOf("Restart");
      const task = before.tasks.get(taskId)!;
      before.db
        .update(schema.tasks)
        .set({
          pendingModelSwitches: [
            {
              id: "pending-restart",
              runId: managerRunId,
              models,
              before: { managerModels: beforeSettings.managerModels },
            },
          ],
        })
        .where(eq(schema.tasks.id, task.id))
        .run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings).toEqual(beforeSettings);
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toHaveLength(1);
        after.runs.ingest(managerRunId, [
          {
            runId: managerRunId,
            seq: after.runs.maxSeq(managerRunId) + 1,
            ts: Date.now(),
            type: "run.models",
            stepId: "manager",
            payload: { models: models.managerModels, applied: "restart" },
          },
        ]);
        expect(after.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
        expect(after.tasks.get(taskId)!.settings).toMatchObject(models);
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startup reconciliation applies a stored-but-gated run.models event after a crash", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const beforeSettings = before.tasks.get(taskId)!.settings;
      const beforeHarness = before.tasks.run(managerRunId)!.definition.harness;
      const models = modelsOf("Gated crash");
      const task = before.tasks.get(taskId)!;
      const seq = before.runs.maxSeq(managerRunId) + 1;
      before.db
        .update(schema.tasks)
        .set({
          pendingModelSwitches: [
            {
              id: "pending-gated",
              runId: managerRunId,
              models,
              before: { managerModels: beforeSettings.managerModels, modelPolicy: beforeSettings.modelPolicy },
              sinceSeq: seq - 1,
            },
          ],
        })
        .where(eq(schema.tasks.id, task.id))
        .run();
      before.db
        .insert(schema.runEvents)
        .values({
          runId: managerRunId,
          seq,
          ts: Date.now(),
          stepId: "manager",
          type: "run.models",
          payload: { models: models.managerModels, applied: "restart" },
        })
        .run();
      expect(before.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings).toEqual({ ...beforeSettings, ...models });
        expect(after.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startup reconciliation applies a terminal run's pending switch from a stored event", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const beforeSettings = before.tasks.get(taskId)!.settings;
      const models = modelsOf("Terminal startup");
      const task = before.tasks.get(taskId)!;
      const seq = before.runs.maxSeq(managerRunId) + 1;
      before.db
        .update(schema.tasks)
        .set({
          pendingModelSwitches: [
            {
              id: "pending-terminal",
              runId: managerRunId,
              models,
              before: { managerModels: beforeSettings.managerModels, modelPolicy: beforeSettings.modelPolicy },
              sinceSeq: seq - 1,
            },
          ],
        })
        .where(eq(schema.tasks.id, task.id))
        .run();
      before.db
        .insert(schema.runEvents)
        .values({
          runId: managerRunId,
          seq,
          ts: Date.now(),
          stepId: "manager",
          type: "run.models",
          payload: { models: models.managerModels, applied: "restart" },
        })
        .run();
      before.db
        .update(schema.runs)
        .set({ status: "succeeded" })
        .where(eq(schema.runs.id, managerRunId))
        .run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings).toEqual({ ...beforeSettings, ...models });
        expect(after.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startup reconciliation applies a pending switch whose run.models projection survived a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const beforeSettings = before.tasks.get(taskId)!.settings;
      const models = modelsOf("Projected");
      const task = before.tasks.get(taskId)!;
      const run = before.tasks.run(managerRunId)!;
      before.db
        .update(schema.tasks)
        .set({
          pendingModelSwitches: [
            {
              id: "pending-projected",
              runId: managerRunId,
              models,
              before: { managerModels: beforeSettings.managerModels },
            },
          ],
        })
        .where(eq(schema.tasks.id, task.id))
        .run();
      before.db
        .update(schema.runs)
        .set({ definition: { ...run.definition, harness: { id: "omp", ...models.managerModels } } })
        .where(eq(schema.runs.id, managerRunId))
        .run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings).toMatchObject(models);
        expect(after.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startup reconciliation resolves ambiguous pending switches while preserving the current policy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const prior = modelsOf("Prior", { managerModel: settings.managerModels.model, light: null });
      const task = before.tasks.get(taskId)!;
      const priorSettings: TaskSettings = { ...task.settings, modelPolicy: prior.modelPolicy };
      before.db.update(schema.tasks).set({ settings: priorSettings }).where(eq(schema.tasks.id, task.id)).run();
      const shared = { managerModel: "p/shared", light: "p/light", review: "p/review", pool: ["p/a"] };
      const first = modelsOf("PolicyOne", { ...shared, implementation: "p/one" });
      const second = modelsOf("PolicyTwo", { ...shared, implementation: "p/two" });
      const beforeModels = { managerModels: priorSettings.managerModels, modelPolicy: priorSettings.modelPolicy };
      before.db
        .update(schema.tasks)
        .set({
          pendingModelSwitches: [
            { id: "pending-one", runId: managerRunId, models: first, before: beforeModels, body: { models: first } },
            { id: "pending-two", runId: managerRunId, models: second, before: beforeModels, body: { models: second } },
          ],
        })
        .where(eq(schema.tasks.id, task.id))
        .run();
      const run = before.tasks.run(managerRunId)!;
      before.db
        .update(schema.runs)
        .set({ definition: { ...run.definition, harness: { id: "omp", ...first.managerModels } } })
        .where(eq(schema.runs.id, managerRunId))
        .run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings.managerModels).toEqual(first.managerModels);
        expect(after.tasks.get(taskId)!.settings.modelPolicy).toEqual(prior.modelPolicy);
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
        expect(after.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...first.managerModels });
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("combining models with title and settings is atomic on failure and applies the profile on success", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const models = modelsOf("Combined");
    const nextSettings: TaskSettings = {
      ...before.settings,
      maxParallelRuns: 7,
      managerModels: { model: "p/from-settings" },
    };

    const sent = nextRpc();
    const refused = call("PATCH", `/api/tasks/${taskId}`, { title: "Renamed", settings: nextSettings, models });
    const rpc = await sent;
    expect(rpc.params.models).toEqual(models.managerModels);
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect((await refused).status).toBe(502);
    expect(deps.tasks.get(taskId)!.title).toBe(before.title);
    expect(deps.tasks.get(taskId)!.settings).toEqual(before.settings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);

    const sentAgain = nextRpc();
    const accepted = call("PATCH", `/api/tasks/${taskId}`, { title: "Renamed", settings: nextSettings, models });
    const rpcAgain = await sentAgain;
    expect(rpcAgain.params.models).toEqual(models.managerModels);
    deps.hub.resolveRpc("r1", rpcAgain.rpcId, { ok: true, result: { applied: "restart" } });
    expect((await accepted).status).toBe(200);
    const updated = deps.tasks.get(taskId)!;
    expect(updated.title).toBe("Renamed");
    expect(updated.settings).toEqual({ ...nextSettings, ...models });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
  });

  test("closing a task with models in one request needs no live runner switch", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, link } = await liveTask(deps, call);
    deps.hub.detachRunner("r1", link);
    const models = modelsOf("Closed");
    expect((await call("PATCH", `/api/tasks/${taskId}`, { status: "archived", models })).status).toBe(200);
    expect(deps.tasks.get(taskId)!.status).toBe("archived");
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(models);
    expect(link.of("rpc.call")).toEqual([]);
  });

  test("a queued manager takes the models into its definition and job.assign; workers keep theirs", async () => {
    const deps = testDeps();
    const call = client(deps);
    const res = await call("POST", "/api/tasks", { title: "Queued", message: "go", settings });
    expect(res.status).toBe(201);
    const task = res.json as TaskRow;
    const managerRunId = task.managerRunId!;
    const workerId = addRun(deps, {
      taskId: task.id,
      role: "worker",
      status: "running",
      runnerId: "worker-runner",
      definition: flowDef({ harness: { id: "omp", model: "worker/model" } }),
    });
    const workerHarness = deps.tasks.run(workerId)!.definition.harness;
    const models = modelsOf("Queued");
    expect(deps.tasks.run(managerRunId)!.status).toBe("queued");

    expect((await call("PATCH", `/api/tasks/${task.id}`, { models })).status).toBe(200);
    expect(deps.tasks.get(task.id)!.settings).toMatchObject(models);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
    expect(deps.tasks.run(workerId)!.definition.harness).toEqual(workerHarness);

    const link = connectRunner(deps, "r1", caps());
    deps.scheduler.kick();
    const assign = link.of("job.assign").find((m) => m.run.runId === managerRunId);
    expect(assign?.run.definition.harness).toEqual({ id: "omp", ...models.managerModels });
    expect(link.of("rpc.call")).toEqual([]);
  });

  test("with no live manager, the next manager session gets the new models and workers stay untouched", async () => {
    const deps = testDeps();
    const call = client(deps);
    const res = await call("POST", "/api/tasks", { title: "Idle", message: "first", settings });
    expect(res.status).toBe(201);
    const task = res.json as TaskRow;
    const oldManagerId = task.managerRunId!;
    deps.db.update(schema.runs).set({ status: "failed" }).where(eq(schema.runs.id, oldManagerId)).run();
    const oldHarness = deps.tasks.run(oldManagerId)!.definition.harness;
    const workerId = addRun(deps, {
      taskId: task.id,
      role: "worker",
      status: "running",
      runnerId: "worker-runner",
      definition: flowDef({ harness: { id: "omp", model: "worker/model" } }),
    });
    const workerHarness = deps.tasks.run(workerId)!.definition.harness;
    const models = modelsOf("Later");

    expect((await call("PATCH", `/api/tasks/${task.id}`, { models })).status).toBe(200);
    expect(deps.tasks.get(task.id)!.settings).toMatchObject(models);
    expect(deps.tasks.run(oldManagerId)!.definition.harness).toEqual(oldHarness);
    expect(deps.tasks.run(workerId)!.definition.harness).toEqual(workerHarness);

    expect((await call("POST", `/api/tasks/${task.id}/messages`, { text: "continue" })).status).toBe(201);
    const managers = deps.tasks.taskRuns(task.id).filter((r) => r.role === "manager");
    expect(managers).toHaveLength(2);
    const next = managers.find((r) => r.id !== oldManagerId)!;
    expect(next.definition.harness).toEqual({ id: "omp", ...models.managerModels });
    expect(deps.tasks.run(workerId)!.definition.harness).toEqual(workerHarness);
  });

  test("a settings update that changes managerModels switches the live manager", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const nextSettings: TaskSettings = { ...before, managerModels: { model: "p/settings-only" } };

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { settings: nextSettings });
    const rpc = await sent;
    expect(rpc.params).toEqual({ runId: managerRunId, models: nextSettings.managerModels });
    expect(deps.tasks.get(taskId)!.settings).toEqual(before);
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "live" } });
    expect((await pending).status).toBe(200);
    expect(deps.tasks.get(taskId)!.settings).toEqual(nextSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...nextSettings.managerModels });
  });

  test.each(["assigned", "awaiting_input"] as const)("a %s manager switches through job.setModels", async (status) => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    deps.db.update(schema.runs).set({ status }).where(eq(schema.runs.id, managerRunId)).run();
    const models = modelsOf("Status");

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;
    expect(rpc.params).toEqual({ runId: managerRunId, models: models.managerModels });
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "live" } });
    expect((await pending).status).toBe(200);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
  });

  test("reopening a task whose cancelled manager is still closing skips it and starts the replacement with the new models", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link } = await liveTask(deps, call);
    expect((await call("PATCH", `/api/tasks/${taskId}`, { status: "done" })).status).toBe(200);
    expect(deps.tasks.run(managerRunId)!.status).toBe("running");
    expect(link.of("job.cancel")).toHaveLength(1);

    const models = modelsOf("Reopen");
    expect((await call("PATCH", `/api/tasks/${taskId}`, { status: "active", models })).status).toBe(200);
    expect(link.of("rpc.call")).toEqual([]);
    expect(deps.tasks.get(taskId)!.status).toBe("active");
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(models);
    expect(deps.tasks.run(managerRunId)!.definition.harness).not.toEqual({ id: "omp", ...models.managerModels });

    deps.runs.ingest(managerRunId, [
      { runId: managerRunId, seq: deps.runs.maxSeq(managerRunId) + 1, ts: Date.now(), type: "run.status", payload: { status: "cancelled" } },
    ]);
    const managers = deps.tasks.taskRuns(taskId).filter((r) => r.role === "manager");
    expect(managers).toHaveLength(2);
    const replacement = managers.find((r) => r.id !== managerRunId)!;
    expect(replacement.definition.harness).toEqual({ id: "omp", ...models.managerModels });
  });

  test("a late run.models event after a refused switch leaves settings, definition and policy unchanged", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const models = modelsOf("Late");

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect(await pending).toEqual({ status: 502, json: { error: "Runner did not switch models: no" } });
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);

    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.messages(taskId).filter((m) => m.event === "note")).toEqual([]);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
  });

  test("a run-page switch clears an earlier task-level refusal for its models", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const refused = modelsOf("RunPage", { managerModel: "p/run-page", light: null });

    const sent = nextRpc();
    const taskSwitch = call("PATCH", `/api/tasks/${taskId}`, { models: refused });
    const rpc = await sent;
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect((await taskSwitch).status).toBe(502);

    const sentAgain = nextRpc();
    const runPage = call("PUT", `/api/runs/${managerRunId}/models`, refused.managerModels);
    await sentAgain;
    deps.hub.detachRunner("r1", link);
    expect(await runPage).toEqual({ status: 409, json: { error: "Runner offline" } });

    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: refused.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...refused.managerModels });
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
  });

  test("a run.models event before a refused RPC leaves the definition, settings and task stream unchanged", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const stream: unknown[] = [];
    deps.tasks.subscribe(taskId, (item) => stream.push(item));
    const models = modelsOf("Early event");

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(stream).toEqual([]);

    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect(await pending).toEqual({ status: 502, json: { error: "Runner did not switch models: no" } });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.messages(taskId).filter((m) => m.event === "note")).toEqual([]);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    expect(stream).toEqual([]);
  });

  test("later task updates keep every previously refused profile rejected", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const refused = modelsOf("Refused", { managerModel: "p/refused", light: null });
    const refusedAgain = modelsOf("RefusedAgain", { managerModel: "p/refused-2", light: null });

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models: refused });
    const rpc = await sent;
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: false, error: "no" });
    expect((await pending).status).toBe(502);

    // A later profile whose manager models already match the run skips the RPC; the older refusal must stay.
    const sameModels = modelsOf("SameModels", {
      managerModel: before.managerModels.model,
      light: null,
      implementation: "p/other-impl",
    });
    expect((await call("PATCH", `/api/tasks/${taskId}`, { models: sameModels })).status).toBe(200);
    expect(link.of("rpc.call")).toHaveLength(1);
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(sameModels);

    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: refused.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(sameModels);

    const sentAgain = nextRpc();
    const second = call("PATCH", `/api/tasks/${taskId}`, { models: refusedAgain });
    const rpcAgain = await sentAgain;
    deps.hub.resolveRpc("r1", rpcAgain.rpcId, { ok: false, error: "no" });
    expect((await second).status).toBe(502);
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: refused.managerModels, applied: "live" },
      },
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 2,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: refusedAgain.managerModels, applied: "live" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(sameModels);
  });

  test("an offline runner after the switch RPC was sent leaves both states unchanged on a late run.models event", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const models = modelsOf("Uncertain");

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    await sent;
    deps.hub.detachRunner("r1", link);
    expect(await pending).toEqual({ status: 409, json: { error: "Runner offline" } });
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);

    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    expect(deps.tasks.messages(taskId).filter((m) => m.event === "note")).toEqual([]);
  });

  test("an early run.models event leaves both states unchanged when the RPC reports offline", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const models = modelsOf("Early uncertain");
    const stream: unknown[] = [];
    deps.tasks.subscribe(taskId, (item) => stream.push(item));

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    await sent;
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
    ]);
    deps.hub.detachRunner("r1", link);
    expect(await pending).toEqual({ status: 409, json: { error: "Runner offline" } });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    expect(stream).toEqual([]);
  });

  test("run.models and terminal status in one batch reconcile the pending task settings", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const models = modelsOf("Batch terminal");
    const task = deps.tasks.get(taskId)!;
    const seq = deps.runs.maxSeq(managerRunId);
    deps.db
      .update(schema.tasks)
      .set({
        pendingModelSwitches: [
          {
            id: "pending-batch",
            runId: managerRunId,
            models,
            before: { managerModels: before.managerModels, modelPolicy: before.modelPolicy },
            sinceSeq: seq,
          },
        ],
      })
      .where(eq(schema.tasks.id, task.id))
      .run();

    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: seq + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
      {
        runId: managerRunId,
        seq: seq + 2,
        ts: Date.now(),
        type: "run.status",
        payload: { status: "succeeded" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...models });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
  });

  test("a manager replaced while its switch RPC is pending is switched before task settings commit", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const models = modelsOf("Replacement");

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;
    expect(rpc.params).toEqual({ runId: managerRunId, models: models.managerModels });

    // The first manager ends while the RPC is pending; its unread inbox starts a replacement from the old settings.
    deps.runs.ingest(managerRunId, [
      { runId: managerRunId, seq: deps.runs.maxSeq(managerRunId) + 1, ts: Date.now(), type: "run.status", payload: { status: "succeeded" } },
    ]);
    const replacement = deps.tasks.taskRuns(taskId).find((r) => r.role === "manager" && r.id !== managerRunId)!;
    expect(replacement).toBeDefined();
    expect(replacement.definition.harness).not.toEqual({ id: "omp", ...models.managerModels });

    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "live" } });
    const second = await nextRpc();
    expect(second.params).toEqual({ runId: replacement.id, models: models.managerModels });
    deps.hub.resolveRpc("r1", second.rpcId, { ok: true, result: { applied: "restart" } });
    expect((await pending).status).toBe(200);
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(models);
    expect(deps.tasks.run(replacement.id)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
  });

  test("PATCH /api/tasks/:id lifts Bun's idle timeout for the live model switch", async () => {
    const deps = testDeps();
    const app = createApp(deps);
    const link = connectRunner(deps, "r1", caps({ maxConcurrentJobs: 10 }));
    const nextRpc = rpcCalls(link);
    const created = await app.request("/api/tasks", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ title: "Fix it", message: "please", settings }),
    });
    expect(created.status).toBe(201);
    const task = (await created.json()) as TaskRow;
    const managerRunId = task.managerRunId!;
    deps.scheduler.kick();
    deps.db.update(schema.runs).set({ status: "running" }).where(eq(schema.runs.id, managerRunId)).run();

    const lifted: unknown[] = [];
    const server = { timeout: (req: Request, seconds: number) => lifted.push([req, seconds]) };
    const invalid = await app.fetch(
      new Request(`http://127.0.0.1/api/tasks/${task.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ models: 5 }),
      }),
      server,
    );
    expect(invalid.status).toBe(400);
    expect(lifted).toEqual([]);
    const req = new Request(`http://127.0.0.1/api/tasks/${task.id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ models: modelsOf("Lifted") }),
    });
    const pending = app.fetch(req, server);
    const rpc = await nextRpc();
    expect(lifted).toEqual([[req, 0]]);
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "live" } });
    expect((await pending).status).toBe(200);
  });

  test("overlapping profile changes wait for the earlier RPC and end on the newer models", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const first = modelsOf("First", { managerModel: "p/first", light: null });
    const second = modelsOf("Second", { managerModel: "p/second", light: null });

    // Calling the shared service directly avoids HTTP body-parsing microtasks: the second call is queued at once.
    const pendingFirst = deps.tasks.updateTask(taskId, { models: first });
    const rpcFirst = await nextRpc();
    expect(rpcFirst.params.models).toEqual(first.managerModels);
    const pendingSecond = deps.tasks.updateTask(taskId, { models: second });
    expect(link.of("rpc.call")).toHaveLength(1);
    expect(deps.tasks.get(taskId)!.settings).toEqual(before);

    deps.hub.resolveRpc("r1", rpcFirst.rpcId, { ok: true, result: { applied: "live" } });
    expect((await pendingFirst).ok).toBe(true);
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...first });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...first.managerModels });

    const rpcSecond = await nextRpc();
    expect(rpcSecond.params.models).toEqual(second.managerModels);
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...first });
    deps.hub.resolveRpc("r1", rpcSecond.rpcId, { ok: true, result: { applied: "restart" } });
    expect((await pendingSecond).ok).toBe(true);
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...second });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...second.managerModels });
  });

  test("a run-page switch waits for an earlier task profile switch RPC", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const first = modelsOf("First task choice");
    const second = modelsOf("Run page choice", { managerModel: "p/run-page", light: null });

    const sentFirst = nextRpc();
    const pendingTask = call("PATCH", `/api/tasks/${taskId}`, { models: first });
    const rpcFirst = await sentFirst;
    expect(rpcFirst.params.models).toEqual(first.managerModels);

    const pendingRunPage = call("PUT", `/api/runs/${managerRunId}/models`, second.managerModels);
    await Bun.sleep(10);
    expect(link.of("rpc.call")).toHaveLength(1);

    deps.hub.resolveRpc("r1", rpcFirst.rpcId, { ok: true, result: { applied: "live" } });
    const rpcSecond = await nextRpc();
    expect(rpcSecond.params.models).toEqual(second.managerModels);
    deps.hub.resolveRpc("r1", rpcSecond.rpcId, { ok: true, result: { applied: "restart" } });

    expect((await pendingTask).status).toBe(200);
    expect((await pendingRunPage).status).toBe(200);
    expect(deps.tasks.get(taskId)!.settings).toMatchObject(first);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...second.managerModels });
  });

  test("a late run.models event of an older offline switch cannot overwrite a newer profile", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const first = modelsOf("Older", { managerModel: "p/older", light: null });
    const second = modelsOf("Newer", { managerModel: "p/newer", light: null });

    const sentFirst = nextRpc();
    const firstPending = call("PATCH", `/api/tasks/${taskId}`, { models: first });
    await sentFirst;
    deps.hub.detachRunner("r1", link);
    expect(await firstPending).toEqual({ status: 409, json: { error: "Runner offline" } });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);

    // The runner reconnects and the newer choice is accepted.
    const link2 = new FakeLink();
    deps.hub.attachRunner("r1", link2);
    deps.hub.setReplayed(link2, true);
    const nextRpc2 = rpcCalls(link2);
    const sentSecond = nextRpc2();
    const secondPending = call("PATCH", `/api/tasks/${taskId}`, { models: second });
    const rpcSecond = await sentSecond;
    expect(rpcSecond.params.models).toEqual(second.managerModels);
    deps.hub.resolveRpc("r1", rpcSecond.rpcId, { ok: true, result: { applied: "live" } });
    expect((await secondPending).status).toBe(200);
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...second });
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...second.managerModels });

    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: first.managerModels, applied: "live" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...second.managerModels });
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...second });
  });

  test("title and status updates do not wait for a pending model-switch RPC", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, link, nextRpc } = await liveTask(deps, call);
    const models = modelsOf("Slow switch", { managerModel: "p/slow", light: null });

    const sent = nextRpc();
    const pendingModel = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;

    const renamed = await call("PATCH", `/api/tasks/${taskId}`, { title: "Renamed while switching" });
    expect(renamed.status).toBe(200);
    expect(deps.tasks.get(taskId)!.title).toBe("Renamed while switching");
    const done = await call("PATCH", `/api/tasks/${taskId}`, { status: "done" });
    expect(done.status).toBe(200);
    expect(deps.tasks.get(taskId)!.status).toBe("done");
    expect(link.of("job.cancel")).toHaveLength(1);

    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "live" } });
    expect((await pendingModel).status).toBe(200);
  });

  test("a switched-back manager notes a switch even when the task managerModels did not change", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const run = deps.tasks.run(managerRunId)!;
    deps.db
      .update(schema.runs)
      .set({ definition: { ...run.definition, harness: { id: "omp", model: "p/run-page" } } })
      .where(eq(schema.runs.id, managerRunId))
      .run();
    const models = modelsOf("Back", { managerModel: before.managerModels.model, light: null });
    expect(models.managerModels).toEqual(before.managerModels);

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { models });
    const rpc = await sent;
    expect(rpc.params.models).toEqual(before.managerModels);
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "restart" } });
    expect((await pending).status).toBe(200);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...before.managerModels });
    const notes = deps.tasks.messages(taskId).filter((m) => m.event === "note");
    expect(notes).toHaveLength(1);
    expect(notes[0]!.text).toContain("The manager's models switch now, or at its next agent turn when its harness must restart");
    expect(notes[0]!.text).not.toContain("The manager's models stay as they are");
  });

  test("a combined update with an early run.models event stays atomic when the runner goes offline", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!;
    const beforeHarness = deps.tasks.run(managerRunId)!.definition.harness;
    const models = modelsOf("Combined offline");
    const nextSettings: TaskSettings = {
      ...before.settings,
      maxParallelRuns: 7,
      managerModels: { model: "p/from-settings" },
    };

    const sent = nextRpc();
    const pending = call("PATCH", `/api/tasks/${taskId}`, { title: "Renamed", settings: nextSettings, models });
    await sent;
    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: models.managerModels, applied: "restart" },
      },
    ]);
    deps.hub.detachRunner("r1", link);
    expect(await pending).toEqual({ status: 409, json: { error: "Runner offline" } });
    expect(deps.tasks.get(taskId)!.title).toBe(before.title);
    expect(deps.tasks.get(taskId)!.settings).toEqual(before.settings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual(beforeHarness);
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
  });

  test("a run-page run.models event is not swallowed by a queued task profile switch", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const beforeSettings = deps.tasks.get(taskId)!.settings;
    const runPageModels = modelsOf("RunPageA", { managerModel: "p/run-page-a", light: null });
    const taskModels = modelsOf("TaskB", { managerModel: "p/task-b", light: null });

    const sentRunPage = nextRpc();
    const runPage = call("PUT", `/api/runs/${managerRunId}/models`, runPageModels.managerModels);
    await sentRunPage;
    const taskPending = deps.tasks.updateTask(taskId, { models: taskModels });
    for (let i = 0; i < 20 && deps.tasks.get(taskId)!.pendingModelSwitches.length === 0; i++) await Promise.resolve();
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toHaveLength(1);

    deps.runs.ingest(managerRunId, [
      {
        runId: managerRunId,
        seq: deps.runs.maxSeq(managerRunId) + 1,
        ts: Date.now(),
        type: "run.models",
        stepId: "manager",
        payload: { models: runPageModels.managerModels, applied: "restart" },
      },
    ]);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...runPageModels.managerModels });

    deps.hub.detachRunner("r1", link);
    expect(await runPage).toEqual({ status: 409, json: { error: "Runner offline" } });
    expect(await taskPending).toEqual({ ok: false, status: 409, body: { error: "Runner offline" } });
    expect(deps.tasks.get(taskId)!.settings).toEqual(beforeSettings);
    expect(deps.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...runPageModels.managerModels });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
  });

  test("startup reconciliation switches a queued replacement manager before committing the task profile", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const task = before.tasks.get(taskId)!;
      const oldRun = before.tasks.run(managerRunId)!;
      const oldHarness = oldRun.definition.harness;
      const models = modelsOf("Replacement crash", { managerModel: "p/replacement", light: null });
      const replacementId = "replacement-manager";
      addRun(before, {
        id: replacementId,
        taskId,
        role: "manager",
        status: "queued",
        definition: { ...oldRun.definition, harness: oldHarness },
      });
      const seq = before.runs.maxSeq(managerRunId) + 1;
      before.db
        .update(schema.tasks)
        .set({
          managerRunId: replacementId,
          pendingModelSwitches: [
            {
              id: "pending-replacement",
              runId: managerRunId,
              models,
              before: { managerModels: task.settings.managerModels, modelPolicy: task.settings.modelPolicy },
              sinceSeq: seq - 1,
            },
          ],
        })
        .where(eq(schema.tasks.id, taskId))
        .run();
      before.db
        .insert(schema.runEvents)
        .values({
          runId: managerRunId,
          seq,
          ts: Date.now(),
          stepId: "manager",
          type: "run.models",
          payload: { models: models.managerModels, applied: "restart" },
        })
        .run();
      before.db.update(schema.runs).set({ status: "succeeded" }).where(eq(schema.runs.id, managerRunId)).run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings).toEqual({ ...task.settings, ...models });
        expect(after.tasks.run(replacementId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startup reconciliation logs and drops a pending update whose body no longer validates", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const task = before.tasks.get(taskId)!;
      const oldRun = before.tasks.run(managerRunId)!;
      const models = modelsOf("Stale config", { managerModel: "p/stale", light: null });
      const staleSettings: TaskSettings = {
        ...task.settings,
        repos: [{ host: "gitea", github: "acme/app" }],
      };
      const seq = before.runs.maxSeq(managerRunId) + 1;
      before.db
        .update(schema.tasks)
        .set({
          pendingModelSwitches: [
            {
              id: "pending-stale-config",
              runId: managerRunId,
              models,
              before: { managerModels: task.settings.managerModels, modelPolicy: task.settings.modelPolicy },
              sinceSeq: seq - 1,
              body: { models, settings: staleSettings },
            },
          ],
        })
        .where(eq(schema.tasks.id, taskId))
        .run();
      before.db
        .insert(schema.runEvents)
        .values({
          runId: managerRunId,
          seq,
          ts: Date.now(),
          stepId: "manager",
          type: "run.models",
          payload: { models: models.managerModels, applied: "restart" },
        })
        .run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings).toEqual(task.settings);
        expect(after.tasks.run(managerRunId)!.definition.harness).toEqual(oldRun.definition.harness);
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("startup reconciliation does not let a later run-page switch confirm a stale pending task update", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const task = before.tasks.get(taskId)!;
      const models = modelsOf("Stale refused", { managerModel: "p/stale-refused", light: null });
      before.db
        .update(schema.tasks)
        .set({
          pendingModelSwitches: [
            {
              id: "pending-refused",
              runId: managerRunId,
              models,
              before: { managerModels: task.settings.managerModels, modelPolicy: task.settings.modelPolicy },
              sinceSeq: before.runs.maxSeq(managerRunId),
              body: { models, title: "Stale refused title" },
            },
          ],
        })
        .where(eq(schema.tasks.id, taskId))
        .run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toHaveLength(1);
        const link = new FakeLink();
        after.hub.attachRunner("r1", link);
        const nextRunPageRpc = rpcCalls(link);
        const sent = nextRunPageRpc();
        const afterCall = client(after);
        const pending = afterCall("PUT", `/api/runs/${managerRunId}/models`, models.managerModels);
        const rpc = await sent;
        after.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "restart" } });
        expect((await pending).status).toBe(200);
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
        after.runs.ingest(managerRunId, [
          {
            runId: managerRunId,
            seq: after.runs.maxSeq(managerRunId) + 1,
            ts: Date.now(),
            type: "run.models",
            stepId: "manager",
            payload: { models: models.managerModels, applied: "restart" },
          },
        ]);
        expect(after.tasks.get(taskId)!.title).toBe(task.title);
        expect(after.tasks.get(taskId)!.settings).toEqual(task.settings);
        expect(after.tasks.run(managerRunId)!.definition.harness).toEqual({ id: "omp", ...models.managerModels });
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a task switch queued behind a run-page switch commits when the manager finished meanwhile", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, link, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const runPageModels = modelsOf("Run page first", { managerModel: "p/run-page-first", light: null });
    const chosen = modelsOf("After finish", { managerModel: "p/after-finish", light: null });

    const sentRunPage = nextRpc();
    const runPage = call("PUT", `/api/runs/${managerRunId}/models`, runPageModels.managerModels);
    const rpcRunPage = await sentRunPage;
    const pendingTask = deps.tasks.updateTask(taskId, { models: chosen });
    for (let i = 0; i < 20 && deps.tasks.get(taskId)!.pendingModelSwitches.length === 0; i++) await Promise.resolve();
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toHaveLength(1);

    deps.db.update(schema.runs).set({ status: "succeeded" }).where(eq(schema.runs.id, managerRunId)).run();
    deps.hub.resolveRpc("r1", rpcRunPage.rpcId, { ok: true, result: { applied: "live" } });
    expect((await runPage).status).toBe(200);
    expect(await pendingTask).toMatchObject({ ok: true });
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...chosen });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
    expect(link.sent.filter((m) => m.t === "rpc.call" && m.method === "job.setModels")).toHaveLength(1);
  });

  test("a task switch queued behind a run-page switch switches the replacement manager", async () => {
    const deps = testDeps();
    const call = client(deps);
    const { taskId, managerRunId, nextRpc } = await liveTask(deps, call);
    const before = deps.tasks.get(taskId)!.settings;
    const runPageModels = modelsOf("Run page first", { managerModel: "p/run-page-first", light: null });
    const chosen = modelsOf("Replacement choice", { managerModel: "p/replacement-choice", light: null });
    const oldRun = deps.tasks.run(managerRunId)!;
    const replacementId = "replacement-after-finish";

    const sentRunPage = nextRpc();
    const runPage = call("PUT", `/api/runs/${managerRunId}/models`, runPageModels.managerModels);
    const rpcRunPage = await sentRunPage;
    const pendingTask = deps.tasks.updateTask(taskId, { models: chosen });
    for (let i = 0; i < 20 && deps.tasks.get(taskId)!.pendingModelSwitches.length === 0; i++) await Promise.resolve();
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toHaveLength(1);
    addRun(deps, {
      id: replacementId,
      taskId,
      flowId: oldRun.flowId,
      flowVersion: oldRun.flowVersion,
      role: "manager",
      status: "queued",
      definition: oldRun.definition,
    });
    deps.db.update(schema.tasks).set({ managerRunId: replacementId }).where(eq(schema.tasks.id, taskId)).run();
    deps.db.update(schema.runs).set({ status: "succeeded" }).where(eq(schema.runs.id, managerRunId)).run();

    deps.hub.resolveRpc("r1", rpcRunPage.rpcId, { ok: true, result: { applied: "live" } });
    expect((await runPage).status).toBe(200);
    expect(await pendingTask).toMatchObject({ ok: true });
    expect(deps.tasks.get(taskId)!.settings).toEqual({ ...before, ...chosen });
    expect(deps.tasks.run(replacementId)!.definition.harness).toEqual({ id: "omp", ...chosen.managerModels });
    expect(deps.tasks.get(taskId)!.pendingModelSwitches).toEqual([]);
  });

  test("startup reconciliation leaves a runner-held replacement unresolved instead of diverging", async () => {
    const dir = mkdtempSync(join(tmpdir(), "orch-task-models-"));
    try {
      const config = parseServerConfig({ dataDir: dir }, "/");
      const before = createDeps(config, { webDist: "/nonexistent" });
      const call = client(before);
      const { taskId, managerRunId } = await liveTask(before, call);
      const task = before.tasks.get(taskId)!;
      const oldRun = before.tasks.run(managerRunId)!;
      const models = modelsOf("Running replacement", { managerModel: "p/running-replacement", light: null });
      const replacementId = "running-replacement";
      addRun(before, {
        id: replacementId,
        taskId,
        role: "manager",
        status: "running",
        runnerId: "r1",
        definition: { ...oldRun.definition, harness: oldRun.definition.harness },
      });
      const seq = before.runs.maxSeq(managerRunId) + 1;
      before.db
        .update(schema.tasks)
        .set({
          managerRunId: replacementId,
          pendingModelSwitches: [
            {
              id: "pending-running-replacement",
              runId: managerRunId,
              models,
              before: { managerModels: task.settings.managerModels, modelPolicy: task.settings.modelPolicy },
              sinceSeq: seq - 1,
            },
          ],
        })
        .where(eq(schema.tasks.id, taskId))
        .run();
      before.db
        .insert(schema.runEvents)
        .values({
          runId: managerRunId,
          seq,
          ts: Date.now(),
          stepId: "manager",
          type: "run.models",
          payload: { models: models.managerModels, applied: "restart" },
        })
        .run();
      before.db.update(schema.runs).set({ status: "succeeded" }).where(eq(schema.runs.id, managerRunId)).run();
      before.db.$client.close();

      const after = createDeps(config, { webDist: "/nonexistent" });
      try {
        expect(after.tasks.get(taskId)!.settings).toEqual(task.settings);
        expect(after.tasks.run(replacementId)!.definition.harness).toEqual(oldRun.definition.harness);
        expect(after.tasks.get(taskId)!.pendingModelSwitches).toHaveLength(1);
      } finally {
        after.db.$client.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
