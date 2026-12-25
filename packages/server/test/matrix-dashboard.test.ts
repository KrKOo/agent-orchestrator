import { describe, expect, spyOn, test } from "bun:test";
import type { RunEvent } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { schema } from "../src/db";
import { createApp } from "../src/app";
import type { AppDeps } from "../src/deps";
import { dispatchManagerTool } from "../src/manager-tools";
import { MatrixService } from "../src/matrix";
import { type Clock, COALESCE_MS, EDIT_INTERVAL_MS } from "../src/matrix-dashboard";
import { CONTENT_MAX_BYTES } from "../src/matrix-format";
import { DASHBOARD_MAX_BYTES, DASHBOARD_RUNS_MAX, DASHBOARD_TASKS_MAX, dashboardView, type RunOverview, type TaskOverview } from "../src/matrix-view";
import { approveRun, retryRun } from "../src/run-ops";
import { RunnerSession } from "../src/ws/runner";
import { addRun, addTask, caps, connectRunner, flowDef, testDeps } from "./helpers";
import { ALICE, BOT, MATRIX, ROOM } from "./matrix-helpers";

const OTHER_ROOM = "!other:ex.org";
const MIN = 60_000;
const HOSTILE = "*x*\n2. <b>fake</b> [a](https://evil.test) `!deny` @bob:ex.org #room:ex.org localhost:3000/x \u202egnp";

/** Lets everything that waits for no timer finish. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

class FakeClock implements Clock {
  private t = 0;
  private wall = Date.now();
  private timers: { at: number; fn: () => void }[] = [];
  now = (): number => this.wall + this.t;
  monotonic = (): number => this.t;
  /** Sets the host's clock, as a time correction does; timers go on. */
  shift(ms: number): void {
    this.wall += ms;
  }
  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.t + ms, fn };
    this.timers.push(timer);
    return () => void (this.timers = this.timers.filter((x) => x !== timer));
  }
  get pending(): number {
    return this.timers.length;
  }
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      await settle();
      const next = this.timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.timers = this.timers.filter((x) => x !== next);
      this.t = Math.max(this.t, next.at);
      next.fn();
    }
    this.t = end;
  }
}

interface Content {
  msgtype: string;
  body: string;
  formatted_body: string;
  "m.mentions": unknown;
  "m.new_content"?: Content;
  "m.relates_to"?: { rel_type: string; event_id: string };
}
interface Request {
  roomId: string;
  txnId: string;
  content: Content;
  at: number;
  /** The event the request edits. */
  edits: string | undefined;
}

/** A bot on a fake homeserver; `hs.answer` may answer a send itself, else it is accepted as `$e<n>`. */
function world(opts: { deps?: AppDeps; clock?: FakeClock } = {}) {
  const deps = opts.deps ?? testDeps({ config: { matrix: MATRIX } });
  const clock = opts.clock ?? new FakeClock();
  const requests: Request[] = [];
  const syncs: unknown[] = [];
  const hs: { answer?: (r: Request) => Response | Promise<Response> | undefined } = {};
  const fetchFn = async (input: string | URL | globalThis.Request, init: RequestInit = {}): Promise<Response> => {
    const { pathname } = new URL(String(input));
    if (pathname.endsWith("/sync")) {
      const next = syncs.shift();
      if (next !== undefined) return Response.json(next);
      const hang = Promise.withResolvers<Response>();
      init.signal!.addEventListener("abort", () => hang.reject(init.signal!.reason), { once: true });
      return hang.promise;
    }
    const content = JSON.parse(String(init.body)) as Content;
    const [, room, txnId] = /\/rooms\/([^/]+)\/send\/m\.room\.message\/([^/]+)$/.exec(pathname)!;
    const roomId = decodeURIComponent(room!);
    const request = { roomId, txnId: txnId!, content, at: clock.now(), edits: content["m.relates_to"]?.event_id };
    const n = requests.push(request);
    return (await hs.answer?.(request)) ?? Response.json({ event_id: `$e${n}` });
  };
  const svc = new MatrixService(deps, { fetch: fetchFn as typeof fetch, clock, retryMs: 1 });
  let events = 0;
  const say = async (body: string, roomId = ROOM): Promise<void> => {
    await svc.handleMessage({ roomId, eventId: `$in${++events}`, sender: ALICE, body, msgtype: "m.text" });
    await settle();
  };
  const edits = (eventId?: string): Request[] => requests.filter((r) => r.edits !== undefined && (eventId === undefined || r.edits === eventId));
  /** What the message `eventId` shows now, as plain text. */
  const shown = (eventId = "$e1"): string => edits(eventId).at(-1)?.content["m.new_content"]!.body ?? requests[Number(eventId.slice(2)) - 1]!.content.body;
  return { deps, clock, svc, say, hs, requests, syncs, edits, shown };
}

const record = (deps: AppDeps): unknown => {
  const row = deps.db.select().from(schema.matrixState).where(eq(schema.matrixState.key, "dashboard")).get();
  return row && JSON.parse(row.value);
};
const proxyPage = (status: number) => new Response("<html><h1>Not here</h1></html>", { status });
const errcode = (status: number, code: string, extra: object = {}) => Response.json({ errcode: code, ...extra }, { status });

function ingest(deps: AppDeps, runId: string, ...events: [type: RunEvent["type"], payload: object, stepId?: string][]): void {
  const seq = deps.runs.maxSeq(runId);
  deps.runs.ingest(
    runId,
    events.map(([type, payload, stepId], i) => ({ runId, seq: seq + 1 + i, ts: Date.now(), type, payload, ...(stepId ? { stepId } : {}) }) as RunEvent),
  );
}

