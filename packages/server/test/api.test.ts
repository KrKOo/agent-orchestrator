import { afterEach, describe, expect, jest, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import {
  type BuiltinFlowRow,
  type Catalog,
  type FlowDefinition,
  type FlowListItem,
  type FlowRow,
  type RunDetail,
  type RunRow,
  RUNS_PAGE_SIZE,
  runsCursor,
  type ServerMessage,
  type TaskRepo,
} from "@orch/protocol";
import { ulid } from "ulid";
import { FS_LIST_TIMEOUT_MS, registerRunner } from "../src/api/runners";
import { createApp } from "../src/app";
import { resolveConflictsDefinition, STARTABLE_BUILTIN_FLOWS } from "../src/builtin-flows";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { PatCredentials } from "../src/github/credentials";
import { managerFlow } from "../src/tasks";
import { eventsAfter } from "../src/ws/browser";
import { authenticateRunner } from "../src/ws/runner";
import { addRun, addTask, caps, connectRunner, FakeLink, flowDef, testDeps } from "./helpers";

const flowBody = {
  name: "Issue to commit",
  inputs: [
    { key: "issue", label: "Issue", type: "github_issue" },
    { key: "note", label: "Note", type: "text", required: false },
  ],
  workspace: { kind: "local_path", path: "/Users/me/Documents/repo" },
  harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
  steps: [{ id: "impl", name: "Implement", kind: "prompt", prompt: "Fix {{inputs.issue.title}} ({{inputs.note}})" }],
};

function client(deps: AppDeps) {
  const app = createApp(deps);
  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
}

function issueFetch(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push(`${String(input)} ${new Headers(init?.headers).get("authorization") ?? "anon"}`);
    if (String(input).endsWith("/repos/acme/app/issues/42")) {
      return Response.json({ html_url: "https://github.com/acme/app/issues/42", number: 42, title: "Crash", body: null });
    }
    return Response.json({ message: "Not Found" }, { status: 404 });
  }) as typeof fetch;
}

describe("flows API", () => {
  test("create, update (version bump), validation errors, delete", async () => {
    const call = client(testDeps());
    const created = await call("POST", "/api/flows", flowBody);
    expect(created.status).toBe(201);
    const flow = created.json as FlowRow;
    expect(flow).toMatchObject({ name: "Issue to commit", version: 1 });
    expect(flow.definition.sandbox.network.mode).toBe("gateway_only"); // defaults applied

    const bad = await call("PUT", `/api/flows/${flow.id}`, {
      ...flowBody,
      steps: [{ id: "impl", name: "x", kind: "prompt", prompt: "{{steps.later.output}}" }],
    });
    expect(bad.status).toBe(400);
    expect(bad.json.errors[0]).toContain("steps.later.output");

    const updated = await call("PUT", `/api/flows/${flow.id}`, { ...flowBody, name: "Renamed" });
    expect(updated.json).toMatchObject({ id: flow.id, name: "Renamed", version: 2 });
    // Stored flows come before the built-in ones.
    const listed = (await call("GET", "/api/flows")).json as FlowListItem[];
    expect(listed[0]!.name).toBe("Renamed");
    expect(listed.slice(1).every((f) => f.origin === "builtin")).toBe(true);

    expect((await call("POST", "/api/flows", "{")).status).toBe(400);
    expect((await call("DELETE", `/api/flows/${flow.id}`)).status).toBe(204);
    expect((await call("GET", `/api/flows/${flow.id}`)).status).toBe(404);
  });

  test("flows list exposes origin/taskId and POST /:id/promote promotes manager flows only", async () => {
    const deps = testDeps();
    const call = client(deps);
    const task = addTask(deps);
    const user = (await call("POST", "/api/flows", flowBody)).json as FlowRow;
    expect(user).toMatchObject({ origin: "user", taskId: null });

    const manager = ulid();
    deps.db
      .insert(schema.flows)
      .values({ id: manager, name: "manager flow", definition: flowDef(), version: 1, createdAt: 1, updatedAt: 1, origin: "manager", taskId: task })
      .run();

    const promoted = await call("POST", `/api/flows/${manager}/promote`);
    expect(promoted.status).toBe(200);
    expect(promoted.json).toMatchObject({ id: manager, origin: "user", taskId: null });

    expect((await call("POST", `/api/flows/${manager}/promote`)).status).toBe(409);
    expect((await call("POST", "/api/flows/nope/promote")).status).toBe(404);
    // The user flow was never touched.
    expect((await call("GET", `/api/flows/${user.id}`)).json).toMatchObject({ origin: "user", taskId: null });
  });

  test("lists and returns the built-in flows as their runs execute them, without a task's settings", async () => {
    const call = client(testDeps());
    const rows = (await call("GET", "/api/flows")).json as BuiltinFlowRow[];
    expect(rows.map((f) => [f.id, f.definition.workspaceAccess])).toEqual([
      ["builtin:implement", "rw"],
      ["builtin:investigate", "ro"],
      ["builtin:resolve-conflicts", "rw"],
      ["builtin:manager", "ro"],
    ]);

    const repo: TaskRepo = { host: "github", github: "acme/app" };
    const models = { model: "m/main" };
    const real: Record<string, FlowDefinition> = {
      ...Object.fromEntries(STARTABLE_BUILTIN_FLOWS.map((b) => [b.id, b.definition(repo, models)])),
      "builtin:resolve-conflicts": resolveConflictsDefinition(repo, models),
      "builtin:manager": managerFlow("Task manager", repo, models),
    };
    for (const row of rows) {
      const one = await call("GET", `/api/flows/${encodeURIComponent(row.id)}`);
      expect(one.status).toBe(200);
      expect(one.json).toEqual(row);
      expect(row.origin).toBe("builtin");
      // Resources are the runner's to choose.
      expect(Object.keys(row.definition.sandbox).sort()).toEqual(["image", "network", "provider"]);
      const { workspace: _w, harness: _h, trigger: _t, ...definition } = real[row.id]!;
      const { workspaceAccess: _a, ...shown } = row.definition;
      // Equal although built for another repository and model: no placeholder is left in the row.
      expect(shown).toEqual(JSON.parse(JSON.stringify(definition)));
    }
    expect((await call("GET", "/api/flows/builtin:nope")).status).toBe(404);
  });

  test("refuses to change, delete, promote or start built-in flows", async () => {
    const deps = testDeps();
    const call = client(deps);
    const flow = "/api/flows/builtin:implement";
    for (const [method, path, body, error] of [
      ["PUT", flow, flowBody, "cannot be changed"],
      ["DELETE", flow, undefined, "cannot be deleted"],
      ["POST", `${flow}/promote`, undefined, "cannot be promoted"],
      ["POST", `${flow}/runs`, { inputs: { task: "x" } }, "cannot be started directly"],
    ] as const) {
      const res = await call(method, path, body);
      expect(res.status).toBe(409);
      expect(res.json.error).toContain(error);
    }
    expect(deps.db.select().from(schema.flows).all()).toEqual([]);
    expect(deps.db.select().from(schema.runs).all()).toEqual([]);
  });
});

