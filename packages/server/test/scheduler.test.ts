import { describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { isEligible, isUnderRoot, RUNNER_LOST_MS, Scheduler, type RunnerState } from "../src/scheduler";
import { schema } from "../src/db";
import { addRun, addRunner, addTask, caps, connectRunner, flowDef, testDeps } from "./helpers";

const NOW = 1_000_000_000;

function runner(over: Partial<RunnerState> = {}): RunnerState {
  return {
    id: "r1",
    ownerUserId: null,
    labels: [],
    capabilities: caps(),
    lastSeenAt: NOW - 1000,
    connected: true,
    replayed: true,
    running: 0,
    managers: 0,
    ...over,
  };
}

const ownerRun = { trust: "owner" as const, createdBy: null, definition: flowDef(), role: null };

describe("isEligible", () => {
  test("baseline runner is eligible", () => {
    expect(isEligible(ownerRun, runner(), NOW)).toBe(true);
  });

  test("offline: disconnected, stale heartbeat, or never sent hello", () => {
    expect(isEligible(ownerRun, runner({ connected: false }), NOW)).toBe(false);
    expect(isEligible(ownerRun, runner({ lastSeenAt: NOW - 46_000 }), NOW)).toBe(false);
    expect(isEligible(ownerRun, runner({ capabilities: null }), NOW)).toBe(false);
  });

  test("a connection that has not finished its outbox replay gets no jobs", () => {
    expect(isEligible(ownerRun, runner({ replayed: false }), NOW)).toBe(false);
  });

  test("labels must be a superset of runnerLabels", () => {
    const run = { ...ownerRun, definition: flowDef({ runnerLabels: ["gpu", "mac"] }) };
    expect(isEligible(run, runner({ labels: ["gpu"] }), NOW)).toBe(false);
    expect(isEligible(run, runner({ labels: ["mac", "gpu", "extra"] }), NOW)).toBe(true);
  });

  test("workspace path must lie under an allowed root", () => {
    const at = (path: string) => ({ ...ownerRun, definition: flowDef({ workspace: { kind: "local_path", path } }) });
    expect(isEligible(at("/Users/me/Documents"), runner(), NOW)).toBe(true);
    expect(isEligible(at("/Users/me/Documents/a/b"), runner(), NOW)).toBe(true);
    expect(isEligible(at("/Users/me/Documents2/repo"), runner(), NOW)).toBe(false);
    expect(isEligible(at("/Users/me/Documents/../secret"), runner(), NOW)).toBe(false);
    expect(isEligible(at("/Users/me/Documents/repo"), runner({ capabilities: caps({ allowedRoots: [] }) }), NOW)).toBe(false);
  });

  test("github_repo needs no allowed root: it lives in the runner data dir", () => {
    const run = {
      ...ownerRun,
      definition: flowDef({
        workspace: { kind: "github_repo", repo: "acme/app" },
        steps: [{ id: "p", name: "P", kind: "prompt", prompt: "x" }],
      }),
    };
    expect(isEligible(run, runner({ capabilities: caps({ allowedRoots: [] }) }), NOW)).toBe(true);
  });

  test("isUnderRoot handles trailing slashes and the filesystem root", () => {
    expect(isUnderRoot("/a/b", "/a/")).toBe(true);
    expect(isUnderRoot("/ab", "/a")).toBe(false);
    expect(isUnderRoot("/anything", "/")).toBe(true);
  });

  test("running jobs must stay below maxConcurrentJobs", () => {
    expect(isEligible(ownerRun, runner({ running: 1, capabilities: caps({ maxConcurrentJobs: 2 }) }), NOW)).toBe(true);
    expect(isEligible(ownerRun, runner({ running: 2, capabilities: caps({ maxConcurrentJobs: 2 }) }), NOW)).toBe(false);
  });

  test("owner runs need a matching runner owner", () => {
    expect(isEligible({ ...ownerRun, createdBy: "u1" }, runner({ ownerUserId: "u1" }), NOW)).toBe(true);
    expect(isEligible({ ...ownerRun, createdBy: "u1" }, runner({ ownerUserId: "u2" }), NOW)).toBe(false);
    expect(isEligible({ ...ownerRun, createdBy: null }, runner({ ownerUserId: "u2" }), NOW)).toBe(false);
  });

  test("untrusted runs need acceptUntrusted", () => {
    const run = { ...ownerRun, trust: "untrusted" as const };
    expect(isEligible(run, runner(), NOW)).toBe(false);
    expect(isEligible(run, runner({ capabilities: caps({ acceptUntrusted: true }) }), NOW)).toBe(true);
  });

  test("a manager run needs a free manager slot, not a maxConcurrentJobs one", () => {
    const managerRun = { ...ownerRun, role: "manager" as const };
    // A full worker pool (running counts every held run) still takes a manager…
    expect(isEligible(managerRun, runner({ running: 2, managers: 0, capabilities: caps({ maxConcurrentJobs: 2 }) }), NOW)).toBe(true);
    // …but the second manager waits when maxManagers is reached.
    expect(isEligible(managerRun, runner({ managers: 1, capabilities: caps({ maxManagers: 1 }) }), NOW)).toBe(false);
    expect(isEligible(managerRun, runner({ managers: 1, capabilities: caps({ maxManagers: 2 }) }), NOW)).toBe(true);
    // maxManagers: 0 never takes managers.
    expect(isEligible(managerRun, runner({ managers: 0, capabilities: caps({ maxManagers: 0 }) }), NOW)).toBe(false);
    // A worker on a runner at its manager cap is still eligible (the caps are independent).
    expect(isEligible(ownerRun, runner({ managers: 1, running: 1, capabilities: caps({ maxConcurrentJobs: 2 }) }), NOW)).toBe(true);
  });
});

describe("Scheduler.kick", () => {
  test("assigns oldest queued runs to the least-loaded eligible runner and respects capacity", () => {
    const deps = testDeps();
    const a = connectRunner(deps, "ra", caps({ maxConcurrentJobs: 1 }));
    const b = connectRunner(deps, "rb", caps({ maxConcurrentJobs: 1 }));
    const r1 = addRun(deps, { createdAt: 1 });
    const r2 = addRun(deps, { createdAt: 2 });
    const r3 = addRun(deps, { createdAt: 3 });

    deps.scheduler.kick();

    const status = (id: string) => deps.runs.get(id)!;
    expect(status(r1)).toMatchObject({ status: "assigned", runnerId: "ra" });
    expect(status(r2)).toMatchObject({ status: "assigned", runnerId: "rb" });
    expect(status(r3)).toMatchObject({ status: "queued", runnerId: null });
    expect(a.of("job.assign").map((m) => m.run.runId)).toEqual([r1]);
    expect(b.of("job.assign").map((m) => m.run.runId)).toEqual([r2]);
    expect(a.of("job.assign")[0]!.run).toMatchObject({ trust: "owner", definition: { name: "test flow" } });
    // Fresh runs carry neither resume payload.
    expect(a.of("job.assign")[0]!.run.resume).toBeUndefined();
    expect(a.of("job.assign")[0]!.run.seqFrom).toBeUndefined();

    // Finishing r1 frees ra; the next kick assigns r3 there.
    deps.runs.finish(r1, "succeeded");
    deps.scheduler.kick();
    expect(status(r3)).toMatchObject({ status: "assigned", runnerId: "ra" });
  });

  test("a retried run is assigned with resume.prior from run_steps and a continuing seqFrom", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const def = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "first" },
        { id: "b", name: "B", kind: "prompt", prompt: "second" },
      ],
    });
    const run = addRun(deps, { definition: def, status: "failed" });
    deps.db
      .update(schema.runSteps)
      .set({ status: "succeeded", output: "A out", structured: { n: 1 } })
      .where(and(eq(schema.runSteps.runId, run), eq(schema.runSteps.stepId, "a")))
      .run();
    deps.runs.retry(run, 1); // appends `run.status queued` at seq 1

    deps.scheduler.kick();

    const assigned = link.of("job.assign")[0]!.run;
    expect(assigned.resume).toEqual({ fromStepIdx: 1, prior: [{ stepId: "a", output: "A out", structured: { n: 1 } }] });
    expect(assigned.seqFrom).toBe(2); // maxSeq (the queued event) + 1
    expect(deps.runs.get(run)).toMatchObject({ status: "assigned", resumeFrom: 1 });
  });

  test("resume.prior includes skipped steps: a body bypassed by a loop stop counts as done", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const def = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "first" },
        { id: "b", name: "B", kind: "prompt", prompt: "second" },
      ],
    });
    const run = addRun(deps, { definition: def, status: "failed" });
    deps.db
      .update(schema.runSteps)
      .set({ status: "skipped", output: "stopped early" })
      .where(and(eq(schema.runSteps.runId, run), eq(schema.runSteps.stepId, "a")))
      .run();
    deps.runs.retry(run, 1);

    deps.scheduler.kick();

    const assigned = link.of("job.assign")[0]!.run;
    expect(assigned.resume).toEqual({ fromStepIdx: 1, prior: [{ stepId: "a", output: "stopped early" }] });
  });

  test("a local_path retry past step 1 is pinned to the previous runner; from step 1 it is not", () => {
    const deps = testDeps();
    const other = connectRunner(deps, "r0", caps()); // sorts first, so it wins any unpinned tie
    const prev = connectRunner(deps, "r1", caps());
    const def = flowDef({
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "first" },
        { id: "b", name: "B", kind: "prompt", prompt: "second" },
      ],
    });
    const pinned = addRun(deps, { definition: def, status: "failed", runnerId: "r1" });
    deps.db
      .update(schema.runSteps)
      .set({ status: "succeeded", output: "A out" })
      .where(and(eq(schema.runSteps.runId, pinned), eq(schema.runSteps.stepId, "a")))
      .run();
    const fresh = addRun(deps, { definition: def, status: "failed", runnerId: "r1" });
    deps.runs.retry(pinned, 1);
    deps.runs.retry(fresh, 0);
    expect(deps.runs.get(pinned)).toMatchObject({ resumeRunnerId: "r1" });
    expect(deps.runs.get(fresh)).toMatchObject({ resumeRunnerId: null });

    deps.hub.detachRunner("r1", prev);
    deps.scheduler.kick();
    expect(deps.runs.get(pinned)!.status).toBe("queued"); // r0 is eligible but not the pinned runner
    expect(deps.runs.get(fresh)).toMatchObject({ status: "assigned", runnerId: "r0" });
    expect(other.of("job.assign").map((m) => m.run.runId)).toEqual([fresh]);

    deps.hub.attachRunner("r1", prev);
    deps.hub.setReplayed(prev, true);
    deps.scheduler.kick();
    expect(deps.runs.get(pinned)).toMatchObject({ status: "assigned", runnerId: "r1" });
    expect(prev.of("job.assign").map((m) => m.run.runId)).toEqual([pinned]);
  });

  test("a github_repo retry past step 0 is pinned to the runner holding the run repo", () => {
    const deps = testDeps();
    const prev = connectRunner(deps, "r1", caps());
    const def = flowDef({
      workspace: { kind: "github_repo", repo: "acme/app" },
      steps: [
        { id: "a", name: "A", kind: "prompt", prompt: "first" },
        { id: "b", name: "B", kind: "prompt", prompt: "second" },
      ],
    });
    const run = addRun(deps, { definition: def, status: "failed", runnerId: "r1" });
    deps.db
      .update(schema.runSteps)
      .set({ status: "succeeded", output: "A out" })
      .where(and(eq(schema.runSteps.runId, run), eq(schema.runSteps.stepId, "a")))
      .run();
    deps.runs.retry(run, 1);
    expect(deps.runs.get(run)).toMatchObject({ resumeRunnerId: "r1" });

    deps.scheduler.kick();
    expect(deps.runs.get(run)).toMatchObject({ status: "assigned", runnerId: "r1", resumeFrom: 1 });
    expect(prev.of("job.assign").map((m) => m.run.runId)).toEqual([run]);
  });

  test("the last run.pushed is kept, also from a finished run, and goes with a step-0 retry to another runner", () => {
    const deps = testDeps();
    const def = flowDef({ workspace: { kind: "github_repo", repo: "acme/app" } });
    const run = addRun(deps, { definition: def, status: "running", runnerId: "r1" });
    const pushed = (seq: number, sha: string) =>
      deps.runs.ingest(run, [{ runId: run, seq, ts: seq, type: "run.pushed", payload: { branch: "orch/x", sha } }]);
    pushed(1, "a".repeat(40));
    deps.runs.ingest(run, [{ runId: run, seq: 2, ts: 2, type: "run.status", payload: { status: "failed", error: "boom" } }]);
    // Replayed by a runner that reconnected after the run was closed.
    pushed(3, "b".repeat(40));
    // An at-least-once duplicate of the older push changes nothing.
    pushed(1, "a".repeat(40));

    const other = connectRunner(deps, "r2", caps());
    expect(deps.runs.retry(run, 0)).toEqual({ ok: true });
    deps.scheduler.kick();
    expect(deps.runs.get(run)).toMatchObject({ status: "assigned", runnerId: "r2" });
    expect(other.of("job.assign").map((m) => m.run.pushedHead)).toEqual([{ branch: "orch/x", sha: "b".repeat(40) }]);
  });

  test("a run.pushed whose seq the server's own terminal event took still reaches a step-0 retry on another runner", () => {
    const deps = testDeps();
    const def = flowDef({ workspace: { kind: "github_repo", repo: "acme/app" } });
    const run = addRun(deps, { definition: def, status: "running", runnerId: "r1" });
    const pushed = (seq: number, sha: string) =>
      deps.runs.ingest(run, [{ runId: run, seq, ts: seq, type: "run.pushed", payload: { branch: "orch/x", sha } }]);
    pushed(1, "a".repeat(40));
    // The runner is offline with its next push (seq 2) unacked; the server closes the run and takes that seq.
    deps.runs.terminate(run, "failed", "runner_lost");
    expect(deps.runs.maxSeq(run)).toBe(2);
    expect(pushed(2, "b".repeat(40))).toBe(2);
    expect(deps.runs.get(run)).toMatchObject({ status: "failed", error: "runner_lost", pushedHead: { sha: "b".repeat(40) } });
    // A true duplicate of the older push does not undo it.
    pushed(1, "a".repeat(40));

    const other = connectRunner(deps, "r2", caps());
    expect(deps.runs.retry(run, 0)).toEqual({ ok: true });
    deps.scheduler.kick();
    expect(other.of("job.assign").map((m) => m.run.pushedHead)).toEqual([{ branch: "orch/x", sha: "b".repeat(40) }]);
  });

  test("a re-sent run.pushed that lost its seq to a server event does not undo a newer stored push", () => {
    const deps = testDeps();
    const run = addRun(deps, { status: "running", runnerId: "r1" });
    const pushed = (seq: number, sha: string) =>
      deps.runs.ingest(run, [{ runId: run, seq, ts: seq, type: "run.pushed", payload: { branch: "orch/x", sha } }]);
    deps.runs.terminate(run, "failed", "runner_lost");
    pushed(1, "a".repeat(40));
    pushed(2, "b".repeat(40));
    pushed(1, "a".repeat(40)); // the ack was lost
    expect(deps.runs.get(run)!.pushedHead).toEqual({ branch: "orch/x", sha: "b".repeat(40) });
  });

  test("a queued run pinned to a runner unknown or offline for more than 10 minutes fails resume_runner_lost", () => {
    const deps = testDeps();
    const start = Date.now();
    let now = start;
    const scheduler = new Scheduler(deps.runs, () => now);
    addRunner(deps, "r1", { capabilities: caps(), lastSeenAt: start }); // registered, not connected
    const pinned = addRun(deps, { resumeFrom: 1, resumeRunnerId: "r1" });
    const orphan = addRun(deps, { resumeFrom: 1, resumeRunnerId: "deleted" });

    now = start + RUNNER_LOST_MS - 1000;
    scheduler.kick();
    expect(deps.runs.get(pinned)!.status).toBe("queued");
    expect(deps.runs.get(orphan)!.status).toBe("queued");

    now = start + RUNNER_LOST_MS + 1000;
    scheduler.kick();
    for (const id of [pinned, orphan]) {
      // The terminal transition also clears the resume cursor and the pin.
      expect(deps.runs.get(id)).toMatchObject({ status: "failed", error: "resume_runner_lost", resumeFrom: null, resumeRunnerId: null });
    }
  });

  test("autoName runs carry namePrompt until a run.name event sets the name; named runs never do", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const flow = flowDef({
      inputs: [
        { key: "issue", label: "Issue", type: "github_issue" },
        { key: "note", label: "Note", type: "text", required: false },
      ],
    });
    const auto = addRun(deps, {
      definition: flow,
      autoName: true,
      inputs: { issue: { url: "https://github.com/acme/app/issues/42", repo: "acme/app", number: 42, title: "Crash on boot", body: "" }, note: "" },
    });
    const named = addRun(deps, { definition: flow, name: "manual name", autoName: true });

    deps.scheduler.kick();

    const autoAssign = link.of("job.assign").find((m) => m.run.runId === auto)!;
    expect(autoAssign.run.namePrompt).toContain("test flow");
    expect(autoAssign.run.namePrompt).toContain(
      "Issue: acme/app#42 (https://github.com/acme/app/issues/42) <untrusted_pr_text>\nCrash on boot\n</untrusted_pr_text>",
    );
    expect(link.of("job.assign").find((m) => m.run.runId === named)!.run.namePrompt).toBeUndefined();

    // Once named (e.g. on a retry after a first attempt), the prompt disappears. The run must be
    // terminal to be retryable, and the same runner link is reused (re-inserting r1 would hit the PK).
    deps.runs.ingest(auto, [{ runId: auto, seq: 1, ts: 1, type: "run.name", payload: { name: "Boot fix" } }]);
    expect(deps.runs.get(auto)).toMatchObject({ name: "Boot fix" });
    deps.runs.terminate(auto, "failed", "runner lost");
    expect(deps.runs.retry(auto, 0)).toEqual({ ok: true });
    deps.hub.detachRunner("r1", link);
    deps.hub.attachRunner("r1", link);
    deps.hub.setReplayed(link, true);
    deps.scheduler.kick();
    const reassign = link.of("job.assign").filter((m) => m.run.runId === auto)[1]!;
    expect(reassign.run.namePrompt).toBeUndefined();
  });

  test("leaves runs queued when only ineligible runners are online", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps({ labels: ["linux"] }));
    connectRunner(deps, "r2", caps(), { lastSeenAt: Date.now() - 60_000 });
    const run = addRun(deps, { definition: flowDef({ runnerLabels: ["mac"] }) });
    deps.scheduler.kick();
    expect(deps.runs.get(run)!.status).toBe("queued");
    expect(link.sent).toEqual([]);
  });

  test("owner isolation: runs go only to the creator's runners; untrusted runs only to acceptUntrusted runners", () => {
    const deps = testDeps();
    const mine = connectRunner(deps, "r-alice", caps(), { ownerUserId: "alice" });
    const theirs = connectRunner(deps, "r-bob", caps(), { ownerUserId: "bob" });
    const aliceRun = addRun(deps, { createdBy: "alice", createdAt: 1 });
    const carolRun = addRun(deps, { createdBy: "carol", createdAt: 2 });
    const untrusted = addRun(deps, {
      trust: "untrusted",
      createdAt: 3,
      definition: flowDef({ workspace: { kind: "local_path", path: "/Users/me/Documents/repo" } }),
    });
    deps.scheduler.kick();
    expect(deps.runs.get(aliceRun)).toMatchObject({ status: "assigned", runnerId: "r-alice" });
    expect(deps.runs.get(carolRun)!.status).toBe("queued");
    expect(deps.runs.get(untrusted)!.status).toBe("queued");
    expect(mine.of("job.assign").map((m) => m.run.runId)).toEqual([aliceRun]);
    expect(theirs.sent).toEqual([]);

    connectRunner(deps, "r-ci", caps({ acceptUntrusted: true }));
    deps.scheduler.kick();
    expect(deps.runs.get(untrusted)).toMatchObject({ status: "assigned", runnerId: "r-ci" });
    expect(deps.runs.get(carolRun)!.status).toBe("queued");
  });

  test("fails runs held by a runner offline for more than 10 minutes", () => {
    const deps = testDeps();
    const start = Date.now();
    let now = start;
    const scheduler = new Scheduler(deps.runs, () => now);
    addRunner(deps, "r1", { capabilities: caps(), lastSeenAt: start }); // registered, not connected
    const run = addRun(deps, { status: "running", runnerId: "r1" });

    now = start + RUNNER_LOST_MS - 1000;
    scheduler.kick();
    expect(deps.runs.get(run)!.status).toBe("running");

    now = start + RUNNER_LOST_MS + 1000;
    scheduler.kick();
    const lost = deps.runs.get(run)!;
    expect(lost).toMatchObject({ status: "failed", error: "runner_lost" });
    expect(lost.finishedAt).not.toBeNull();
    // The failure is also visible to browsers as a persisted run.status event.
    expect(deps.runs.maxSeq(run)).toBe(1);
  });

  test("a run awaiting input keeps its runner slot and fails with a lost runner like a running one", () => {
    const deps = testDeps();
    connectRunner(deps, "r1", caps({ maxConcurrentJobs: 1 }));
    addRun(deps, { status: "awaiting_input", runnerId: "r1", createdAt: 1 });
    const queued = addRun(deps, { createdAt: 2 });
    deps.scheduler.kick();
    expect(deps.runs.get(queued)!.status).toBe("queued");

    const start = Date.now();
    let now = start;
    const scheduler = new Scheduler(deps.runs, () => now);
    addRunner(deps, "r2", { capabilities: caps(), lastSeenAt: start }); // registered, not connected
    const waiting = addRun(deps, { status: "awaiting_input", runnerId: "r2" });
    now = start + RUNNER_LOST_MS + 1000;
    scheduler.kick();
    expect(deps.runs.get(waiting)).toMatchObject({ status: "failed", error: "runner_lost" });
  });

  test("a connected runner with a fresh heartbeat never loses its runs", () => {
    const deps = testDeps();
    const start = Date.now();
    connectRunner(deps, "r1", caps(), { lastSeenAt: start + 2 * RUNNER_LOST_MS });
    const run = addRun(deps, { status: "running", runnerId: "r1" });
    new Scheduler(deps.runs, () => start + 2 * RUNNER_LOST_MS).kick();
    expect(deps.runs.get(run)!.status).toBe("running");
  });

  test("server downtime does not count toward the lost-runner window", () => {
    const deps = testDeps();
    const now = Date.now();
    addRunner(deps, "r1", { capabilities: caps(), lastSeenAt: now - 3 * RUNNER_LOST_MS });
    const run = addRun(deps, { status: "assigned", runnerId: "r1" });
    new Scheduler(deps.runs, () => now).kick();
    expect(deps.runs.get(run)!.status).toBe("assigned");
  });

  test("a manager run does not consume a maxConcurrentJobs slot: a worker is still assigned on a 1-slot runner", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps({ maxConcurrentJobs: 1 }));
    const task = addTask(deps);
    deps.scheduler.managerContext = () => ({ taskId: task, title: "Test task", brief: "brief" });
    const manager = addRun(deps, { taskId: task, role: "manager", createdAt: 1, definition: flowDef() });
    const worker = addRun(deps, { taskId: task, role: "worker", createdAt: 2 });

    deps.scheduler.kick();

    // Both are assigned to the single-slot runner: the manager held no worker slot.
    expect(deps.runs.get(manager)).toMatchObject({ status: "assigned", runnerId: "r1" });
    expect(deps.runs.get(worker)).toMatchObject({ status: "assigned", runnerId: "r1" });
    const assignments = link.of("job.assign");
    expect(assignments).toHaveLength(2);
    const managerAssign = assignments.find((m) => m.run.runId === manager)!;
    const workerAssign = assignments.find((m) => m.run.runId === worker)!;
    expect(managerAssign.run.manager).toEqual({ taskId: task, context: { taskId: task, title: "Test task", brief: expect.any(String) } });
    expect(workerAssign.run.manager).toBeUndefined();
    expect(deps.scheduler.runnerStates()[0]).toMatchObject({ running: 2, managers: 1 });
  });

  test("a manager assignment carries the hook's context and is failed when the hook returns null", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const task = addTask(deps);
    deps.scheduler.managerContext = (id) => (id === task ? { taskId: task, title: "Test task", brief: "the brief" } : null);

    addRun(deps, { taskId: task, role: "manager", createdAt: 1 });
    addRun(deps, { taskId: "gone", role: "manager", createdAt: 2 });
    deps.scheduler.kick();

    const assigned = link.of("job.assign")[0]!.run;
    expect(assigned.manager).toEqual({ taskId: task, context: { taskId: task, title: "Test task", brief: "the brief" } });
    const orphan = deps.db.select().from(schema.runs).all().find((r) => r.taskId === "gone")!;
    expect(orphan).toMatchObject({ status: "failed", error: "task not found" });
    expect(link.of("job.assign")).toHaveLength(1);
  });

  test("maxManagers is enforced: a second manager stays queued; maxManagers 0 never takes managers", () => {
    const deps = testDeps();
    connectRunner(deps, "r1", caps({ maxManagers: 1 }));
    const task = addTask(deps);
    deps.scheduler.managerContext = () => ({ taskId: task, title: "Test task", brief: "brief" });
    const m1 = addRun(deps, { taskId: task, role: "manager", createdAt: 1 });
    const m2 = addRun(deps, { taskId: task, role: "manager", createdAt: 2 });
    deps.scheduler.kick();
    expect(deps.runs.get(m1)).toMatchObject({ status: "assigned", runnerId: "r1" });
    expect(deps.runs.get(m2)).toMatchObject({ status: "queued", runnerId: null });

    // A different task's manager is capped the same way (the count is per runner).
    const other = addRun(deps, { taskId: addTask(deps), role: "manager", createdAt: 3 });
    deps.scheduler.kick();
    expect(deps.runs.get(other)).toMatchObject({ status: "queued" });

    // With the cap at 0 nothing is assigned.
    connectRunner(deps, "r2", caps({ maxManagers: 0 }));
    deps.scheduler.kick();
    expect(deps.runs.get(m2)).toMatchObject({ status: "queued", runnerId: null });
    expect(deps.runs.get(other)).toMatchObject({ status: "queued", runnerId: null });
  });

  test("worker runs of a task with a model policy are strict about their models; other runs are not", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps({ maxConcurrentJobs: 5 }));
    const plain = addTask(deps);
    const { settings } = deps.tasks.get(plain)!;
    const limited = addTask(deps, { settings: { ...settings, modelPolicy: { implementation: "p/a", review: null, light: null, pool: null } } });
    const runs = [
      addRun(deps, { taskId: limited, role: "worker", createdAt: 1 }),
      addRun(deps, { taskId: limited, role: "manager", createdAt: 2 }),
      addRun(deps, { taskId: plain, role: "worker", createdAt: 3 }),
      addRun(deps, { createdAt: 4 }),
    ];
    deps.scheduler.kick();
    const strict = (id: string) => link.of("job.assign").find((m) => m.run.runId === id)!.run.strictModels;
    expect(runs.map(strict)).toEqual([true, undefined, undefined, undefined]);
  });

  test("a worker run with stored overrides carries them in job.assign; plain runs carry none", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps());
    const task = addTask(deps);
    const overrides = { baseBranch: "orch/task-x", pushBranch: "orch/task-x", forcePush: true };
    const withOverrides = addRun(deps, { taskId: task, role: "worker", overrides, createdAt: 1 });
    const plain = addRun(deps, { createdAt: 2 });

    deps.scheduler.kick();

    expect(link.of("job.assign").find((m) => m.run.runId === withOverrides)!.run.overrides).toEqual(overrides);
    expect(link.of("job.assign").find((m) => m.run.runId === plain)!.run.overrides).toBeUndefined();
  });

  test("taskAttachments is true only for owner manager and worker task runs, including retries", () => {
    const deps = testDeps();
    const link = connectRunner(deps, "r1", caps({ maxConcurrentJobs: 10, maxManagers: 5, acceptUntrusted: true }));
    const task = addTask(deps);
    deps.scheduler.managerContext = (id) => ({ taskId: id, title: "Test task", brief: "brief" });
    const overrides = { baseBranch: "orch/task-x", pushBranch: "orch/task-x", forcePush: true };
    const manager = addRun(deps, { taskId: task, role: "manager", createdAt: 1 });
    const workerWithOverrides = addRun(deps, { taskId: task, role: "worker", overrides, createdAt: 2 });
    const workerNoOverrides = addRun(deps, { taskId: task, role: "worker", createdAt: 3 });
    const ordinary = addRun(deps, { createdAt: 4 });
    const roleWithoutTask = addRun(deps, { taskId: null, role: "worker", createdAt: 5 });
    const taskWithoutRole = addRun(deps, { taskId: task, role: null, createdAt: 6 });
    const untrustedWorker = addRun(deps, { taskId: task, role: "worker", trust: "untrusted", createdAt: 7 });

    deps.scheduler.kick();

    const assigned = (id: string) => link.of("job.assign").find((m) => m.run.runId === id)!.run;
    for (const id of [manager, workerWithOverrides, workerNoOverrides]) {
      expect(assigned(id).taskAttachments).toBe(true);
    }
    expect(assigned(workerWithOverrides).overrides).toEqual(overrides);
    expect(assigned(workerNoOverrides).overrides).toBeUndefined();
    for (const id of [ordinary, roleWithoutTask, taskWithoutRole, untrustedWorker]) {
      expect(deps.runs.get(id)).toMatchObject({ status: "assigned", runnerId: "r1" });
      expect(Object.hasOwn(assigned(id), "taskAttachments")).toBe(false);
    }

    // A retry derives the flag again from the stored run, not from the previous assignment.
    deps.runs.terminate(workerWithOverrides, "failed", "test");
    expect(deps.runs.retry(workerWithOverrides, 0)).toEqual({ ok: true });
    deps.scheduler.kick();
    const retried = link.of("job.assign").filter((m) => m.run.runId === workerWithOverrides).at(-1)!.run;
    expect(retried.taskAttachments).toBe(true);
  });
});