describe("!dashboard", () => {
  test("posts one message: tasks needing the user first, active runs with status, step and age, ended ones as counts", async () => {
    const { deps, clock, say, requests } = world();
    const now = clock.now();
    const busy = addTask(deps, { id: "01JBUSYAAAAAAAAAAAAAAAAAAA", title: "Improve login", createdAt: 2 });
    const step = flowDef().steps[0]!;
    addRun(deps, { taskId: busy, role: "worker", status: "running", name: "Fix form", startedAt: now - 12 * MIN });
    deps.db.update(schema.runSteps).set({ status: "running" }).where(eq(schema.runSteps.stepId, step.id)).run();
    addRun(deps, { taskId: busy, role: "worker", status: "succeeded", finishedAt: now });
    addRun(deps, { taskId: busy, role: "worker", status: "failed", finishedAt: now });
    const asked = addTask(deps, { id: "01JASKEDAAAAAAAAAAAAAAAAAA", title: "Update docs", status: "needs_input", createdAt: 1 });
    addTask(deps, { title: "Closed", status: "done" });
    addTask(deps, { title: "Stored away", status: "archived" });

    await say("!dashboard");
    expect(requests).toHaveLength(1);
    const { body, msgtype, formatted_body } = requests[0]!.content;
    const time = new Date(now).toISOString();
    expect(body).toBe(
      [
        "Dashboard\n2 active tasks · 1 needs you",
        `Update docs · id ${asked.slice(0, 8)}\n❗ needs you: the manager waits for your message\nNext: !use ${asked.slice(0, 8)}, then send a message here\nRuns: none yet`,
        `Improve login · id ${busy.slice(0, 8)}\n🟢 active: working\n• Fix form: ▶️ running for 12 min · Step 1 of 3: ${step.name}\nEnded runs: 1 finished · 1 failed`,
        `Last updated: ${time.slice(0, 10)} ${time.slice(11, 16)}Z (UTC). Times above are as of then.`,
      ].join("\n\n"),
    );
    // No notification, and nothing in it is presented as a pull request.
    expect(msgtype).toBe("m.notice");
    expect(formatted_body).toContain("<strong>Improve login</strong>");
    expect(body).not.toMatch(/pull request/i);
  });

  test("the message is edited when a task or a run changes, with a fallback and without mentions", async () => {
    const { deps, clock, say, requests, edits, shown } = world();
    await say("!dashboard");
    expect(shown()).toStartWith("Dashboard\nThere are no active tasks.");
    await clock.advance(EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(0);

    const id = addTask(deps, { title: "Login" });
    /** Makes a change and returns the text the message has once it was edited. */
    const after = async (change: () => unknown): Promise<string> => {
      const before = edits().length;
      change();
      await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
      expect(edits()).toHaveLength(before + 1);
      return shown();
    };
    expect(await after(() => deps.tasks.update(id, { title: "Better login" }))).toContain("1 active task\n\nBetter login");
    const { content } = edits()[0]!;
    expect(content["m.relates_to"]).toEqual({ rel_type: "m.replace", event_id: "$e1" });
    const next = content["m.new_content"]!;
    expect(content.body).toBe(`* ${next.body}`);
    expect(content.formatted_body).toBe(`* ${next.formatted_body}`);
    for (const c of [content, next]) {
      expect(c.msgtype).toBe("m.notice");
      expect(c["m.mentions"]).toEqual({ user_ids: [], room: false });
    }

    const run = addRun(deps, { taskId: id, role: "worker", status: "awaiting_approval", interventionHandler: "user", name: "Fix form" });
    expect(await after(() => deps.tasks.publishRun(id, run))).toContain("• Fix form: 🔑 needs approval · created");
    // Approved and assigned: no run event reports either.
    expect(await after(() => approveRun(deps, run, "test"))).toContain("⏳ queued");
    connectRunner(deps, "r1", caps());
    expect(await after(() => deps.scheduler.kick())).toContain("🚀 starting");
    const [first, second] = flowDef().steps;
    expect(await after(() => ingest(deps, run, ["run.status", { status: "running" }], ["step.started", {}, first!.id]))).toMatch(
      new RegExp(`▶️ running for \\d+ s · Step 1 of 3: ${first!.name}`),
    );
    expect(await after(() => ingest(deps, run, ["step.finished", { status: "succeeded" }, first!.id], ["step.started", {}, second!.id]))).toContain("Step 2 of 3");
    const permission = { requestId: "p1", toolCall: { title: "Edit" }, options: [] };
    expect(await after(() => ingest(deps, run, ["acp.permission_request", permission, second!.id]))).toContain(
      `❗ needs you: a run waits for you\nNext: !requests ${id.slice(0, 8)}\n• Fix form: ✋ waiting for you`,
    );
    expect(await after(() => ingest(deps, run, ["acp.permission_resolved", { requestId: "p1", optionId: null }]))).toContain("▶️ running");
    // The runner's last events were lost: only `job.finished` ends the run.
    expect(await after(() => deps.runs.finish(run, "succeeded"))).toContain("Ended runs: 1 finished");
    expect(await after(() => deps.tasks.append({ taskId: id, role: "manager", text: "Ship?", choices: [{ id: "y", label: "Yes" }] }))).toContain(
      "❗ needs you: the manager asked you a question",
    );
    expect(await after(() => deps.tasks.update(id, { status: "done" }))).toContain("There are no active tasks.");
    expect(await after(() => deps.tasks.update(id, { status: "active" }))).toContain("Better login");
    expect(await after(() => deps.tasks.update(id, { status: "archived" }))).toContain("There are no active tasks.");
    expect(requests).toHaveLength(edits().length + 1);
  });

  test("a created task appears", async () => {
    const { deps, clock, say, edits, shown } = world();
    const { settings } = deps.tasks.get(addTask(deps, { status: "done" }))!;
    await say("!dashboard");
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(shown()).toContain("There are no active tasks.");
    deps.tasks.create({ title: "Brand new", message: "Do it", settings }, null);
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(shown()).toContain("1 active task\n\nBrand new · id ");
  });

  test("a run's late name, its end and its retry are shown", async () => {
    const { deps, clock, say, shown } = world();
    const id = addTask(deps, { title: "Login" });
    const run = addRun(deps, { taskId: id, role: "worker", status: "running", startedAt: clock.now() });
    await say("!dashboard");
    expect(shown()).toContain("• test flow: ▶️ running");
    ingest(deps, run, ["run.name", { name: "Fix form" }]);
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(shown()).toContain("• Fix form: ▶️ running");
    ingest(deps, run, ["run.status", { status: "failed" }]);
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(shown()).toContain("Ended runs: 1 failed");
    expect(shown()).not.toContain("• Fix form");
    expect(retryRun(deps, run).ok).toBe(true);
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(shown()).toContain("• Fix form: ⏳ queued (retried)");
    expect(shown()).not.toContain("Ended runs");
  });

  test("a step that a loop repeats is shown again as the current one", async () => {
    const { deps, clock, say, shown } = world();
    const id = addTask(deps, { title: "Login" });
    const definition = flowDef({
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "do it" },
        { id: "review", name: "Review", kind: "prompt", prompt: "check it" },
        { id: "again", name: "Again", kind: "loop", to: "impl", maxIterations: 3 },
      ],
    });
    const run = addRun(deps, { taskId: id, role: "worker", status: "running", startedAt: clock.now(), definition });
    const done = { status: "succeeded" };
    ingest(deps, run, ["step.started", {}, "impl"], ["step.finished", done, "impl"], ["step.started", {}, "review"]);
    await say("!dashboard");
    expect(shown()).toContain("Step 2 of 3: Review");
    ingest(
      deps,
      run,
      ["step.finished", done, "review"],
      ["step.started", {}, "again"],
      ["step.finished", done, "again"],
      ["loop.repeat", { toStepId: "impl", iteration: 2, maxIterations: 3, stepIds: ["impl", "review"] }, "again"],
      ["step.started", { iteration: 2 }, "impl"],
    );
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(shown()).toContain("Step 1 of 3: Implement");
  });

  test("a run the manager starts appears", async () => {
    const { deps, clock, say, edits, shown } = world();
    const id = addTask(deps, { title: "Login" });
    const manager = addRun(deps, { taskId: id, role: "manager", status: "running" });
    const definition = flowDef({
      name: "Look around",
      workspace: { kind: "local_path", path: "/Users/me/Documents/repo", isolation: "direct", access: "ro" },
      steps: [{ id: "p", name: "P", kind: "prompt", prompt: "look" }],
    });
    deps.db.insert(schema.flows).values({ id: "look", name: definition.name, definition, version: 1, createdAt: 1, updatedAt: 1 }).run();
    await say("!dashboard");
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(shown()).toContain("Runs: none yet");
    await dispatchManagerTool(deps, manager, { name: "start_run", args: { flowId: "look" } });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(shown()).toContain("• Look around: ⏳ queued");
  });

  test("taking a run over and handing it back shows who has to answer", async () => {
    const { deps, clock, say, shown } = world();
    const id = addTask(deps, { title: "Login" });
    addRun(deps, { taskId: id, role: "manager", status: "running" });
    const run = addRun(deps, { taskId: id, role: "worker", status: "running", interventionHandler: "manager", name: "Fix form" });
    ingest(deps, run, ["acp.permission_request", { requestId: "p1", toolCall: { title: "Edit" }, options: [] }, flowDef().steps[0]!.id]);
    await say("!dashboard");
    expect(shown()).toContain("• Fix form: ✋ waiting for the manager");
    const app = createApp(deps);
    for (const [handler, text] of [["user", "waiting for you"], ["manager", "waiting for the manager"]] as const) {
      const res = await app.request(`/api/runs/${run}/handler`, {
        method: "PUT",
        body: JSON.stringify({ handler }),
        headers: { "Content-Type": "application/json" },
      });
      expect(res.status).toBe(200);
      await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
      expect(shown()).toContain(`• Fix form: ✋ ${text}`);
    }
  });

  test("a run its runner had no slot for is shown as queued again", async () => {
    const { deps, clock, say, edits, shown } = world();
    const id = addTask(deps, { title: "Login" });
    const link = connectRunner(deps, "r1", caps());
    const run = addRun(deps, { taskId: id, role: "worker", status: "assigned", runnerId: "r1", name: "Fix form" });
    await say("!dashboard");
    await clock.advance(EDIT_INTERVAL_MS);
    expect(shown()).toContain("• Fix form: 🚀 starting");
    await new RunnerSession(deps, "r1", link).handle(JSON.stringify({ t: "job.rejected", runId: run, reason: "Runner at capacity", retryable: true }));
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(shown()).toContain("• Fix form: ⏳ queued");
  });

  test("a burst becomes one edit with the last state; the next edit keeps its distance", async () => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    for (let i = 0; i < 50; i++) deps.tasks.update(id, { title: `T${i}` });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(shown()).toContain("T49");

    // Changes while an edit is on its way: never a second one at the same time, and the last change wins.
    const gate = Promise.withResolvers<Response>();
    let inFlight = 0;
    hs.answer = async () => {
      expect(++inFlight).toBe(1);
      const res = await gate.promise;
      inFlight--;
      return res.clone();
    };
    deps.tasks.update(id, { title: "while waiting" });
    await clock.advance(EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(2);
    for (let i = 0; i < 50; i++) {
      deps.tasks.update(id, { title: `U${i}` });
      await clock.advance(1_000);
    }
    expect(edits()).toHaveLength(2);
    gate.resolve(Response.json({ event_id: "$x" }));
    await clock.advance(EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(3);
    expect(shown()).toContain("U49");
    const times = edits().map((r) => r.at);
    expect(times[1]! - times[0]!).toBeGreaterThanOrEqual(EDIT_INTERVAL_MS);
    expect(times[2]! - times[1]!).toBeGreaterThanOrEqual(EDIT_INTERVAL_MS);
    await clock.advance(10 * EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(3);
    expect(clock.pending).toBe(0);
  });

  test("events and status changes of an assistant run do not touch the dashboard", async () => {
    const { deps, clock, say, edits } = world();
    const taskId = addTask(deps, { title: "T" });
    await say("!dashboard");
    await clock.advance(EDIT_INTERVAL_MS);
    const chat = addRun(deps, { role: "assistant", conversationId: "c1", status: "assigned" });
    const normal = addRun(deps, { taskId, role: "worker", status: "assigned" });
    for (const [runId, updates] of [[chat, 0], [normal, 1]] as const) {
      // A pending timer is a refresh that was asked for, also one that would find nothing new to show.
      deps.hub.publishRunChange(runId);
      expect(clock.pending).toBe(updates);
      await clock.advance(EDIT_INTERVAL_MS);
      expect(clock.pending).toBe(0);
      ingest(deps, runId, ["run.status", { status: "running" }]);
      expect(clock.pending).toBe(updates);
      await clock.advance(EDIT_INTERVAL_MS);
      expect(clock.pending).toBe(0);
      if (runId === chat) expect(edits()).toHaveLength(0);
    }
    expect(edits().length).toBeGreaterThan(0);
  });

  test("a host clock set back holds up no edit; the message shows the corrected time", async () => {
    const { deps, clock, say, edits, shown } = world();
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    deps.tasks.update(id, { title: "one" });
    clock.shift(-30 * MIN);
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(shown()).toContain("one");
    expect(shown()).toContain(`${new Date(clock.now()).toISOString().slice(11, 16)}Z (UTC)`);
    deps.tasks.update(id, { title: "two" });
    clock.shift(-30 * MIN);
    await clock.advance(EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(2);
    expect(shown()).toContain("two");
  });

  test("ages, the update time and changes that are not shown cause no edit", async () => {
    const { deps, clock, say, edits, shown } = world();
    const first = addTask(deps, { title: "First", createdAt: 1 });
    addTask(deps, { title: "Second", createdAt: 2 });
    addRun(deps, { taskId: first, role: "worker", status: "running", startedAt: clock.now() });
    await say("!dashboard");
    await clock.advance(90 * MIN);
    // Bumps `updatedAt`, which orders `!tasks`, and is changed back within one burst.
    deps.tasks.update(first, { title: "First" });
    deps.tasks.update(first, { title: "Other" });
    deps.tasks.update(first, { title: "First" });
    await clock.advance(90 * MIN);
    expect(edits()).toHaveLength(0);
    // With the next real change the ages are current again.
    deps.tasks.update(first, { title: "Changed" });
    await clock.advance(COALESCE_MS);
    expect(shown()).toContain("running for 3 h");
  });

  test("changes that are not shown cause few reads; one that is shown follows after the pause, which holds back nothing else", async () => {
    const { deps, clock, say, edits, shown } = world();
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    // Every read of the state asks for the open requests once.
    const reads = spyOn(deps.manager, "unansweredRequestsOf");
    for (let i = 0; i < 55; i++) {
      deps.tasks.update(id, { title: "T" });
      await clock.advance(1_000);
    }
    expect(reads.mock.calls.length).toBeGreaterThan(0);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(6);
    expect(edits()).toHaveLength(0);

    await say("!dashboard");
    await clock.advance(0);
    expect(shown("$e1")).toContain("no longer updated");
    deps.tasks.update(id, { title: "Changed" });
    await clock.advance(COALESCE_MS);
    expect(edits("$e2")).toHaveLength(0);
    await clock.advance(EDIT_INTERVAL_MS);
    expect(shown("$e2")).toContain("Changed");
  });

  test("a new call in any room replaces the live message, which gets one last edit", async () => {
    const { deps, clock, say, edits, requests } = world();
    const id = addTask(deps, { title: "Login" });
    await say("!dashboard");
    await say("!dashboard", OTHER_ROOM);
    await clock.advance(0);
    expect(requests.map((r) => [r.roomId, r.edits])).toEqual([[ROOM, undefined], [OTHER_ROOM, undefined], [ROOM, "$e1"]]);
    expect(edits("$e1")[0]!.content["m.new_content"]!.body).toBe("Dashboard\nThis dashboard is no longer updated: a newer one replaced it. !dashboard posts a new one.");
    expect(record(deps)).toEqual({ live: { roomId: OTHER_ROOM, eventId: "$e2" }, closing: [], pending: [] });
    for (let i = 0; i < 3; i++) {
      deps.tasks.update(id, { title: `Login ${i}` });
      await clock.advance(EDIT_INTERVAL_MS);
    }
    expect(edits("$e1")).toHaveLength(1);
    expect(edits("$e2").length).toBeGreaterThanOrEqual(3);
  });

  test("a refused last edit is not tried again, and the new dashboard works", async () => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "Login" });
    hs.answer = (r) => (r.edits === "$e1" ? errcode(403, "M_FORBIDDEN") : undefined);
    await say("!dashboard");
    await say("!dashboard");
    deps.tasks.update(id, { title: "Changed" });
    await clock.advance(2 * EDIT_INTERVAL_MS);
    expect(shown("$e2")).toContain("Changed");
    await clock.advance(60 * MIN);
    expect(edits("$e1")).toHaveLength(1);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$e2" }, closing: [], pending: [] });
  });

  test("a last edit that fails for a while is retried with backoff until it works, and does not hold up the new dashboard", async () => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "Login" });
    hs.answer = (r) => (r.edits === "$e1" ? errcode(502, "M_UNKNOWN") : undefined);
    await say("!dashboard");
    await say("!dashboard");
    deps.tasks.update(id, { title: "Changed" });
    await clock.advance(2 * EDIT_INTERVAL_MS);
    expect(shown("$e2")).toContain("Changed");
    await clock.advance(60 * MIN);
    expect(edits("$e1").length).toBeGreaterThan(5);
    expect(edits("$e1").length).toBeLessThan(40);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$e2" }, closing: [{ roomId: ROOM, eventId: "$e1" }], pending: [] });
    deps.tasks.update(id, { title: "Changed again" });
    await clock.advance(2 * EDIT_INTERVAL_MS);
    expect(shown("$e2")).toContain("Changed again");

    delete hs.answer;
    const failed = edits("$e1").length;
    await clock.advance(5 * MIN);
    expect(edits("$e1")).toHaveLength(failed + 1);
    expect(shown("$e1")).toContain("no longer updated");
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$e2" }, closing: [], pending: [] });
  });

  test("a dashboard that could not be posted replaces nothing; of two calls the newer one wins, whichever is posted first", async () => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "Login" });
    await say("!dashboard");
    hs.answer = (r) => (r.roomId === OTHER_ROOM ? errcode(403, "M_FORBIDDEN") : undefined);
    await say("!dashboard", OTHER_ROOM);
    deps.tasks.update(id, { title: "Changed" });
    await clock.advance(COALESCE_MS);
    expect(shown()).toContain("Changed");

    const slow = Promise.withResolvers<void>();
    hs.answer = async (r) => {
      if (r.roomId === OTHER_ROOM && r.edits === undefined) await slow.promise;
      return Response.json({ event_id: r.roomId === OTHER_ROOM ? "$slow" : "$new" });
    };
    await say("!dashboard", OTHER_ROOM);
    await say("!dashboard");
    expect(record(deps)).toMatchObject({ live: { roomId: ROOM, eventId: "$new" } });
    slow.resolve();
    await clock.advance(10 * EDIT_INTERVAL_MS);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$new" }, closing: [], pending: [] });
    expect(edits("$slow").map((r) => r.content["m.new_content"]!.body)).toEqual([expect.stringContaining("no longer updated")]);
  });
});