describe("runs API", () => {
  test("starting a run validates inputs, resolves the GitHub issue and assigns it to an eligible runner", async () => {
    const calls: string[] = [];
    const deps = testDeps({ credentials: new PatCredentials("ghp_x"), fetch: issueFetch(calls) });
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const flow = (await call("POST", "/api/flows", flowBody)).json as FlowRow;

    const missing = await call("POST", `/api/flows/${flow.id}/runs`, { inputs: { stray: "1" } });
    expect(missing.status).toBe(400);
    expect(missing.json.errors).toEqual(["inputs.stray: not declared by the flow", "inputs.issue: required"]);

    const badUrl = await call("POST", `/api/flows/${flow.id}/runs`, { inputs: { issue: "https://gitlab.com/a/b/issues/1" } });
    expect(badUrl).toEqual({ status: 400, json: { error: "Invalid GitHub issue URL" } });

    const notFound = await call("POST", `/api/flows/${flow.id}/runs`, { inputs: { issue: "https://github.com/acme/app/issues/7" } });
    expect(notFound.status).toBe(400);
    expect(notFound.json.error).toContain("404");

    const ok = await call("POST", `/api/flows/${flow.id}/runs`, { inputs: { issue: "https://github.com/acme/app/issues/42" } });
    expect(ok.status).toBe(201);
    const run = ok.json as RunRow;
    expect(run).toMatchObject({ flowId: flow.id, flowName: "Issue to commit", trust: "owner", triggerKind: "manual" });
    expect(run.inputs).toEqual({
      issue: { url: "https://github.com/acme/app/issues/42", repo: "acme/app", number: 42, title: "Crash", body: "" },
      note: "",
    });
    expect(calls.at(-1)).toBe("https://gh.test/repos/acme/app/issues/42 Bearer ghp_x");
    expect(run).toMatchObject({ status: "assigned", runnerId: "r1" });
    expect(link.of("job.assign")[0]!.run.inputs).toEqual(run.inputs);

    const detail = (await call("GET", `/api/runs/${run.id}`)).json as RunDetail;
    expect(detail.steps.map((s) => [s.stepId, s.status])).toEqual([["impl", "pending"]]);
    expect((await call("GET", `/api/runs?flowId=${flow.id}`)).json.map((r: RunRow) => r.id)).toEqual([run.id]);
    expect((await call("GET", "/api/runs?flowId=other")).json).toEqual([]);
  });

  test("run list filters by status and name/id substring, and rejects unknown statuses", async () => {
    const deps = testDeps();
    const call = client(deps);
    const asking = addRun(deps, { status: "awaiting_input", name: "Fix 100% CPU", createdAt: 3 });
    const approval = addRun(deps, { status: "awaiting_approval", createdAt: 2 });
    addRun(deps, { status: "failed", name: "Other", createdAt: 1 });
    const accented = addRun(deps, { status: "failed", name: "Échec du build", createdAt: 0 });
    const ids = async (query: string) => (await call("GET", `/api/runs?${query}`)).json.map((r: RunRow) => r.id);

    expect(await ids("status=awaiting_input,awaiting_approval")).toEqual([asking, approval]);
    expect(await ids("status=")).toHaveLength(4);
    expect(await ids("q=100%25")).toEqual([asking]); // `%` matches literally, not as a LIKE wildcard
    expect(await ids("q=fix%20100")).toEqual([asking]); // case-insensitive
    expect(await ids(`q=${approval.slice(-6).toLowerCase()}`)).toEqual([approval]);
    expect(await ids(`q=${encodeURIComponent("Échec")}`)).toEqual([accented]); // non-ASCII text matches itself
    expect(await ids("status=failed&q=fix")).toEqual([]);

    const bad = await call("GET", "/api/runs?status=running,bogus");
    expect(bad.status).toBe(400);
    expect(bad.json.errors[0]).toStartWith("status.1:");
    expect((await call("GET", "/api/runs?before=nope")).status).toBe(400);
  });

  test("run list filters by taskId and handler", async () => {
    const deps = testDeps();
    const call = client(deps);
    const task = addTask(deps);
    const taskRun = addRun(deps, { taskId: task, role: "worker", interventionHandler: "manager", createdAt: 4 });
    const takenOver = addRun(deps, { taskId: task, role: "worker", interventionHandler: "user", createdAt: 3 });
    const managerRun = addRun(deps, { taskId: task, role: "manager", createdAt: 2 });
    const plain = addRun(deps, { createdAt: 1 });
    const ids = async (query: string) => (await call("GET", `/api/runs?${query}`)).json.map((r: RunRow) => r.id);

    expect(await ids(`taskId=${task}`)).toEqual([taskRun, takenOver, managerRun]);
    expect(await ids("taskId=other")).toEqual([]);
    // handler=user: runs outside a task plus task child runs handed to the user; the manager's own runs never.
    expect(await ids("handler=user")).toEqual([takenOver, plain]);
    expect(await ids("handler=manager")).toEqual([taskRun]);
    expect(await ids(`taskId=${task}&handler=user`)).toEqual([takenOver]);
    expect((await call("GET", "/api/runs?handler=side")).status).toBe(400);
    // Approval is always the user's, even for a run whose interventions the manager handles (fork-PR children).
    const needsApproval = addRun(deps, { taskId: task, role: "worker", interventionHandler: "manager", status: "awaiting_approval", createdAt: 5 });
    expect(await ids("status=awaiting_input,awaiting_approval&handler=user")).toEqual([needsApproval]);
  });

  test("PUT /api/runs/:id/handler updates worker runs of a task, rejects others", async () => {
    const deps = testDeps();
    const call = client(deps);
    const task = addTask(deps);
    const worker = addRun(deps, { taskId: task, role: "worker", interventionHandler: "manager" });
    const manager = addRun(deps, { taskId: task, role: "manager" });
    const plain = addRun(deps);

    const ok = await call("PUT", `/api/runs/${worker}/handler`, { handler: "user" });
    expect(ok.status).toBe(200);
    expect((ok.json as RunRow).interventionHandler).toBe("user");
    // Back to the manager ("give back").
    expect((await call("PUT", `/api/runs/${worker}/handler`, { handler: "manager" })).json).toMatchObject({ interventionHandler: "manager" });
    expect((await call("PUT", `/api/runs/${manager}/handler`, { handler: "user" })).status).toBe(400);
    expect((await call("PUT", `/api/runs/${plain}/handler`, { handler: "user" })).status).toBe(400);
    expect((await call("PUT", "/api/runs/missing/handler", { handler: "user" })).status).toBe(404);
    expect((await call("PUT", `/api/runs/${worker}/handler`, { handler: "nobody" })).status).toBe(400);
    // The task's manager run itself is never "needs you"; runs outside a task always are.
    expect((await call("GET", `/api/runs?handler=user`)).json.map((r: RunRow) => r.id)).toEqual([plain]);
  });

  test("run list pages with a before cursor across rows sharing createdAt", async () => {
    const deps = testDeps();
    const call = client(deps);
    // All rows share one createdAt, so only the id tiebreak orders them; a createdAt-only cursor would loop or skip.
    const total = RUNS_PAGE_SIZE + 5;
    for (let i = 0; i < total; i++) addRun(deps, { createdAt: 1000 });
    addRun(deps, { createdAt: 999 });

    const first = (await call("GET", "/api/runs")).json as RunRow[];
    expect(first).toHaveLength(RUNS_PAGE_SIZE);
    const second = (await call("GET", `/api/runs?before=${runsCursor(first.at(-1)!)}`)).json as RunRow[];
    expect(second).toHaveLength(6);
    expect(second.at(-1)!.createdAt).toBe(999);
    const all = [...first, ...second].map((r) => r.id);
    expect(new Set(all).size).toBe(total + 1);
    expect((await call("GET", `/api/runs?before=${runsCursor(second.at(-1)!)}`)).json).toEqual([]);
  });

  test("runs accept a name or autoName at creation, never both, and expose both on the row", async () => {
    const deps = testDeps();
    connectRunner(deps, "r1", caps());
    const call = client(deps);
    const flow = (await call("POST", "/api/flows", {
      ...flowBody,
      inputs: [{ key: "note", label: "Note", type: "text", required: false }],
      steps: [{ id: "impl", name: "Implement", kind: "prompt", prompt: "Do {{inputs.note}}" }],
    })).json as FlowRow;
    const start = (body: Record<string, unknown>) => call("POST", `/api/flows/${flow.id}/runs`, body);

    const named = await start({ name: "Fix the crash", inputs: {} });
    expect(named.status).toBe(201);
    expect(named.json).toMatchObject({ name: "Fix the crash", autoName: false });

    const auto = await start({ autoName: true, inputs: {} });
    expect(auto.status).toBe(201);
    expect(auto.json).toMatchObject({ name: null, autoName: true });

    const both = await start({ name: "x", autoName: true, inputs: {} });
    expect(both.status).toBe(400);
    expect(both.json.errors[0]).toContain("name or autoName");

    const tooLong = await start({ name: "x".repeat(121), inputs: {} });
    expect(tooLong.status).toBe(400);

    const plain = await start({ inputs: {} });
    expect(plain.json).toMatchObject({ name: null, autoName: false });
  });

  test("cancel: queued runs end immediately, held runs get job.cancel and a server-side fallback", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const queued = addRun(deps);
    const running = addRun(deps, { status: "running", runnerId: "r1" });
    const orphan = addRun(deps, { status: "running", runnerId: "gone" });

    expect((await call("POST", `/api/runs/${queued}/cancel`)).json).toEqual({ ok: true });
    expect(deps.runs.get(queued)!.status).toBe("cancelled");
    expect((await call("GET", `/api/runs/${queued}/events`)).json).toMatchObject([{ seq: 1, type: "run.status", payload: { status: "cancelled" } }]);
    expect((await call("POST", `/api/runs/${queued}/cancel`)).status).toBe(409);

    await call("POST", `/api/runs/${orphan}/cancel`);
    expect(deps.runs.get(orphan)!.status).toBe("cancelled");

    jest.useFakeTimers();
    await call("POST", `/api/runs/${running}/cancel`);
    expect(link.of("job.cancel")).toEqual([{ t: "job.cancel", runId: running }]);
    jest.advanceTimersByTime(29_000);
    expect(deps.runs.get(running)!.status).toBe("running");
    jest.advanceTimersByTime(1_001);
    expect(deps.runs.get(running)).toMatchObject({ status: "cancelled", error: "runner did not confirm cancellation" });
  });

  test("permission and elicitation answers are relayed to the runner holding the run", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const running = addRun(deps, { status: "running", runnerId: "r1" });
    const orphan = addRun(deps, { status: "running", runnerId: "gone" });

    expect((await call("POST", `/api/runs/${running}/permissions/p1`, { optionId: "allow" })).json).toEqual({ ok: true });
    expect((await call("POST", `/api/runs/${running}/permissions/p2`, { optionId: null })).json).toEqual({ ok: true });
    expect(
      (await call("POST", `/api/runs/${running}/elicitations/e1`, { action: "accept", content: { ok: true } })).json,
    ).toEqual({ ok: true });
    expect(link.sent).toEqual([
      { t: "permission.respond", runId: running, requestId: "p1", optionId: "allow" },
      { t: "permission.respond", runId: running, requestId: "p2", optionId: null },
      { t: "elicitation.respond", runId: running, requestId: "e1", action: "accept", content: { ok: true } },
    ]);
    expect((await call("POST", `/api/runs/${running}/elicitations/e2`, { action: "maybe" })).status).toBe(400);
    expect((await call("POST", `/api/runs/${orphan}/permissions/p1`, { optionId: "allow" })).status).toBe(409);
  });

  test("retry: failed run requeues with the step cursor, resets later steps and keeps prior outputs", async () => {
    const deps = testDeps();
    const other = connectRunner(deps, "r0", caps()); // sorts first: would win if the run were not pinned
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const def = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "first" },
        { id: "b", name: "B", kind: "prompt", prompt: "second {{steps.a.output}}" },
        { id: "c", name: "C", kind: "prompt", prompt: "third" },
      ],
    });
    const run = addRun(deps, { definition: def, status: "failed", error: "step b failed", runnerId: "r1" });
    deps.db
      .update(schema.runSteps)
      .set({ status: "succeeded", output: "A out", finishedAt: 1 })
      .where(and(eq(schema.runSteps.runId, run), eq(schema.runSteps.stepId, "a")))
      .run();
    deps.db
      .update(schema.runSteps)
      .set({ status: "failed", output: "B out" })
      .where(and(eq(schema.runSteps.runId, run), eq(schema.runSteps.stepId, "b")))
      .run();
    deps.runs.ingest(run, [{ runId: run, seq: 1, ts: 1, type: "run.status", payload: { status: "running" } }]);

    expect((await call("POST", `/api/runs/${run}/retry`, { fromStepId: "nope" })).status).toBe(400);
    expect((await call("POST", `/api/runs/${run}/retry`, { fromStepId: "c" })).status).toBe(409); // b not succeeded
    expect((await call("POST", `/api/runs/${addRun(deps, { status: "succeeded" })}/retry`, {})).status).toBe(409);
    expect((await call("POST", "/api/runs/missing/retry", {})).status).toBe(404);

    expect((await call("POST", `/api/runs/${run}/retry`, {})).json).toEqual({ ok: true });
    // The kick inside the route re-dispatches the run with its resume payload.
    deps.scheduler.kick();
    const row = deps.runs.get(run)!;
    // Resuming a local_path workspace past step 1 pins the run to the runner that ran it.
    expect(row).toMatchObject({ status: "assigned", runnerId: "r1", error: null, finishedAt: null, resumeFrom: 1, resumeRunnerId: "r1" });
    expect(other.of("job.assign")).toEqual([]);
    expect(eventsAfter(deps, run, 1)).toMatchObject([{ type: "run.status", payload: { status: "queued", resumeFromStepId: "b" } }]);
    const steps = deps.db.select().from(schema.runSteps).where(eq(schema.runSteps.runId, run)).all();
    expect(steps.find((s) => s.stepId === "a")).toMatchObject({ status: "succeeded", output: "A out" });
    expect(steps.find((s) => s.stepId === "b")).toMatchObject({ status: "pending", output: null });
    expect(steps.find((s) => s.stepId === "c")).toMatchObject({ status: "pending", output: null });
    // The retry's own `run.status queued` event continues the transcript's seq.
    expect(deps.runs.maxSeq(run)).toBe(2);
    const assign = link.of("job.assign")[0]!.run;
    expect(assign.resume).toEqual({ fromStepIdx: 1, prior: [{ stepId: "a", output: "A out" }] });
    expect(assign.seqFrom).toBe(3);

    // Double retry (the run is assigned again, non-terminal) is 409.
    expect((await call("POST", `/api/runs/${run}/retry`, {})).status).toBe(409);
  });

  test("retry default cursor: first step that did not succeed, else the last step; cancelled runs too", async () => {
    const deps = testDeps();
    const call = client(deps);
    const def = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "first" },
        { id: "b", name: "B", kind: "prompt", prompt: "second" },
      ],
    });
    // Failed before any step ran (e.g. workspace prep): every step is pending.
    const early = addRun(deps, { definition: def, status: "failed" });
    expect((await call("POST", `/api/runs/${early}/retry`, {})).status).toBe(200);
    expect(deps.runs.get(early)).toMatchObject({ status: "queued", resumeFrom: 0, resumeRunnerId: null });

    // Failed after every step succeeded (e.g. the run's own finalisation): the last step reruns.
    const late = addRun(deps, { definition: def, status: "failed" });
    deps.db.update(schema.runSteps).set({ status: "succeeded" }).where(eq(schema.runSteps.runId, late)).run();
    expect((await call("POST", `/api/runs/${late}/retry`, {})).status).toBe(200);
    expect(deps.runs.get(late)).toMatchObject({ status: "queued", resumeFrom: 1 });

    // A skipped body step (loop stop ended the iteration) counts as done for the cursor.
    const skipped = addRun(deps, { definition: def, status: "failed" });
    deps.db.update(schema.runSteps).set({ status: "skipped", output: "" }).where(eq(schema.runSteps.runId, skipped)).run();
    expect((await call("POST", `/api/runs/${skipped}/retry`, {})).status).toBe(200);
    expect(deps.runs.get(skipped)).toMatchObject({ status: "queued", resumeFrom: 1 });

    // Cancelled mid-run: the interrupted step reruns, earlier outputs stay.
    const cancelled = addRun(deps, { definition: def, status: "cancelled" });
    deps.db
      .update(schema.runSteps)
      .set({ status: "succeeded", output: "A out" })
      .where(and(eq(schema.runSteps.runId, cancelled), eq(schema.runSteps.stepId, "a")))
      .run();
    deps.db
      .update(schema.runSteps)
      .set({ status: "cancelled" })
      .where(and(eq(schema.runSteps.runId, cancelled), eq(schema.runSteps.stepId, "b")))
      .run();
    expect((await call("POST", `/api/runs/${cancelled}/retry`, {})).status).toBe(200);
    expect(deps.runs.get(cancelled)).toMatchObject({ status: "queued", resumeFrom: 1 });
  });

  test("run from here inside a branch the run skipped: only the branch's first step", async () => {
    const deps = testDeps();
    const call = client(deps);
    const definition = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "a" },
        { id: "pick", name: "Pick", kind: "condition", ref: "steps.a.output", op: "truthy", thenEnd: "t2", elseEnd: "e1" },
        { id: "t1", name: "T1", kind: "prompt", prompt: "t1" },
        { id: "t2", name: "T2", kind: "prompt", prompt: "{{steps.t1.output}}" },
        { id: "e1", name: "E1", kind: "prompt", prompt: "e1" },
      ],
    });
    const run = addRun(deps, { definition, status: "failed" });
    const set = (stepId: string, fields: Partial<typeof schema.runSteps.$inferInsert>) =>
      deps.db.update(schema.runSteps).set(fields).where(and(eq(schema.runSteps.runId, run), eq(schema.runSteps.stepId, stepId))).run();
    // The condition took else: the then-block was skipped, the else step failed.
    set("a", { status: "succeeded", output: "" });
    set("pick", { status: "succeeded", output: "", structured: { branch: "else" } });
    set("t1", { status: "skipped" });
    set("t2", { status: "skipped" });
    set("e1", { status: "failed" });

    const mid = await call("POST", `/api/runs/${run}/retry`, { fromStepId: "t2" });
    expect(mid.status).toBe(409);
    expect(mid.json.error).toContain("branch the run did not take");
    // The taken branch can be resumed anywhere; the skipped one from its first step.
    expect((await call("POST", `/api/runs/${run}/retry`, { fromStepId: "t1" })).status).toBe(200);
  });

  test("intervention answers are validated and relayed to the runner holding the run", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const definition = flowDef({
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "go" },
        { id: "gate", name: "Gate", kind: "intervention", message: "review it" },
      ],
    });
    const running = addRun(deps, { status: "running", runnerId: "r1", definition });
    const offline = addRun(deps, { status: "running", runnerId: "gone", definition });

    const ok = await call("POST", `/api/runs/${running}/interventions/req1`, {
      stepId: "gate",
      action: "message",
      session: "agent",
      text: "/review the diff",
    });
    expect(ok.json).toEqual({ ok: true });
    expect(link.of("intervention.respond")[0]).toEqual({
      t: "intervention.respond",
      runId: running,
      requestId: "req1",
      action: "message",
      session: "agent",
      text: "/review the diff",
    });

    // message without text or session → 400, nothing relayed
    const blank = await call("POST", `/api/runs/${running}/interventions/req2`, { stepId: "gate", action: "message", session: "agent", text: "  " });
    expect(blank.status).toBe(400);
    expect(blank.json.errors.join()).toContain("write a message");
    expect((await call("POST", `/api/runs/${running}/interventions/req2`, { stepId: "gate", action: "message", text: "hi" })).status).toBe(400);
    expect(link.sent.length).toBe(1);

    // non-intervention stepId → 400
    expect(
      (await call("POST", `/api/runs/${running}/interventions/req3`, { stepId: "impl", action: "continue" })).status,
    ).toBe(400);
    // action cancel relays without steps
    expect(
      (await call("POST", `/api/runs/${running}/interventions/req4`, { stepId: "gate", action: "cancel" })).json,
    ).toEqual({ ok: true });
    expect(link.of("intervention.respond")[1]).toEqual({
      t: "intervention.respond",
      runId: running,
      requestId: "req4",
      action: "cancel",
    });
    // offline runner → 409
    expect((await call("POST", `/api/runs/${offline}/interventions/req5`, { stepId: "gate", action: "continue" })).status).toBe(409);

    // An ask-loop gate accepts the same answers, plus `repeat` which is forwarded to the runner link.
    const loopDef = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "go" },
        { id: "again", name: "Repeat", kind: "loop", to: "a", maxIterations: 3, stop: { when: "ask" } },
      ],
    });
    const looping = addRun(deps, { status: "running", runnerId: "r1", definition: loopDef });

    const repeat = await call("POST", `/api/runs/${looping}/interventions/req6`, { stepId: "again", action: "repeat" });
    expect(repeat.json).toEqual({ ok: true });
    expect(link.of("intervention.respond").at(-1)).toEqual({
      t: "intervention.respond",
      runId: looping,
      requestId: "req6",
      action: "repeat",
    });

    // `repeat` on a plain intervention step is rejected with 400 and not relayed.
    const plain = await call("POST", `/api/runs/${running}/interventions/req7`, { stepId: "gate", action: "repeat" });
    expect(plain.status).toBe(400);
    // Still only the earlier message + cancel + ask-loop repeat answers; the rejected one was not relayed.
    expect(link.of("intervention.respond")).toHaveLength(3);

    // A non-ask loop step is not an intervention gate.
    const maxLoop = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "go" },
        { id: "spin", name: "Spin", kind: "loop", to: "a", maxIterations: 3 },
      ],
    });
    const maxing = addRun(deps, { status: "running", runnerId: "r1", definition: maxLoop });
    expect(
      (await call("POST", `/api/runs/${maxing}/interventions/req8`, { stepId: "spin", action: "continue" })).status,
    ).toBe(400);
  });

  test("a gate with choices needs a valid choice on continue, and only there", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const definition = flowDef({
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "go" },
        { id: "gate", name: "Gate", kind: "intervention", choices: [{ id: "approve", label: "Approve" }, { id: "fix", label: "Fix" }] },
        { id: "plain", name: "Plain", kind: "intervention" },
      ],
    });
    const running = addRun(deps, { status: "running", runnerId: "r1", definition });
    const post = (body: Record<string, unknown>) => call("POST", `/api/runs/${running}/interventions/req`, body);

    const missing = await post({ stepId: "gate", action: "continue" });
    expect(missing.status).toBe(400);
    expect(missing.json.error).toBe(`Step "gate" requires a choice (approve, fix)`);
    expect((await post({ stepId: "gate", action: "continue", choice: "redo" })).status).toBe(400);
    expect((await post({ stepId: "plain", action: "continue", choice: "fix" })).status).toBe(400);
    expect((await post({ stepId: "gate", action: "message", session: "agent", text: "why?", choice: "fix" })).status).toBe(400);
    expect(link.of("intervention.respond")).toHaveLength(0);

    // Chat and cancel need no choice; a valid pick is forwarded.
    expect((await post({ stepId: "gate", action: "message", session: "agent", text: "why?" })).json).toEqual({ ok: true });
    expect((await post({ stepId: "gate", action: "continue", choice: "fix" })).json).toEqual({ ok: true });
    expect(link.of("intervention.respond").at(-1)).toEqual({ t: "intervention.respond", runId: running, requestId: "req", action: "continue", choice: "fix" });
  });

  test("bound inputs set the run's own definition; bad values are 400 inputs.<key> errors", async () => {
    const deps = testDeps();
    const call = client(deps);
    const created = await call("POST", "/api/flows", {
      name: "Params",
      inputs: [
        { key: "model", label: "Model", type: "model", required: false },
        { key: "repo", label: "Repo", type: "path", required: false },
        { key: "net", label: "Network", type: "select", required: false, options: [{ value: "gateway_only" }, { value: "allowlist" }] },
        { key: "mem", label: "Memory", type: "number", required: false },
      ],
      workspace: { kind: "local_path", path: "/Users/me/Documents/repo" },
      harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
      bindings: { "harness.model": "model", "workspace.path": "repo", "sandbox.network.mode": "net", "sandbox.memoryMb": "mem" },
      steps: [{ id: "impl", name: "Implement", kind: "prompt", prompt: "go" }],
    });
    expect(created.status).toBe(201);
    const flow = created.json as FlowRow;
    const start = (inputs: Record<string, string>) => call("POST", `/api/flows/${flow.id}/runs`, { inputs });

    const ok = await start({ model: "openai/gpt-5", repo: "/Users/me/Documents/other", net: "allowlist", mem: "8192" });
    expect(ok.status).toBe(201);
    expect((ok.json as RunRow).inputs).toEqual({ model: "openai/gpt-5", repo: "/Users/me/Documents/other", net: "allowlist", mem: 8192 });
    const def = deps.runs.get((ok.json as RunRow).id)!.definition;
    expect(def.harness.model).toBe("openai/gpt-5");
    expect(def.workspace).toMatchObject({ kind: "local_path", path: "/Users/me/Documents/other" });
    expect(def.sandbox).toMatchObject({ network: { mode: "allowlist" }, memoryMb: 8192 });
    expect(def.bindings).toBeUndefined();

    // Empty inputs keep the flow's own values.
    const plain = await start({});
    expect(plain.status).toBe(201);
    const plainDef = deps.runs.get((plain.json as RunRow).id)!.definition;
    expect(plainDef.harness.model).toBe("anthropic/claude-sonnet-4-5");
    expect(plainDef.workspace).toMatchObject({ path: "/Users/me/Documents/repo" });

    expect(await start({ repo: "relative/dir" })).toEqual({ status: 400, json: { errors: ["inputs.repo: must be an absolute path"] } });
    expect(await start({ net: "open" })).toEqual({ status: 400, json: { errors: ["inputs.net: must be one of gateway_only, allowlist"] } });
    expect(await start({ mem: "lots" })).toEqual({ status: 400, json: { errors: ["inputs.mem: must be a number"] } });
    // Parses as a number but breaks the flow once written into the field (memoryMb must be an integer).
    const broken = await start({ mem: "1.5" });
    expect(broken.status).toBe(400);
    expect(broken.json.errors).toHaveLength(1);
    expect(broken.json.errors[0]).toStartWith("inputs.mem: sandbox.memoryMb: ");
  });
});

