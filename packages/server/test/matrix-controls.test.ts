import { describe, expect, test } from "bun:test";
import type { RunEvent } from "@orch/protocol";
import { addRun, addTask, caps, connectRunner, flowDef } from "./helpers";
import { ALICE, ROOM, setup } from "./matrix-helpers";

const TASK = "01JTASKAAAAAAAAAAAAAAAAAAA";
const RUN = "01JAAAAAAAAAAAAAAAGHJKMNPQ";
const SHORT = "GHJKMNPQ";
const OTHER_ROOM = "!other:ex.org";

const definition = flowDef({
  steps: [
    { id: "impl", name: "Implement", kind: "prompt", prompt: "go" },
    { id: "again", name: "Again", kind: "loop", to: "impl", maxIterations: 3, stop: { when: "ask" } },
    { id: "gate", name: "Gate", kind: "intervention", choices: [{ id: "pg", label: "Postgres" }, { id: "lite", label: "SQLite" }] },
    { id: "plain", name: "Plain", kind: "intervention" },
  ],
});

const PERM = {
  requestId: "perm1",
  toolCall: { title: "Edit file", rawInput: { path: "a.ts" } },
  options: [
    { optionId: "allow_once", name: "Allow", kind: "allow_once" },
    { optionId: "allow_always", name: "Always", kind: "allow_always" },
    { optionId: "reject_once", name: "Reject", kind: "reject_once" },
  ],
};

const GATE = {
  requestId: "gate1",
  message: "Which DB?\nPick one.",
  sessions: [
    { id: "agent", label: "impl", output: "need a decision" },
    { id: "slash:x", label: "x", output: "" },
  ],
  session: "slash:x",
  choices: [
    { id: "pg", label: "Postgres" },
    { id: "lite", label: "SQLite" },
  ],
};

function ev(runId: string, seq: number, type: RunEvent["type"], payload: unknown, stepId?: string): RunEvent {
  return { runId, seq, ts: Date.now(), type, payload, ...(stepId ? { stepId } : {}) } as RunEvent;
}

/** Task "Login" bound to ROOM with worker child RUN (held by connected runner r1, waiting for input). */
function world(opts: { matrix?: Record<string, unknown>; handler?: "user" | "manager" } = {}) {
  const s = setup(opts.matrix);
  const link = connectRunner(s.deps, "r1", caps());
  addTask(s.deps, { id: TASK, title: "Login" });
  s.svc.bind(ROOM, TASK);
  addRun(s.deps, {
    id: RUN,
    taskId: TASK,
    role: "worker",
    runnerId: "r1",
    status: "awaiting_input",
    interventionHandler: opts.handler ?? "user",
    definition,
  });
  let seq = 0;
  const emit = (type: RunEvent["type"], payload: unknown, stepId?: string, runId = RUN): void => {
    s.deps.runs.ingest(runId, [ev(runId, ++seq, type, payload, stepId)]);
  };
  return { ...s, link, emit };
}