describe("dashboard failures", () => {
  test("a 429 is waited out, then the latest state is shown", async () => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    hs.answer = () => errcode(429, "M_LIMIT_EXCEEDED", { retry_after_ms: 45_000 });
    deps.tasks.update(id, { title: "one" });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    delete hs.answer;
    deps.tasks.update(id, { title: "two" });
    // The limit is the bot's: a replacement does not get around it either.
    await say("!dashboard");
    await clock.advance(44_999);
    expect(edits()).toHaveLength(1);
    deps.tasks.update(id, { title: "three" });
    await clock.advance(1 + 2 * EDIT_INTERVAL_MS);
    expect(edits("$e1")).toHaveLength(2);
    expect(shown("$e3")).toContain("three");
  });

  test("a 429 is waited out also when the host clock is set forward", async () => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    hs.answer = () => errcode(429, "M_LIMIT_EXCEEDED", { retry_after_ms: 45_000 });
    deps.tasks.update(id, { title: "one" });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    delete hs.answer;
    clock.shift(60 * MIN);
    // Makes the bot look again at what is due.
    await say("!dashboard");
    await clock.advance(44_999);
    expect(edits()).toHaveLength(1);
    await clock.advance(1);
    expect(edits()).toHaveLength(2);
    expect(shown("$e1")).toContain("no longer updated");
  });

  test("transient errors are retried with growing delays; an edit that may have landed is not taken for undone", async () => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "before" });
    await say("!dashboard");
    hs.answer = () => errcode(502, "M_UNKNOWN");
    deps.tasks.update(id, { title: "after" });
    await clock.advance(COALESCE_MS + 60 * MIN);
    const times = edits().map((r) => r.at);
    const gaps = times.slice(1).map((t, i) => t - times[i]!);
    expect(gaps.slice(0, 4)).toEqual([1, 2, 4, 8].map((n) => n * EDIT_INTERVAL_MS));
    expect(edits().length).toBeLessThan(40);
    expect(record(deps)).toMatchObject({ live: { eventId: "$e1" } });
    // Back to what the last accepted request showed.
    deps.tasks.update(id, { title: "before" });
    delete hs.answer;
    const failed = edits().length;
    await clock.advance(5 * MIN);
    expect(edits()).toHaveLength(failed + 1);
    expect(shown()).toContain("before");
  });

  test.each([
    [400, "M_UNKNOWN"],
    [403, "M_FORBIDDEN"],
    [404, "M_NOT_FOUND"],
  ])("a %d %s forgets the dashboard; a new call works", async (status, code) => {
    const { deps, clock, say, hs, requests, edits, shown } = world();
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    hs.answer = () => errcode(status, code);
    deps.tasks.update(id, { title: "one" });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(record(deps)).toEqual({ live: null, closing: [], pending: [] });
    deps.tasks.update(id, { title: "two" });
    await clock.advance(60 * MIN);
    expect(edits()).toHaveLength(1);
    expect(clock.pending).toBe(0);

    delete hs.answer;
    await say("!dashboard");
    deps.tasks.update(id, { title: "three" });
    await clock.advance(EDIT_INTERVAL_MS);
    expect(shown(`$e${requests.length - 1}`)).toContain("three");
  });

  test("a homeserver over its resource limit is no refusal: edits, posts and last edits go on once the limit is lifted", async () => {
    const { deps, clock, say, hs, requests, edits, shown } = world();
    const limited = () => errcode(403, "M_RESOURCE_LIMIT_EXCEEDED");
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    hs.answer = limited;
    deps.tasks.update(id, { title: "one" });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$e1" }, closing: [], pending: [] });
    deps.tasks.update(id, { title: "two" });
    delete hs.answer;
    await clock.advance(EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(2);
    expect(shown()).toContain("two");

    hs.answer = limited;
    await say("!dashboard");
    const { txnId } = requests.at(-1)!;
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$e1" }, closing: [], pending: [{ roomId: ROOM, txnId, replaced: false }] });
    // Only the last edit of the replaced message still meets the limit.
    hs.answer = (r) => (r.edits === "$e1" ? limited() : r.edits === undefined ? Response.json({ event_id: "$new" }) : undefined);
    await clock.advance(3 * EDIT_INTERVAL_MS);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$new" }, closing: [{ roomId: ROOM, eventId: "$e1" }], pending: [] });
    delete hs.answer;
    await clock.advance(5 * MIN);
    expect(shown("$e1")).toContain("no longer updated");
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$new" }, closing: [], pending: [] });
  });

  test.each([403, 404])("a proxy's %d page is no refusal: edits go on once the homeserver is back", async (status) => {
    const { deps, clock, say, hs, edits, shown } = world();
    const id = addTask(deps, { title: "T" });
    await say("!dashboard");
    hs.answer = () => proxyPage(status);
    deps.tasks.update(id, { title: "one" });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(record(deps)).toMatchObject({ live: { eventId: "$e1" } });
    delete hs.answer;
    await clock.advance(EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(2);
    expect(shown()).toContain("one");

    hs.answer = (r) => (r.edits === undefined ? undefined : proxyPage(status));
    await say("!dashboard");
    await clock.advance(EDIT_INTERVAL_MS);
    expect(shown()).toContain("no longer updated");
    expect(record(deps)).toMatchObject({ closing: [{ eventId: "$e1" }] });
    delete hs.answer;
    await clock.advance(3 * EDIT_INTERVAL_MS);
    expect(record(deps)).toMatchObject({ closing: [] });
  });

  test("a post that got no answer is tried again outside the room's queue, with the same transaction id; a newer call still wins", async () => {
    const { deps, clock, say, hs, requests, edits } = world();
    addTask(deps, { title: "T" });
    await say("!dashboard");
    hs.answer = (r) => (r.roomId === OTHER_ROOM && r.content.body.startsWith("Dashboard") ? errcode(502, "M_UNKNOWN") : undefined);
    await say("!dashboard", OTHER_ROOM);
    // The room's queue gives up after five tries.
    await clock.advance(100);
    const posts = () => requests.filter((r) => r.roomId === OTHER_ROOM && r.edits === undefined && r.content.body.startsWith("Dashboard"));
    const { txnId } = posts()[0]!;
    const queued = posts().length;
    expect(queued).toBe(5);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: "$e1" }, closing: [], pending: [{ roomId: OTHER_ROOM, txnId, replaced: false }] });
    await say("!help", OTHER_ROOM);
    expect(requests.at(-1)!.content.body).toContain("!dashboard");
    await clock.advance(60 * MIN);
    expect(posts().length).toBeGreaterThan(queued);
    expect(posts().length).toBeLessThan(queued + 40);
    expect(new Set(posts().map((r) => r.txnId))).toEqual(new Set([txnId]));

    await say("!dashboard");
    const live = `$e${requests.length}`;
    expect(record(deps)).toMatchObject({ live: { roomId: ROOM, eventId: live }, pending: [{ txnId, replaced: true }] });
    hs.answer = (r) => (r.txnId === txnId ? Response.json({ event_id: "$late" }) : undefined);
    const before = posts().length;
    await clock.advance(10 * MIN);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: live }, closing: [], pending: [] });
    // What is posted for a replaced call never looks live; the edit is for an earlier try that landed after all.
    expect(posts().slice(before).map((r) => r.content.body)).toEqual([expect.stringContaining("no longer updated")]);
    expect(edits("$late").map((r) => r.content["m.new_content"]!.body)).toEqual([expect.stringContaining("no longer updated")]);
  });

  test("a call whose room is stuck until a newer one was posted does not post a dashboard that looks live", async () => {
    const { deps, clock, say, hs, requests } = world();
    addTask(deps, { title: "T" });
    const stuck = Promise.withResolvers<Response>();
    hs.answer = (r) => (r.roomId === OTHER_ROOM && r.content.body.includes("!help") ? stuck.promise : undefined);
    await say("!help", OTHER_ROOM);
    await say("!dashboard", OTHER_ROOM);
    await say("!dashboard");
    const live = `$e${requests.length}`;
    stuck.resolve(Response.json({ event_id: "$help" }));
    await clock.advance(5 * EDIT_INTERVAL_MS);
    const posts = requests.filter((r) => r.roomId === OTHER_ROOM && r.content.body.startsWith("Dashboard"));
    expect(posts.map((r) => r.content.body)).toEqual([expect.stringContaining("no longer updated")]);
    expect(record(deps)).toEqual({ live: { roomId: ROOM, eventId: live }, closing: [], pending: [] });
  });

  test("a reply, a notice and an incoming message do not wait for a blocked edit", async () => {
    const { deps, clock, svc, say, hs, requests, edits } = world();
    const id = addTask(deps, { title: "T" });
    svc.bind(ROOM, id);
    await say("!dashboard");
    const blocked = Promise.withResolvers<Response>();
    hs.answer = (r) => (r.edits === undefined ? undefined : blocked.promise);
    deps.tasks.update(id, { title: "one" });
    await clock.advance(COALESCE_MS);
    expect(edits()).toHaveLength(1);
    const before = requests.length;
    await say("!help");
    await say("please hurry");
    deps.tasks.update(id, { status: "done" });
    await svc.flush();
    expect(requests.slice(before).map((r) => r.content.body)).toEqual([expect.stringContaining("!dashboard"), "✅ one is done."]);
    expect(deps.tasks.messages(id).map((m) => m.text)).toEqual(["please hurry"]);
    blocked.resolve(Response.json({ event_id: "$x" }));
    await clock.advance(EDIT_INTERVAL_MS);
    expect(edits()).toHaveLength(2);
  });
});