afterEach(() => {
  jest.useRealTimers();
});

describe("run models API", () => {
  const models = { model: "anthropic/claude-opus-4-1", modelRoles: { task: "anthropic/claude-haiku-4-5" } };
  const harnessOf = (deps: AppDeps, id: string) => deps.runs.get(id)!.definition.harness;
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

  test("a queued run stores the models and its job.assign carries them", async () => {
    const deps = testDeps();
    const call = client(deps);
    const run = addRun(deps);
    const res = await call("PUT", `/api/runs/${run}/models`, models);
    expect(res.status).toBe(200);
    expect((res.json as RunRow).definition.harness).toEqual({ id: "omp", ...models });
    const link = connectRunner(deps, "r1", caps());
    deps.scheduler.kick();
    expect(link.of("rpc.call")).toEqual([]);
    expect(link.of("job.assign")[0]!.run.definition.harness).toEqual({ id: "omp", ...models });
  });

  test("a running run switches on its runner first; the stored models follow only once it accepted", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const run = addRun(deps, { status: "running", runnerId: "r1" });
    const before = harnessOf(deps, run);

    const sent = nextRpc(link);
    const accepted = call("PUT", `/api/runs/${run}/models`, models);
    const rpc = await sent;
    expect(rpc).toMatchObject({ method: "job.setModels", params: { runId: run, models } });
    expect(harnessOf(deps, run)).toEqual(before);
    deps.hub.resolveRpc("r1", rpc.rpcId, { ok: true, result: { applied: "restart" } });
    expect((await accepted).status).toBe(200);
    expect(harnessOf(deps, run)).toEqual({ id: "omp", ...models });

    // A runner error leaves the stored models as they were.
    const sentAgain = nextRpc(link);
    const rejected = call("PUT", `/api/runs/${run}/models`, { model: "x/y" });
    deps.hub.resolveRpc("r1", (await sentAgain).rpcId, { ok: false, error: "Run is not running on this runner" });
    const failed = await rejected;
    expect(failed).toEqual({ status: 502, json: { error: "Runner did not switch models: Run is not running on this runner" } });
    expect(harnessOf(deps, run)).toEqual({ id: "omp", ...models });
  });

  test("the runner's run.models event stores the models even when the call that asked for them timed out", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const run = addRun(deps, { status: "running", runnerId: "r1" });
    const sent = nextRpc(link);
    const asked = call("PUT", `/api/runs/${run}/models`, models);
    await sent;
    // The runner applied the switch, but its answer is lost: the hub fails the call as if the runner went away.
    deps.hub.detachRunner("r1", link);
    expect((await asked).status).toBe(409);
    expect(harnessOf(deps, run)).toEqual({ id: "omp", model: "anthropic/claude-sonnet-4-5" });

    const event = { runId: run, seq: 1, ts: 1, type: "run.models", stepId: "impl", payload: { models, applied: "restart" } } as const;
    deps.runs.ingest(run, [event]);
    expect(harnessOf(deps, run)).toEqual({ id: "omp", ...models });
    // A replayed duplicate changes nothing.
    deps.runs.ingest(run, [event]);
    expect(harnessOf(deps, run)).toEqual({ id: "omp", ...models });
  });

  test("a late run.models event leaves a finished run's models alone (they were saved for its retry)", async () => {
    const deps = testDeps();
    const call = client(deps);
    const run = addRun(deps, { status: "failed", runnerId: "r1", error: "runner_lost" });
    expect((await call("PUT", `/api/runs/${run}/models`, { model: "x/b" })).status).toBe(200);
    // The lost runner reconnects and replays the switch it applied before the run failed.
    deps.runs.ingest(run, [{ runId: run, seq: 1, ts: 1, type: "run.models", stepId: "impl", payload: { models, applied: "live" } }]);
    expect(harnessOf(deps, run)).toEqual({ id: "omp", model: "x/b" });
  });

  test("offline runners and succeeded runs refuse; bad bodies are 400", async () => {
    const deps = testDeps();
    const call = client(deps);
    const offline = addRun(deps, { status: "running", runnerId: "gone" });
    expect(await call("PUT", `/api/runs/${offline}/models`, models)).toEqual({ status: 409, json: { error: "Runner offline" } });
    const done = addRun(deps, { status: "succeeded" });
    expect((await call("PUT", `/api/runs/${done}/models`, models)).status).toBe(409);
    expect((await call("PUT", "/api/runs/missing/models", models)).status).toBe(404);
    expect((await call("PUT", `/api/runs/${done}/models`, {})).status).toBe(400);
    const reserved = await call("PUT", `/api/runs/${done}/models`, { model: "x/y", modelRoles: { default: "x/z" } });
    expect(reserved).toEqual({ status: 400, json: { errors: ["modelRoles.default: set model instead"] } });
  });

  test("a failed run stores the models and its retry runs with them", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);
    const run = addRun(deps, { status: "failed", runnerId: "r1" });
    expect((await call("PUT", `/api/runs/${run}/models`, models)).status).toBe(200);
    expect(link.of("rpc.call")).toEqual([]);
    expect((await call("POST", `/api/runs/${run}/retry`, {})).status).toBe(200);
    expect(link.of("job.assign")[0]!.run.definition.harness).toEqual({ id: "omp", ...models });
  });
});