describe("Matrix run controls", () => {
  test("!requests lists open permission requests and gates with the commands that answer them", async () => {
    const { say, emit } = world();
    expect(await say("!requests")).toEqual(['No open requests in task "Login".']);
    emit("acp.permission_request", PERM, "impl");
    emit("intervention.request", GATE, "gate");
    const out = (await say("!requests"))[0]!;
    expect(out).toContain(
      `${SHORT} permission perm1 — Edit file {"path":"a.ts"} — options: allow_once (Allow), allow_always (Always), reject_once (Reject) → !allow ${SHORT}#perm1 allow_once · !deny ${SHORT}#perm1`,
    );
    expect(out).toContain(
      `${SHORT} intervention gate1 [step gate] — "Which DB?" — choices: pg (Postgres), lite (SQLite) → !continue ${SHORT}#gate1 <choice> · !answer ${SHORT}#gate1 <text>`,
    );

    // From a room bound elsewhere, the task selector reaches it and the commands carry the task part.
    const ref = `01JTASKA/${SHORT}`;
    const other = (await say("!requests 01jtask", ALICE, OTHER_ROOM))[0]!;
    expect(other).toContain(`→ !allow ${ref}#perm1 allow_once · !deny ${ref}#perm1`);
    expect(await say(`!deny ${ref}#PERM1`, ALICE, OTHER_ROOM)).toEqual([`Denied Reject (reject_once) on ${ref}#perm1: Edit file {"path":"a.ts"}`]);
  });

  test("the task part of a reference grows until no other task shares it", async () => {
    const { deps, say, emit } = world();
    // Same first 8 characters as TASK (ULIDs created within the same ~256 ms).
    addTask(deps, { id: "01JTASKABBBBBBBBBBBBBBBBBB", title: "Twin" });
    emit("acp.permission_request", PERM, "impl");
    const ref = `01JTASKAA/${SHORT}`;
    const listing = (await say(`!requests ${TASK}`, ALICE, OTHER_ROOM))[0]!;
    expect(listing).toContain(`→ !allow ${ref}#perm1 allow_once · !deny ${ref}#perm1`);
    expect(await say(`!allow ${ref}`, ALICE, OTHER_ROOM)).toEqual([`Allowed Allow (allow_once) on ${ref}#perm1: Edit file {"path":"a.ts"}`]);
  });

  test("!answer chats with the gate's session through the REST schema", async () => {
    const { say, emit, link } = world();
    emit("intervention.request", GATE, "gate");
    expect(await say(`!answer ${SHORT} use pg`)).toEqual([`Sent to x on ${SHORT}.`]);
    expect(link.of("intervention.respond")).toEqual([
      { t: "intervention.respond", runId: RUN, requestId: "gate1", action: "message", session: "slash:x", text: "use pg" },
    ]);

    emit("intervention.resolved", { requestId: "gate1", action: "continue", choice: "pg" }, "gate");
    emit("intervention.request", { requestId: "gate2", message: "Ok?", sessions: [] }, "plain");
    expect((await say(`!answer ${SHORT} hello`))[0]).toContain("no session to chat with");
    expect(link.of("intervention.respond")).toHaveLength(1);
  });

  test("!continue on a gate with choices needs a valid one, by number or id", async () => {
    const { say, emit, link } = world();
    emit("intervention.request", GATE, "gate");
    const missing = (await say(`!continue ${SHORT}`))[0]!;
    expect(missing).toContain("needs a choice");
    expect(missing).toContain("1. Postgres (pg)");
    expect((await say(`!continue ${SHORT} mysql`))[0]).toContain("No such choice");
    expect(link.of("intervention.respond")).toHaveLength(0);

    expect(await say(`!continue ${SHORT} 2`)).toEqual([`Continued ${SHORT} with "SQLite".`]);
    expect(await say(`!continue ${SHORT} pg`)).toEqual([`Continued ${SHORT} with "Postgres".`]);
    expect(link.of("intervention.respond")).toEqual([
      { t: "intervention.respond", runId: RUN, requestId: "gate1", action: "continue", choice: "lite" },
      { t: "intervention.respond", runId: RUN, requestId: "gate1", action: "continue", choice: "pg" },
    ]);
  });

  test("!repeat only on ask-loop gates", async () => {
    const { say, emit, link } = world();
    emit("intervention.request", { requestId: "gate2", message: "Ok?", sessions: [] }, "plain");
    expect(await say(`!repeat ${SHORT}`)).toEqual([`Gate on ${SHORT} cannot repeat.`]);
    expect((await say(`!continue ${SHORT} pg`))[0]).toContain("has no choices");
    expect(link.of("intervention.respond")).toHaveLength(0);

    emit("intervention.resolved", { requestId: "gate2", action: "continue" }, "plain");
    emit(
      "intervention.request",
      { requestId: "loop1", message: "Again?", sessions: [], repeat: { toStepId: "impl", iteration: 2, maxIterations: 3 } },
      "again",
    );
    expect(await say(`!repeat ${SHORT}`)).toEqual([`Repeating ${SHORT} from step impl (pass 2 of 3).`]);
    expect(link.of("intervention.respond")).toEqual([{ t: "intervention.respond", runId: RUN, requestId: "loop1", action: "repeat" }]);
  });

  test("!allow picks the only allow_once option, else needs a known option id; !deny picks a reject option or none", async () => {
    const { say, emit, link } = world();
    emit("acp.permission_request", PERM, "impl");
    emit(
      "acp.permission_request",
      {
        requestId: "perm2",
        toolCall: { title: "Run shell" },
        options: [
          { optionId: "a1", name: "Always here", kind: "allow_always" },
          { optionId: "a2", name: "Always everywhere", kind: "allow_always" },
        ],
      },
      "impl",
    );
    // Two open: a bare `!allow` must not guess which one the user read.
    const both = (await say(`!allow ${SHORT}`))[0]!;
    expect(both).toStartWith(`${SHORT} has 2 open permission requests; name one:`);
    expect(both).toContain(`!allow ${SHORT}#perm2 <option>`);
    // A reject option is not something to allow: no answer goes out (the frame list below would show one).
    expect(await say(`!allow ${SHORT}#perm1 reject_once`)).toEqual([
      `${SHORT}#perm1 has no allow option "reject_once": !allow ${SHORT}#perm1 <option>. Allow options: allow_once (Allow), allow_always (Always)`,
    ]);
    expect(link.of("permission.respond")).toHaveLength(0);
    expect(await say(`!allow ${SHORT}#perm1`)).toEqual([`Allowed Allow (allow_once) on ${SHORT}#perm1: Edit file {"path":"a.ts"}`]);
    emit("acp.permission_resolved", { requestId: "perm1", optionId: "allow_once" }, "impl");

    expect((await say(`!allow ${SHORT}`))[0]).toBe(
      `Name the option to allow: !allow ${SHORT}#perm2 <option>. Allow options: a1 (Always here), a2 (Always everywhere)`,
    );
    expect((await say(`!allow ${SHORT} nope`))[0]).toContain(`has no allow option "nope"`);
    expect(await say(`!allow ${SHORT} a2`)).toEqual([`Allowed Always everywhere (a2) on ${SHORT}#perm2: Run shell`]);
    // No reject option: the denial carries no option.
    expect(await say(`!deny ${SHORT}`)).toEqual([`Denied on ${SHORT}#perm2: Run shell`]);
    expect(link.of("permission.respond").map((m) => [m.requestId, m.optionId])).toEqual([
      ["perm1", "allow_once"],
      ["perm2", "a2"],
      ["perm2", null],
    ]);
  });

  test("a command naming a request no longer open answers nothing, even if another one is open now", async () => {
    const { say, emit, link } = world({ handler: "manager" });
    emit("acp.permission_request", PERM, "impl");
    emit("intervention.request", GATE, "gate");
    // The manager answers both while the user reads them; the run then asks again.
    emit("acp.permission_resolved", { requestId: "perm1", optionId: "allow_once" }, "impl");
    emit("intervention.resolved", { requestId: "gate1", action: "continue", choice: "pg" }, "gate");
    emit("acp.permission_request", { ...PERM, requestId: "perm2", toolCall: { title: "Run shell" } }, "impl");
    emit("intervention.request", { ...GATE, requestId: "gate2" }, "gate");

    const stale = "is not an open";
    expect((await say(`!allow ${SHORT}#perm1 allow_once`))[0]).toContain(`${SHORT}#perm1 ${stale} permission request`);
    expect((await say(`!deny ${SHORT}#perm1`))[0]).toContain(stale);
    expect((await say(`!continue ${SHORT}#gate1 pg`))[0]).toContain(`${SHORT}#gate1 ${stale} intervention`);
    expect((await say(`!answer ${SHORT}#gate1 use pg`))[0]).toContain(stale);
    expect(link.of("permission.respond")).toHaveLength(0);
    expect(link.of("intervention.respond")).toHaveLength(0);

    expect(await say(`!continue ${SHORT}#gate2 pg`)).toEqual([`Continued ${SHORT} with "Postgres".`]);
    expect(link.of("intervention.respond")).toEqual([
      { t: "intervention.respond", runId: RUN, requestId: "gate2", action: "continue", choice: "pg" },
    ]);
    expect(await say(`!retry ${SHORT}#perm2`)).toEqual([`No child run of task "Login" matches "${SHORT}#perm2".`]);
  });

  test("!retry and !cancel reach only the task's own worker runs", async () => {
    const { deps, say } = world();
    const otherTask = addTask(deps, { title: "Elsewhere" });
    const foreign = addRun(deps, { taskId: otherTask, role: "worker", status: "failed" });
    const manager = addRun(deps, { taskId: TASK, role: "manager", status: "running" });
    expect(await say(`!retry ${foreign}`)).toEqual([`Run ${foreign} is not a child run of task "Login".`]);
    expect(await say(`!cancel ${manager.toLowerCase()}`)).toEqual([`Run ${manager} is not a child run of task "Login".`]);
    expect(deps.runs.get(foreign)!.status).toBe("failed");
    expect(deps.runs.get(manager)!.status).toBe("running");

    const failed = addRun(deps, { taskId: TASK, role: "worker", status: "failed", definition });
    expect(await say(`!retry ${failed.slice(-8)}`)).toEqual([`Retrying ${failed.slice(-8)}.`]);
    // Queued, or already assigned by the scheduler kick that follows.
    expect(["queued", "assigned"]).toContain(deps.runs.get(failed)!.status);

    const queued = addRun(deps, { taskId: TASK, role: "worker", status: "queued", runnerId: null });
    expect(await say(`!cancel ${queued.slice(-8)}`)).toEqual([`Cancelling ${queued.slice(-8)}.`]);
    expect(deps.runs.get(queued)!.status).toBe("cancelled");
    expect(await say(`!cancel ${queued.slice(-8)}`)).toEqual(["Run already finished"]);
  });

  test("!approve queues a run awaiting approval and refuses others", async () => {
    const { deps, say } = world();
    const waiting = addRun(deps, { taskId: TASK, role: "worker", status: "awaiting_approval", definition });
    expect(await say(`!approve ${waiting.slice(-8)}`)).toEqual([`Approved ${waiting.slice(-8)}; it is queued.`]);
    expect(["queued", "assigned"]).toContain(deps.runs.get(waiting)!.status);
    expect(await say(`!approve ${SHORT}`)).toEqual(["Run is awaiting_input, not awaiting approval"]);
  });

  test("a run prefix shared by two children is ambiguous; an unknown one says so", async () => {
    const { deps, say } = world();
    addRun(deps, { id: "01JBBBBBBBBBBBBBBB11111111", taskId: TASK, role: "worker", status: "running" });
    addRun(deps, { id: "01JBBBBBBBBBBBBBBB22222222", taskId: TASK, role: "worker", status: "running" });
    expect(await say("!cancel 01jbbb")).toEqual(['"01jbbb" matches 2 child runs of task "Login"; give more of the id.']);
    expect(await say("!cancel ZZZZ")).toEqual(['No child run of task "Login" matches "ZZZZ".']);
    expect(await say("!cancel")).toEqual(["Usage: !cancel [task/]run"]);
  });

  test("notifyRuns: request events arrive with the commands that answer them", async () => {
    const { svc, sent, emit } = world({ matrix: { notifyRuns: true }, handler: "manager" });
    await svc.flush();
    const before = sent.length;
    emit("acp.permission_request", PERM, "impl");
    await svc.flush();
    const notices = sent.slice(before).filter((s) => s.body.startsWith("[permission]"));
    expect(notices.map((s) => s.body)).toEqual([
      `[permission] ${SHORT} permission perm1 — Edit file {"path":"a.ts"} — options: allow_once (Allow), allow_always (Always), reject_once (Reject) → !allow ${SHORT}#perm1 allow_once · !deny ${SHORT}#perm1`,
    ]);
  });

  test("notifyRuns: awaiting_user names the run's open gate", async () => {
    const { svc, sent, emit } = world({ matrix: { notifyRuns: true } });
    await svc.flush();
    const before = sent.length;
    emit("intervention.request", { requestId: "gate2", message: "Ok?", sessions: [] }, "plain");
    emit("run.status", { status: "awaiting_input" });
    await svc.flush();
    const notices = sent.slice(before).filter((s) => s.body.startsWith("[awaiting_user]"));
    expect(notices.map((s) => s.body)).toEqual([`[awaiting_user] ${SHORT} intervention gate2 [step plain] — "Ok?" → !continue ${SHORT}#gate2`]);
  });
});