describe("dashboard and the sync loop", () => {
  const event = (type: string, sender: string, content: object, over: object = {}) => ({ type, event_id: `$${Math.random()}`, sender, content, ...over });
  const batch = (next: string, ...events: unknown[]) => ({ next_batch: next, rooms: { join: { [ROOM]: { timeline: { events } } } } });

  /** Runs the sync loop over `syncs` until it idles, then `during`. */
  async function running(w: ReturnType<typeof world>, during: () => unknown = () => {}): Promise<void> {
    const loop = w.svc.start();
    await settle();
    await during();
    w.svc.stop();
    await loop;
  }

  test("a restarted server goes on with the message and a pending last edit", async () => {
    const first = world();
    const id = addTask(first.deps, { title: "T" });
    await first.say("!dashboard");
    await first.say("!dashboard");
    first.svc.stop();
    expect(record(first.deps)).toMatchObject({ live: { eventId: "$e2" }, closing: [{ eventId: "$e1" }] });
    first.deps.tasks.update(id, { title: "changed while down" });

    const second = world({ deps: first.deps });
    await running(second, async () => {
      await second.clock.advance(EDIT_INTERVAL_MS);
      expect(second.edits("$e2").map((r) => r.roomId)).toEqual([ROOM]);
      expect(second.shown("$e2")).toContain("changed while down");
      expect(second.shown("$e1")).toContain("no longer updated");
      second.deps.tasks.update(id, { title: "live again" });
      await second.clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
      expect(second.shown("$e2")).toContain("live again");
    });
    // Stopped: nothing is left running.
    const count = second.requests.length;
    second.deps.tasks.update(id, { title: "after the stop" });
    await second.clock.advance(MIN);
    expect(second.requests).toHaveLength(count);
    expect(record(second.deps)).toEqual({ live: { roomId: ROOM, eventId: "$e2" }, closing: [], pending: [] });
  });

  test.each([true, false])("a restart while a post has no answer: posted again with the same transaction id (accepted: %p)", async (accepted) => {
    const first = world();
    const id = addTask(first.deps, { title: "T" });
    await first.say("!dashboard");
    first.hs.answer = () => new Promise<Response>(() => {});
    await first.say("!dashboard", OTHER_ROOM);
    const { txnId } = first.requests.at(-1)!;
    first.svc.stop();
    expect(record(first.deps)).toEqual({ live: { roomId: ROOM, eventId: "$e1" }, closing: [], pending: [{ roomId: OTHER_ROOM, txnId, replaced: false }] });

    const w = world({ deps: first.deps });
    w.hs.answer = (r) => (r.edits !== undefined ? undefined : accepted ? Response.json({ event_id: "$landed" }) : errcode(403, "M_FORBIDDEN"));
    await running(w, async () => {
      w.deps.tasks.update(id, { title: "changed" });
      await w.clock.advance(3 * EDIT_INTERVAL_MS);
      expect(w.requests.filter((r) => r.edits === undefined).map((r) => [r.roomId, r.txnId])).toEqual([[OTHER_ROOM, txnId]]);
      const live = accepted ? { roomId: OTHER_ROOM, eventId: "$landed" } : { roomId: ROOM, eventId: "$e1" };
      expect(record(w.deps)).toEqual({ live, closing: [], pending: [] });
      expect(w.shown(live.eventId)).toContain("changed");
      if (accepted) expect(w.edits("$e1").map((r) => r.content["m.new_content"]!.body)).toEqual([expect.stringContaining("no longer updated")]);
    });
  });

  test("a reply's 429 holds back edits too, also when one was in flight", async () => {
    const w = world();
    const id = addTask(w.deps, { title: "T" });
    await running(w, async () => {
      await w.say("!dashboard");
      const inFlight = Promise.withResolvers<Response>();
      w.hs.answer = (r) => (r.edits === undefined ? errcode(429, "M_LIMIT_EXCEEDED", { retry_after_ms: 45_000 }) : inFlight.promise);
      w.deps.tasks.update(id, { title: "one" });
      await w.clock.advance(COALESCE_MS);
      expect(w.edits()).toHaveLength(1);
      await w.say("!help");
      inFlight.resolve(Response.json({ event_id: "$x" }));
      w.deps.tasks.update(id, { title: "two" });
      await w.clock.advance(44_999);
      expect(w.edits()).toHaveLength(1);
      delete w.hs.answer;
      w.deps.tasks.update(id, { title: "three" });
      await w.clock.advance(1 + COALESCE_MS);
      expect(w.edits()).toHaveLength(2);
      expect(w.shown()).toContain("three");
      // The reply that waited went out before the edit.
      expect(w.requests.slice(-2).map((r) => r.edits)).toEqual([undefined, "$e1"]);
    });
  });

  test.each(["{not json", '{"live":1}'])("a malformed record %p counts as none", async (value) => {
    const w = world();
    w.deps.db.insert(schema.matrixState).values({ key: "dashboard", value }).run();
    await running(w, () => w.clock.advance(MIN));
    expect(w.requests).toHaveLength(0);
  });

  test.each(["top level", "content"])("a removed message (redacts in the %s) is forgotten", async (place) => {
    const w = world();
    const id = addTask(w.deps, { title: "T" });
    await w.say("!dashboard");
    w.syncs.push({ next_batch: "s1" });
    w.syncs.push(batch("s2", event("m.room.redaction", ALICE, place === "content" ? { redacts: "$e1" } : {}, place === "content" ? {} : { redacts: "$e1" })));
    await running(w, async () => {
      expect(record(w.deps)).toEqual({ live: null, closing: [], pending: [] });
      w.deps.tasks.update(id, { title: "changed" });
      await w.clock.advance(MIN);
    });
    expect(w.edits()).toHaveLength(0);
  });

  test("the bot's own messages and edits are no input, and neither is a message edited to !dashboard", async () => {
    const w = world();
    const edit = (body: string) => ({
      msgtype: "m.text",
      body: `* ${body}`,
      "m.new_content": { msgtype: "m.text", body },
      "m.relates_to": { rel_type: "m.replace", event_id: "$old" },
    });
    w.syncs.push({ next_batch: "s1" });
    w.syncs.push(
      batch(
        "s2",
        event("m.room.message", BOT, { msgtype: "m.text", body: "!dashboard" }),
        event("m.room.message", BOT, edit("!dashboard")),
        event("m.room.message", ALICE, edit("!dashboard")),
      ),
    );
    await running(w);
    expect(w.requests).toHaveLength(0);
  });
});