describe("runners API", () => {
  test("fs relay: result, remote error → 400, timeout → 504, offline → 404", async () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const call = client(deps);

    const ok = call("GET", "/api/runners/r1/fs?path=/Users/me/Documents");
    const req = link.of("rpc.call")[0]!; // sent synchronously by the route
    expect(req.params).toEqual({ path: "/Users/me/Documents" });
    deps.hub.resolveRpc("r1", req.rpcId, { ok: true, result: { path: "/Users/me/Documents", entries: [] } });
    expect(await ok).toEqual({ status: 200, json: { path: "/Users/me/Documents", entries: [] } });

    const denied = call("GET", "/api/runners/r1/fs?path=/etc");
    deps.hub.resolveRpc("r1", link.of("rpc.call")[1]!.rpcId, { ok: false, error: "Path outside allowedRoots" });
    expect(await denied).toEqual({ status: 400, json: { error: "Path outside allowedRoots" } });

    jest.useFakeTimers();
    connectRunner(deps, "r2", caps()); // never answers
    const slow = call("GET", "/api/runners/r2/fs");
    jest.advanceTimersByTime(FS_LIST_TIMEOUT_MS + 1);
    expect(await slow).toEqual({ status: 504, json: { error: "runner did not answer fs.list within 10s" } });
    jest.useRealTimers();

    expect((await call("GET", "/api/runners/nobody/fs")).status).toBe(404);
    deps.hub.detachRunner("r1", link);
    expect((await call("GET", "/api/runners/r1/fs")).json).toEqual({ error: "Runner offline" });
  });

  test("runner list and catalog only merge online runners", async () => {
    const deps = testDeps();
    connectRunner(
      deps,
      "r1",
      caps({ labels: ["mac"], models: [{ id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" }], skills: [{ name: "review", description: "Review code" }] }),
      { labels: ["laptop"] },
    );
    connectRunner(
      deps,
      "r2",
      caps({
        models: [
          { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
          { id: "litellm/glm-5.3", name: "GLM 5.3" },
        ],
        skills: [{ name: "review", description: "other" }, { name: "sec", description: "Security" }],
      }),
    );
    connectRunner(deps, "r3", caps({ commands: [{ name: "stale", description: "" }] }), { lastSeenAt: 0 });
    addRun(deps, { status: "running", runnerId: "r1" });
    const call = client(deps);

    const runners = (await call("GET", "/api/runners")).json;
    expect(runners.map((r: { id: string; online: boolean; runningJobs: number }) => [r.id, r.online, r.runningJobs])).toEqual([
      ["r1", true, 1],
      ["r2", true, 0],
      ["r3", false, 0],
    ]);
    expect(runners[0].labels).toEqual(["laptop", "mac"]);

    const catalog = (await call("GET", "/api/catalog")).json as Catalog;
    expect(catalog).toEqual({
      skills: [
        { name: "review", description: "Review code", runnerIds: ["r1", "r2"] },
        { name: "sec", description: "Security", runnerIds: ["r2"] },
      ],
      commands: [],
      models: [
        { id: "anthropic/claude-sonnet-4-5", name: "Claude Sonnet 4.5" },
        { id: "litellm/glm-5.3", name: "GLM 5.3" },
      ],
    });
  });

  test("DELETE of an unknown runner is a 404", async () => {
    expect(await client(testDeps())("DELETE", "/api/runners/nobody")).toEqual({ status: 404, json: { error: "Runner not found" } });
  });

  test("DELETE revokes the token, cancels and fails held runs, fails pinned retries and closes the link", async () => {
    const deps = testDeps();
    const { runnerId, token } = registerRunner(deps.db, { name: "laptop", labels: [], ownerUserId: null });
    const link = new FakeLink();
    deps.hub.attachRunner(runnerId, link);
    deps.hub.setReplayed(link, true);
    const held = addRun(deps, { status: "running", runnerId });
    const pinned = addRun(deps, { status: "queued", resumeRunnerId: runnerId });
    const call = client(deps);

    expect((await call("DELETE", `/api/runners/${runnerId}`)).status).toBe(204);

    expect(link.of("job.cancel")).toEqual([{ t: "job.cancel", runId: held }]);
    expect(link.closed).toEqual({ code: 4401, reason: "runner deleted" });
    expect(deps.hub.isConnected(runnerId)).toBe(false);
    expect(deps.runs.get(held)).toMatchObject({ status: "failed", error: "runner_deleted" });
    expect(deps.runs.get(pinned)).toMatchObject({ status: "failed", error: "resume_runner_deleted" });
    expect((await call("GET", "/api/runners")).json).toEqual([]);
    expect(authenticateRunner(deps, `Bearer ${token}`)).toBeNull();
  });

  test("DELETE fails a pending fs RPC as offline", async () => {
    const deps = testDeps();
    connectRunner(deps, "r1", caps());
    const call = client(deps);
    const pending = call("GET", "/api/runners/r1/fs?path=/Users/me/Documents");
    expect((await call("DELETE", "/api/runners/r1")).status).toBe(204);
    expect(await pending).toEqual({ status: 404, json: { error: "Runner offline" } });
  });

  test("unknown API paths are JSON 404s and the SPA hint is served when the UI is not built", async () => {
    const app = createApp(testDeps());
    const api = await app.request("/api/nope");
    expect(api.status).toBe(404);
    expect(await api.json()).toEqual({ error: "Not found" });
    const page = await app.request("/runs/123");
    expect(await page.text()).toContain("Web UI not built");
  });
});
