import { describe, expect, test } from "bun:test";
import type { RunEvent } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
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

/** PERM's tool call as shown: an invisible character keeps clients from linking what looks like a host name. */
const TOOL = 'Edit file {"path":"a.\u200bts"}';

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
    const { deps, say, emit } = world();
    expect(await say("!requests")).toEqual(["No open requests in Login."]);
    emit("acp.permission_request", PERM, "impl");
    emit("intervention.request", GATE, "gate");
    const waiting = addRun(deps, { taskId: TASK, role: "worker", status: "awaiting_approval", name: "Fork PR" });
    const permission = (ref: string) =>
      `test flow · ${ref}\n✋ asks for permission\nStep: impl\nTool: ${TOOL}\n` +
      `Allow: !allow ${ref}#perm1 allow_once\nAlways: !allow ${ref}#perm1 allow_always\nReject: !deny ${ref}#perm1`;
    const [head, first, second, third] = (await say("!requests"))[0]!.split("\n\n");
    expect(head).toBe("Open requests in Login");
    expect(first).toBe(permission(SHORT));
    expect(second).toBe(
      `test flow · ${SHORT}\n✋ asks a question\nStep: gate\nQuestion: Which DB? Pick one.\n1. Postgres (pg)\n2. SQLite (lite)\n` +
        `Continue: !continue ${SHORT}#gate1 <n>\nReply to the agent: !answer ${SHORT}#gate1 <text>`,
    );
    expect(third).toEndWith(`Next: !approve ${waiting.slice(-8)}`);

    // From a room bound elsewhere, the task selector reaches it and the commands carry the task part.
    const ref = `01JTASKA/${SHORT}`;
    expect((await say("!requests 01jtask", ALICE, OTHER_ROOM))[0]).toContain(permission(ref));
    expect(await say(`!deny ${ref}#PERM1`, ALICE, OTHER_ROOM)).toEqual([`Denied for run ${ref}#perm1: Reject\nTool: ${TOOL}`]);
  });

  test("a form waits for the user, whoever handles the run, and only the web UI answers it", async () => {
    const { deps, say, emit, link } = world({ handler: "manager" });
    deps.db.update(schema.runs).set({ status: "running" }).where(eq(schema.runs.id, RUN)).run();
    const form = (requestId: string) => emit("acp.elicitation_request", { requestId, message: "Which https://evil.test?", requestedSchema: {} }, "impl");
    form("form1");
    for (const command of ["!tasks", "!status"]) expect((await say(command))[0]).toContain("❗ needs you: a run waits for you\nNext: !requests\n");
    expect((await say("!runs"))[0]).toContain("✋ waiting for you");
    expect((await say("!requests"))[0]).toEndWith(
      `${SHORT}\n✋ asks you to fill in a form\nStep: impl\nQuestion: Which https:\u200b//evil.\u200btest?\nNext: answer it in the web UI`,
    );
    expect(await say(`!allow ${SHORT}`)).toEqual([`Run ${SHORT} has no open permission request.`]);
    expect(await say(`!continue ${SHORT}`)).toEqual([`Run ${SHORT} has no open question.`]);
    // Handing the run back to the manager re-delivers its requests, but not a form.
    deps.manager.onHandlerChanged(RUN, "user");
    expect(deps.tasks.messages(TASK)).toEqual([]);
    expect(link.of("permission.respond")).toHaveLength(0);

    emit("acp.elicitation_resolved", { requestId: "form1", action: "accept" }, "impl");
    expect((await say("!status"))[0]).toContain("🟢 active: working");

    // A retry starts a new attempt: the form of the earlier one died with it.
    form("form2");
    emit("run.status", { status: "queued" });
    emit("run.status", { status: "running" });
    expect((await say("!status"))[0]).toContain("🟢 active: working");
    expect(await say("!requests")).toEqual(["No open requests in Login."]);
  });

  test.each(["done", "archived"] as const)("a paused run of a task that is %s waits for the user: its manager was stopped", async (status) => {
    const { deps, say, emit } = world({ handler: "manager" });
    emit("intervention.request", GATE, "gate");
    expect((await say("!status"))[0]).toContain("Runs: 1 waiting for the manager");
    expect((await say("!requests"))[0]).toContain("The manager is asked too");
    deps.db.update(schema.tasks).set({ status }).where(eq(schema.tasks.id, TASK)).run();
    const text = (await say("!status"))[0]!;
    expect(text).toContain(`❗ needs you: a run waits for you (the task is ${status})\nNext: !requests\n`);
    expect(text).toContain("Runs: 1 waiting for you");
    expect((await say("!requests"))[0]).not.toContain("The manager");
  });

  describe("a request the manager handles", () => {
    type Say = (text: string) => Promise<string[]>;
    const managers = (deps: AppDeps) => deps.tasks.taskRuns(TASK).filter((r) => r.role === "manager");
    const waitsForManager = async (say: Say) => {
      expect((await say("!status"))[0]).toContain("🟢 active: waiting, a run needs an answer from the manager\nThere is nothing you need to do.");
      expect((await say("!runs"))[0]).toContain("✋ waiting for the manager");
      expect((await say("!requests"))[0]).toContain("The manager is asked too");
    };
    const waitsForUser = async (say: Say) => {
      const tasks = (await say("!tasks"))[0]!;
      expect(tasks).toStartWith("1. Login (this room's task)\n❗ needs you: a run waits for you\nNext: !requests\nRuns: 1 waiting for you");
      expect((await say("!status"))[0]).toContain("❗ needs you: a run waits for you\nNext: !requests\n");
      expect((await say("!runs"))[0]).toContain("✋ waiting for you");
      expect((await say("!requests"))[0]).not.toContain("The manager");
    };

    test("waits for the user once the manager read it and exited idle", async () => {
      const { deps, say, emit } = world({ handler: "manager" });
      addTask(deps, { title: "Newer" });
      emit("intervention.request", GATE, "gate");
      const [manager] = managers(deps);
      await waitsForManager(say);
      deps.tasks.ackInbox(TASK, deps.tasks.messages(TASK).at(-1)!.seq);
      await waitsForManager(say);
      emit("run.status", { status: "succeeded" }, undefined, manager!.id);
      expect(managers(deps)).toHaveLength(1);
      await waitsForUser(say);
    });

    test("waits for the user when the task was done and is reopened, since nothing starts a manager", async () => {
      const { deps, say, emit } = world({ handler: "manager" });
      emit("intervention.request", GATE, "gate");
      const [manager] = managers(deps);
      deps.tasks.ackInbox(TASK, deps.tasks.messages(TASK).at(-1)!.seq);
      await say("!done");
      deps.runs.terminate(manager!.id, "cancelled");
      await say("!reopen");
      expect(managers(deps)).toHaveLength(1);
      await waitsForUser(say);
    });

    test("unread, it waits for the manager it will start, but not for one that only the user restarts", async () => {
      const { deps, say } = world({ handler: "manager" });
      // Stored without a delivery, so no manager run exists yet.
      deps.db.insert(schema.taskMessages).values({ taskId: TASK, seq: 1, role: "event", text: "asked", ts: 1 }).run();
      expect((await say("!status"))[0]).toContain("Runs: 1 waiting for the manager");
      addRun(deps, { taskId: TASK, role: "manager", status: "failed" });
      deps.tasks.setNeedsInput(TASK);
      expect((await say("!status"))[0]).toContain("❗ needs you: the manager stopped, and a run waits for you");
    });
  });

  test("a mistyped command or request id is echoed without links or mentions", async () => {
    const { say } = world();
    expect(await say("!foo")).toEqual(["Unknown command !foo. !help lists the commands."]);
    for (const text of ["!foo@bob:ex.org", "!https://evil.test", `!allow ${SHORT}#https://evil.test`, `!continue ${SHORT}#@bob:ex.org`]) {
      const [answer] = await say(text);
      expect(answer).toMatch(/Unknown command|is not an open/);
      expect(answer).not.toMatch(/https:\/\/|evil\.test|@bob|ex\.org/);
    }
  });

  test("a choice label copied from the bot's message is accepted", async () => {
    const { deps, say, emit, link } = world();
    const long = "word ".repeat(40);
    const choices = [
      { id: "pg", label: "Node.js" },
      { id: "lite", label: `Long ${long}` },
      { id: "s1", label: `Same ${long} 1` },
      { id: "s2", label: `Same ${long} 2` },
    ];
    emit("intervention.request", { ...GATE, choices }, "gate");
    const shown = [...(await say(`!continue ${SHORT}`))[0]!.matchAll(/^\d\. (.*) \(\w+\)$/gm)].map((m) => m[1]!);
    expect(shown[0]).toBe("Node.\u200bjs");
    for (const label of [shown[0], "node.js", shown[1]]) await say(`!continue ${SHORT} ${label}`);
    expect(link.of("intervention.respond").map((m) => m.choice)).toEqual(["pg", "pg", "lite"]);
    // Cut, these two look the same.
    expect((await say(`!continue ${SHORT} ${shown[2]}`))[0]).toContain("no such choice");
    // More than what is shown must be the whole label.
    expect((await say(`!continue ${SHORT} Long ${long}but different`))[0]).toContain("no such choice");

    deps.tasks.append({ taskId: TASK, role: "manager", text: "Which?", choices });
    expect(await say(`!pick ${shown[0]}`)).toEqual(["Picked Node.\u200bjs."]);
  });

  test("hints about a run name its task in commands, except in the task's own room", async () => {
    const { deps, svc, say, emit } = world();
    emit("acp.permission_request", PERM, "impl");
    expect((await say("!cancel ZZZZ"))[0]).toEndWith('matches "ZZZZ". !runs lists the runs.');
    expect((await say(`!allow ${SHORT}#zzz`))[0]).toEndWith("timed out. !requests lists the open ones.");
    const elsewhere = async () => {
      expect(await say("!cancel 01jtask/ZZZZ", ALICE, OTHER_ROOM)).toEqual(['No run of Login matches "ZZZZ". !runs 01JTASKA lists the runs.']);
      expect((await say(`!allow 01jtask/${SHORT}#zzz`, ALICE, OTHER_ROOM))[0]).toEndWith("timed out. !requests 01JTASKA lists the open ones.");
      expect((await say("!runs 01JTASKA", ALICE, OTHER_ROOM))[0]).toStartWith("Runs of Login");
      expect((await say("!requests 01JTASKA", ALICE, OTHER_ROOM))[0]).toStartWith("Open requests in Login");
    };
    // A room without a task, then one that follows another task.
    await elsewhere();
    svc.bind(OTHER_ROOM, addTask(deps, { id: "01KOTHERAAAAAAAAAAAAAAAAAA", title: "Other" }));
    await elsewhere();
  });

  test("the task part of a reference grows until no other task shares it", async () => {
    const { deps, say, emit } = world();
    // Same first 8 characters as TASK (ULIDs created within the same ~256 ms).
    addTask(deps, { id: "01JTASKABBBBBBBBBBBBBBBBBB", title: "Twin" });
    emit("acp.permission_request", PERM, "impl");
    const ref = `01JTASKAA/${SHORT}`;
    const listing = (await say(`!requests ${TASK}`, ALICE, OTHER_ROOM))[0]!;
    expect(listing).toContain(`!allow ${ref}#perm1 allow_once\n`);
    expect(await say(`!allow ${ref}`, ALICE, OTHER_ROOM)).toEqual([`Allowed for run ${ref}#perm1: Allow\nTool: ${TOOL}`]);
  });

  test("!answer chats with the gate's session through the REST schema", async () => {
    const { say, emit, link } = world();
    emit("intervention.request", GATE, "gate");
    expect(await say(`!answer ${SHORT} use pg`)).toEqual([`Sent to x in run ${SHORT}.`]);
    expect(link.of("intervention.respond")).toEqual([
      { t: "intervention.respond", runId: RUN, requestId: "gate1", action: "message", session: "slash:x", text: "use pg" },
    ]);

    emit("intervention.resolved", { requestId: "gate1", action: "continue", choice: "pg" }, "gate");
    emit("intervention.request", { requestId: "gate2", message: "Ok?", sessions: [] }, "plain");
    expect((await say(`!answer ${SHORT} hello`))[0]).toContain("no agent to reply to");
    expect(link.of("intervention.respond")).toHaveLength(1);
  });

  test("!continue on a gate with choices needs a valid one, by number or id", async () => {
    const { say, emit, link } = world();
    emit("intervention.request", GATE, "gate");
    const missing = (await say(`!continue ${SHORT}`))[0]!;
    expect(missing).toContain("needs a choice");
    expect(missing).toContain("1. Postgres (pg)");
    expect((await say(`!continue ${SHORT} mysql`))[0]).toContain("no such choice");
    expect(link.of("intervention.respond")).toHaveLength(0);

    expect(await say(`!continue ${SHORT} 2`)).toEqual([`Continued run ${SHORT} with SQLite.`]);
    expect(await say(`!continue ${SHORT} pg`)).toEqual([`Continued run ${SHORT} with Postgres.`]);
    expect(link.of("intervention.respond")).toEqual([
      { t: "intervention.respond", runId: RUN, requestId: "gate1", action: "continue", choice: "lite" },
      { t: "intervention.respond", runId: RUN, requestId: "gate1", action: "continue", choice: "pg" },
    ]);
  });

  test("only the assistant room uses substituted choice labels, and ambiguous labels never select a choice", async () => {
    const { say, emit, link } = world();
    const hand = { id: "pg", label: "✋ Go" };
    emit("intervention.request", { ...GATE, choices: [hand, { id: "lite", label: "Stay" }] }, "gate");

    expect((await say(`!continue ${SHORT} □ Go`))[0]).toContain("no such choice");
    await say(`!continue ${SHORT} ✋ Go`);
    expect(link.of("intervention.respond").map((m) => m.choice)).toEqual(["pg"]);

    await say("!assistant", ALICE, OTHER_ROOM);
    const command = `!continue ${TASK}/${SHORT}`;
    expect((await say(command, ALICE, OTHER_ROOM))[0]).toContain("1. □ Go (pg)");
    await say(`${command} □ Go`, ALICE, OTHER_ROOM);
    expect(link.of("intervention.respond").map((m) => m.choice)).toEqual(["pg", "pg"]);

    emit("intervention.request", { ...GATE, requestId: "gate2", choices: [hand, { id: "lite", label: "□ Go" }] }, "gate");
    expect((await say(`${command} □ Go`, ALICE, OTHER_ROOM))[0]).toContain("no such choice");
    expect(link.of("intervention.respond")).toHaveLength(2);
    await say(`${command} 1`, ALICE, OTHER_ROOM);
    await say(`${command} lite`, ALICE, OTHER_ROOM);
    expect(link.of("intervention.respond").slice(2).map((m) => m.choice)).toEqual(["pg", "lite"]);
  });

  test("!repeat only on ask-loop gates", async () => {
    const { say, emit, link } = world();
    emit("intervention.request", { requestId: "gate2", message: "Ok?", sessions: [] }, "plain");
    expect(await say(`!repeat ${SHORT}`)).toEqual([`Run ${SHORT} is not in a loop that can repeat.`]);
    expect((await say(`!continue ${SHORT} pg`))[0]).toContain("has no choices");
    expect(link.of("intervention.respond")).toHaveLength(0);

    emit("intervention.resolved", { requestId: "gate2", action: "continue" }, "plain");
    emit(
      "intervention.request",
      { requestId: "loop1", message: "Again?", sessions: [], repeat: { toStepId: "impl", iteration: 2, maxIterations: 3 } },
      "again",
    );
    expect(await say(`!repeat ${SHORT}`)).toEqual([`Repeating run ${SHORT} from step impl (pass 2 of 3).`]);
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
    expect(both).toStartWith(`Run ${SHORT} has 2 open permission requests. Name the one you mean:`);
    expect(both).toContain(`!allow ${SHORT}#perm2 a2`);
    // A reject option is not something to allow: no answer goes out (the frame list below would show one).
    const refused = (await say(`!allow ${SHORT}#perm1 reject_once`))[0]!;
    expect(refused).toStartWith('There is no option "reject_once" to allow.');
    expect(refused).toContain(`Always: !allow ${SHORT}#perm1 allow_always`);
    expect(link.of("permission.respond")).toHaveLength(0);
    expect(await say(`!allow ${SHORT}#perm1`)).toEqual([`Allowed for run ${SHORT}#perm1: Allow\nTool: ${TOOL}`]);
    emit("acp.permission_resolved", { requestId: "perm1", optionId: "allow_once" }, "impl");

    const unnamed = (await say(`!allow ${SHORT}`))[0]!;
    expect(unnamed).toStartWith("Name the option to allow.");
    expect(unnamed).toContain(`Always here: !allow ${SHORT}#perm2 a1\nAlways everywhere: !allow ${SHORT}#perm2 a2`);
    expect((await say(`!allow ${SHORT} nope`))[0]).toContain('no option "nope"');
    expect(await say(`!allow ${SHORT} a2`)).toEqual([`Allowed for run ${SHORT}#perm2: Always everywhere\nTool: Run shell`]);
    // No reject option: the denial carries no option.
    expect(await say(`!deny ${SHORT}`)).toEqual([`Denied for run ${SHORT}#perm2\nTool: Run shell`]);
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
    expect((await say(`!continue ${SHORT}#gate1 pg`))[0]).toContain(`${SHORT}#gate1 ${stale} question`);
    expect((await say(`!answer ${SHORT}#gate1 use pg`))[0]).toContain(stale);
    expect(link.of("permission.respond")).toHaveLength(0);
    expect(link.of("intervention.respond")).toHaveLength(0);

    expect(await say(`!continue ${SHORT}#gate2 pg`)).toEqual([`Continued run ${SHORT} with Postgres.`]);
    expect(link.of("intervention.respond")).toEqual([
      { t: "intervention.respond", runId: RUN, requestId: "gate2", action: "continue", choice: "pg" },
    ]);
    expect(await say(`!retry ${SHORT}#perm2`)).toEqual([`No run of Login matches "${SHORT}#perm2". !runs lists the runs.`]);
  });

  test("!retry and !cancel reach only the task's own worker runs", async () => {
    const { deps, say } = world();
    const otherTask = addTask(deps, { title: "Elsewhere" });
    const foreign = addRun(deps, { taskId: otherTask, role: "worker", status: "failed" });
    const manager = addRun(deps, { taskId: TASK, role: "manager", status: "running" });
    expect(await say(`!retry ${foreign}`)).toEqual([`Run ${foreign} does not belong to Login.`]);
    expect(await say(`!cancel ${manager.toLowerCase()}`)).toEqual([`Run ${manager} does not belong to Login.`]);
    expect(deps.runs.get(foreign)!.status).toBe("failed");
    expect(deps.runs.get(manager)!.status).toBe("running");

    const failed = addRun(deps, { taskId: TASK, role: "worker", status: "failed", definition });
    expect(await say(`!retry ${failed.slice(-8)}`)).toEqual([`Retrying run ${failed.slice(-8)}.`]);
    // Queued, or already assigned by the scheduler kick that follows.
    expect(["queued", "assigned"]).toContain(deps.runs.get(failed)!.status);

    const queued = addRun(deps, { taskId: TASK, role: "worker", status: "queued", runnerId: null });
    expect(await say(`!cancel ${queued.slice(-8)}`)).toEqual([`Cancelling run ${queued.slice(-8)}.`]);
    expect(deps.runs.get(queued)!.status).toBe("cancelled");
    expect(await say(`!cancel ${queued.slice(-8)}`)).toEqual([`Run ${queued.slice(-8)} already ended: 🚫 cancelled.`]);
  });

  test("a command with the id of an assistant run answers as for an unknown one", async () => {
    const { deps, say } = world();
    const chat = addRun(deps, { role: "assistant", conversationId: "c1", status: "running" });
    for (const command of ["!cancel", "!retry"]) {
      expect(await say(`${command} ${chat}`)).toEqual([`No run of Login matches "${chat}". !runs lists the runs.`]);
    }
    expect(deps.runs.get(chat)!.status).toBe("running");
  });

  test("!approve queues a run awaiting approval and refuses others", async () => {
    const { deps, say } = world();
    const waiting = addRun(deps, { taskId: TASK, role: "worker", status: "awaiting_approval", definition });
    expect(await say(`!approve ${waiting.slice(-8)}`)).toEqual([`Approved run ${waiting.slice(-8)}. It is queued now.`]);
    expect(["queued", "assigned"]).toContain(deps.runs.get(waiting)!.status);
    expect(await say(`!approve ${SHORT}`)).toEqual([`Run ${SHORT} does not need approval. It is ✋ waiting for you.`]);
  });

  test("a run prefix shared by two children is ambiguous; an unknown one says so", async () => {
    const { deps, say } = world();
    addRun(deps, { id: "01JBBBBBBBBBBBBBBB11111111", taskId: TASK, role: "worker", status: "running" });
    addRun(deps, { id: "01JBBBBBBBBBBBBBBB22222222", taskId: TASK, role: "worker", status: "running" });
    expect(await say("!cancel 01jbbb")).toEqual(['"01jbbb" matches 2 runs of Login. Give more of the id.']);
    expect(await say("!cancel ZZZZ")).toEqual(['No run of Login matches "ZZZZ". !runs lists the runs.']);
    expect(await say("!cancel")).toEqual(["Usage: !cancel [task/]run"]);
  });

  test("notifyRuns: request events arrive with the commands that answer them", async () => {
    const { svc, sent, emit } = world({ matrix: { notifyRuns: true }, handler: "manager" });
    await svc.flush();
    const before = sent.length;
    emit("acp.permission_request", PERM, "impl");
    await svc.flush();
    const notices = sent.slice(before);
    expect(notices.map((s) => s.msgtype)).toEqual(["m.notice"]);
    expect(notices[0]!.body).toContain(`✋ asks for permission\nThe manager is asked too; you may answer first.\nStep: impl\nTool: ${TOOL}\nAllow: !allow ${SHORT}#perm1 allow_once`);
  });

  test("notifyRuns: awaiting_user names the run's open gate", async () => {
    const { svc, sent, emit } = world({ matrix: { notifyRuns: true } });
    await svc.flush();
    const before = sent.length;
    emit("intervention.request", { requestId: "gate2", message: "Ok?", sessions: [] }, "plain");
    emit("run.status", { status: "awaiting_input" });
    await svc.flush();
    expect(sent.slice(before).map((s) => s.body)).toEqual([
      `test flow · ${SHORT}\n✋ asks a question\nStep: plain\nQuestion: Ok?\nContinue: !continue ${SHORT}#gate2`,
    ]);
  });
});