describe("dashboard content", () => {
  test("shows a bounded number of tasks and runs, with the number of queries independent of both", async () => {
    const queries = async (tasks: number, runs: number): Promise<{ count: number; body: string }> => {
      const { deps, say, shown } = world();
      for (let i = 0; i < tasks; i++) {
        const taskId = addTask(deps, { title: `Task ${i}`, createdAt: i, ...(i === 0 ? { status: "needs_input" as const } : {}) });
        for (let k = 0; k < runs; k++) addRun(deps, { taskId, role: "worker", status: "running", startedAt: 1 });
      }
      const client = deps.db.$client;
      const prepare = client.prepare.bind(client);
      let count = 0;
      client.prepare = ((...args: Parameters<typeof prepare>) => {
        count++;
        return prepare(...args);
      }) as typeof client.prepare;
      await say("!dashboard");
      return { count, body: shown() };
    };
    const small = await queries(1, 1);
    const large = await queries(DASHBOARD_TASKS_MAX + 7, DASHBOARD_RUNS_MAX + 4);
    expect(small.count).toBeGreaterThan(0);
    expect(large.count).toBe(small.count);
    const { body } = large;
    expect(body).toStartWith(`Dashboard\n${DASHBOARD_TASKS_MAX + 7} active tasks · 1 needs you\n\nTask 0 ·`);
    expect(body.match(/^Task \d+ ·/gm)).toHaveLength(DASHBOARD_TASKS_MAX);
    expect(body.match(/^• /gm)).toHaveLength(DASHBOARD_TASKS_MAX * DASHBOARD_RUNS_MAX);
    expect(body).toContain("… and 4 more runs: 4 running");
    expect(body).toContain("… and 7 more tasks. !tasks lists all of them.");
  });

  const NOW = 1_800_000_000_000;
  const overview = (title: string, runs: RunOverview[], over: Partial<TaskOverview> = {}): TaskOverview => ({
    id: "01JTASKAAAAAAAAAAAAAAAAAAA",
    title,
    status: "active",
    openQuestion: false,
    manager: { status: "running", busy: false },
    copy: null,
    runs,
    ...over,
  });
  const run = (over: Partial<RunOverview>): RunOverview => ({
    id: "01JRUNAAAAAAAAAAAAAAAAAAAA",
    status: "running",
    waitsFor: null,
    name: "Fix",
    createdAt: NOW - 20 * MIN,
    startedAt: NOW - 12 * MIN,
    finishedAt: null,
    retried: false,
    error: null,
    step: null,
    pullRequests: [],
    ...over,
  });

  test("fits into one event as an edit, whatever the text; tasks left out are counted", () => {
    for (const char of ["'", "a.", "😀", "\u0800", "@"]) {
      const long = char.repeat(400);
      const url = `https://git.test/${"'&".repeat(80)}`;
      const runs = Array.from({ length: DASHBOARD_RUNS_MAX }, (_, i) =>
        run({ id: `R${i}`, name: long, step: { id: "s", name: long, position: 1, total: 2 }, pullRequests: [url, url, `https://git.test/${"x".repeat(100_000)}`] }),
      );
      const tasks = Array.from({ length: 30 }, (_, i) => overview(long, runs, { id: `T${i}`, status: "needs_input" }));
      const details = tasks.slice(0, DASHBOARD_TASKS_MAX).map((t) => ({ selector: t.id, runs }));
      const { body, html } = dashboardView(tasks, details, NOW).message;
      expect(2 * Buffer.byteLength(JSON.stringify({ body, formatted_body: html }))).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
      expect(DASHBOARD_MAX_BYTES * 2).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
      const shown = body.match(/· id T\d+/g)!.length;
      expect(shown).toBeGreaterThanOrEqual(1);
      expect(body).toContain(`… and ${30 - shown} more tasks, ${30 - shown} need you.`);
      expect(body.isWellFormed()).toBe(true);
    }
  });

  test("near the size limit the key covers exactly the tasks shown, whatever the ages", () => {
    const pullRequests = ["https://github.com/acme/application/pull/123"];
    /** Ten tasks with five runs of `age` each, whose steps have names of `length`; the one of task `changed` is further on. */
    const view = (length: number, age: number, changed?: number) => {
      const tasks = Array.from({ length: DASHBOARD_TASKS_MAX }, (_, i) => {
        const step = { id: "s", name: "é".repeat(length), position: i === changed ? 2 : 1, total: 3 };
        const times = { createdAt: NOW - age, startedAt: null };
        const runs = Array.from({ length: DASHBOARD_RUNS_MAX }, (_, k) =>
          run({ id: `R${k}`, status: "queued", name: "é".repeat(50), step, pullRequests, ...times }),
        );
        return overview("Title", runs, { id: `T${i}` });
      });
      const { key, message } = dashboardView(tasks, tasks.map((t) => ({ selector: t.id, runs: t.runs as RunOverview[] })), NOW);
      expect(Buffer.byteLength(JSON.stringify({ body: message.body, formatted_body: message.html }))).toBeLessThanOrEqual(DASHBOARD_MAX_BYTES);
      expect(message.body).toContain("Last updated: ");
      return { key, message, shown: message.body.match(/· id T\d+/g)!.length };
    };
    const counts = new Set<number>();
    for (let length = 1; length <= 60; length++) {
      const { key, shown } = view(length, 0);
      counts.add(shown);
      // Ages of 7 characters are shorter than "just now", those of days longer.
      for (const age of [6_000, 3 * 60 * MIN, 76 * 60 * MIN, 1_000 * 24 * 60 * MIN]) {
        const now = view(length, age);
        expect([now.shown, now.key === key]).toEqual([shown, true]);
        const last = view(length, age, shown - 1);
        expect([last.message.html === now.message.html, last.key === key]).toEqual([false, false]);
        if (shown === DASHBOARD_TASKS_MAX) continue;
        const leftOut = view(length, age, shown);
        expect([leftOut.message.html === now.message.html, leftOut.key === key]).toEqual([true, true]);
      }
    }
    expect(counts.size).toBeGreaterThan(1);
  });

  test("near the size limit a change of the last shown task is edited in; one of a task left out and ages are not", async () => {
    const { deps, clock, say, edits, shown } = world();
    const title = (i: number, mark = "a") => `${i}${mark}${"\u0800".repeat(70)}`;
    const ids = Array.from({ length: DASHBOARD_TASKS_MAX }, (_, i) => {
      const id = addTask(deps, { title: title(i), createdAt: 100 - i });
      for (let k = 0; k < DASHBOARD_RUNS_MAX; k++) {
        addRun(deps, { taskId: id, role: "worker", name: "\u0800".repeat(60), createdAt: clock.now() - 3 * 60 * MIN });
      }
      return id;
    });
    await say("!dashboard");
    const count = shown().match(/^\da/gm)!.length;
    expect(count).toBeGreaterThan(1);
    expect(count).toBeLessThan(DASHBOARD_TASKS_MAX);
    deps.tasks.update(ids[count]!, { title: title(count, "b") });
    await clock.advance(5 * 24 * 60 * MIN);
    // Looks at the state again, with ages of days.
    deps.tasks.update(ids[0]!, { title: title(0) });
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(edits()).toHaveLength(0);
    deps.tasks.update(ids[count - 1]!, { title: title(count - 1, "b") });
    await clock.advance(EDIT_INTERVAL_MS + COALESCE_MS);
    expect(edits()).toHaveLength(1);
    expect(shown()).toContain(title(count - 1, "b"));
    expect(shown().match(/^\d[ab]/gm)).toHaveLength(count);
  });

  test("titles, run names and step names create no links, mentions, lines or markup; a pull request is a detail of its run", () => {
    const r = run({ name: HOSTILE, step: { id: "s", name: HOSTILE, position: 1, total: 2 }, pullRequests: ["https://github.com/acme/app/pull/9", "javascript:alert(1)"] });
    const { body, html } = dashboardView([overview(HOSTILE, [r])], [{ selector: "01JTASKA", runs: [r] }], NOW).message;
    expect(body.split("\n")).toHaveLength(8);
    for (const text of [body, html]) expect(text).not.toMatch(/https:\/\/evil|evil\.test|@bob:|#room:|localhost|javascript|\u202e/);
    expect(html).not.toMatch(/<b>|<em>|<li>|<ol/);
    expect(html.match(/<a /g)).toHaveLength(1);
    expect(html).toContain('Pull request: <a href="https://github.com/acme/app/pull/9">acme/app#9</a>');
    expect(body).toContain("▶️ running for 12 min · Step 1 of 2: *x* 2. <b>fake");
  });
});
