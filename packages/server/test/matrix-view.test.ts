import { describe, expect, test } from "bun:test";
import { RUN_STATUSES, type RunStatus, TASK_STATUSES } from "@orch/protocol";
import type { OpenRequest, UnansweredRequest } from "../src/manager";
import { CHUNK_MAX, CONTENT_MAX_BYTES, type RichText, richChunks } from "../src/matrix-format";
import {
  defaultAllow,
  duration,
  HELP_VIEW,
  isShownLabel,
  orderRuns,
  orderTasks,
  requestBlock,
  RUN_LABELS,
  runBlock,
  runCounts,
  runLabel,
  type RunOverview,
  type RunState,
  runsView,
  safe,
  shortRunId,
  statusNotice,
  statusView,
  TASK_LABELS,
  type TaskOverview,
  taskHeadline,
  tasksView,
} from "../src/matrix-view";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const HOSTILE = "*x*\n2. <b>fake</b> [a](https://evil.test) `!deny` @bob:ex.org #room:ex.org localhost:3000/x sms:+1555 \u202egnp";

let n = 0;
function run(status: RunStatus, over: Partial<RunOverview> = {}): RunOverview {
  return {
    id: `01JRUN${String(++n).padStart(20, "0")}`,
    status,
    waitsFor: status === "awaiting_input" || status === "awaiting_approval" ? "user" : null,
    name: "Fix form",
    createdAt: NOW - 20 * MIN,
    startedAt: NOW - 12 * MIN,
    finishedAt: ["succeeded", "failed", "cancelled"].includes(status) ? NOW - 5 * MIN : null,
    retried: false,
    error: null,
    step: null,
    pullRequests: [],
    ...over,
  };
}

function task(over: Partial<TaskOverview> = {}): TaskOverview {
  return { id: "01JTASKAAAAAAAAAAAAAAAAAAA", title: "Login", status: "active", openQuestion: false, manager: { status: "running", busy: false }, copy: null, runs: [], ...over };
}

const body = (text: RichText): string => richChunks(text).map((c) => c.body).join("\n\n");
const html = (text: RichText): string => richChunks(text).map((c) => c.html).join("");

describe("vocabulary", () => {
  test("every status has an icon and its own word, without internal names", () => {
    for (const labels of [RUN_LABELS, TASK_LABELS]) {
      const all = Object.values(labels);
      expect(new Set(all.map((l) => l.word)).size).toBe(all.length);
      expect(new Set(all.map((l) => l.icon)).size).toBe(all.length);
      for (const l of all) expect(l.word).toMatch(/^[a-z ]+$/);
    }
  });

  test.each([...RUN_STATUSES])("a %s run is shown with icon and word, and counted", (status) => {
    const r = run(status);
    const { icon, word } = runLabel(r);
    expect(body([runBlock(r, "REF", { now: NOW })])).toContain(`${icon} ${word}`);
    expect(runCounts([r])).toBe(`1 ${r.waitsFor === "user" ? "waiting for you" : word}`);
  });

  test.each([...TASK_STATUSES])("a %s task is shown with icon and word", (status) => {
    expect(taskHeadline(task({ status }))).toStartWith(`${TASK_LABELS[status].icon} ${TASK_LABELS[status].word}`);
  });

  test("durations", () => {
    expect([5_000, 12 * MIN, 125 * MIN, 120 * MIN, 76 * 60 * MIN].map(duration)).toEqual(["5 s", "12 min", "2 h 5 min", "2 h", "3 d 4 h"]);
  });
});

describe("tasks", () => {
  test("progress leaves out zero counts; waiting names who has to act", () => {
    const runs = [
      run("running"),
      run("running"),
      run("awaiting_input"),
      run("awaiting_input", { waitsFor: "manager" }),
      run("running", { waitsFor: "user" }),
      run("succeeded"),
      run("failed"),
    ];
    expect(runCounts(runs)).toBe("2 running · 2 waiting for you · 1 waiting for the manager · 1 finished · 1 failed");
    expect(runCounts([])).toBe("");
    expect(body(tasksView([task()], undefined, true))).toContain("Runs: none yet");
  });

  test("tasks needing the user come first, done ones last; numbers and commands follow the shown order", () => {
    const list = orderTasks([
      task({ id: "D".repeat(26), title: "Closed", status: "done" }),
      task({ id: "W".repeat(26), title: "Busy", runs: [run("running")] }),
      task({ id: "Q".repeat(26), title: "Asked", status: "needs_input", openQuestion: true }),
      task({ id: "R".repeat(26), title: "Paused", runs: [run("awaiting_input")] }),
    ]);
    expect(list.map((t) => t.title)).toEqual(["Asked", "Paused", "Busy", "Closed"]);
    expect(body(tasksView(list, "R".repeat(26), true))).toBe(
      [
        "1. Asked\n❗ needs you: the manager asked you a question\nNext: !use 1, then !pick\nRuns: none yet · id QQQQQQQQ",
        "2. Paused (this room's task)\n❗ needs you: a run waits for you\nNext: !requests\nRuns: 1 waiting for you · id RRRRRRRR",
        "3. Busy\n🟢 active: working\nRuns: 1 running · id WWWWWWWW",
        "4. Closed\n✅ done\nRuns: none yet · id DDDDDDDD",
      ].join("\n\n"),
    );
    expect(body(tasksView([list[1]!], undefined, true))).toContain("Next: !requests 1");
  });

  test("needs_input without an open question never points to !pick", () => {
    const stopped = task({ status: "needs_input", manager: { status: "failed", busy: true } });
    for (const text of [tasksView([stopped], undefined, true), tasksView([stopped], stopped.id, true), statusView(stopped, {}, "")]) {
      expect(body(text)).toContain("the manager stopped");
      expect(body(text)).toContain("send a message here to restart the manager");
      expect(body(text)).not.toMatch(/pick|question/);
    }
    expect(taskHeadline(task({ status: "needs_input" }))).toEndWith("the manager waits for your message");
    expect(body(statusNotice("Login", "needs_input", false)!)).not.toContain("!pick");
  });

  test("an unanswered question of a reopened task still needs the user; one of a closed task does not", () => {
    const asked = task({ id: "Q".repeat(26), title: "Reopened", openQuestion: true });
    const list = orderTasks([task({ title: "Busy", runs: [run("running")] }), asked]);
    expect(body(tasksView(list, undefined, true))).toStartWith("1. Reopened\n❗ needs you: the manager asked you a question\nNext: !use 1, then !pick\n");
    const text = body(statusView(asked, {}, ""));
    expect(text).toContain("❗ needs you: the manager asked you a question\nNext: !pick\n");
    expect(text).not.toContain("nothing you need to do");
    for (const status of ["done", "archived"] as const) {
      const closed = body(statusView({ ...asked, status }, {}, ""));
      expect(closed).toContain("There is nothing you need to do.");
      expect(closed).not.toContain("!pick");
    }
  });

  test("a repository being copied, or whose copy failed, is named as the reason", () => {
    const manager = { status: null, busy: true };
    const copying = body(statusView(task({ copy: "copying", manager }), {}, ""));
    expect(copying).toContain("🟢 active: waiting for its repository to be copied\nThere is nothing you need to do.");
    expect(copying).toContain("Manager: starts once the repository is copied");

    // A user can also make a repository with a failed copy the first one of an active task.
    for (const status of ["needs_input", "active"] as const) {
      const failed = task({ copy: "failed", manager, status });
      const text = body(statusView(failed, {}, ""));
      expect(text).toContain("❗ needs you: copying the repository failed\nNext: send a message here to retry the copying\n");
      expect(text).toContain("Manager: cannot start, copying the repository failed");
      expect(body(tasksView([failed], undefined, true))).toContain("Next: !use 1, then send a message here to retry the copying");
    }
    // It keeps no live manager from working, and a closed task is just closed.
    expect(taskHeadline(task({ copy: "copying", manager: { status: "running", busy: true } }))).toEndWith("active: working");
    expect(taskHeadline(task({ copy: "failed", manager, status: "done" }))).toBe("✅ done");
  });

  test("an active task says whether it works, waits or failed", () => {
    expect(taskHeadline(task({ manager: { status: "running", busy: true } }))).toEndWith("working");
    expect(taskHeadline(task({ manager: { status: "queued", busy: true } }))).toEndWith("waiting for a runner");
    expect(taskHeadline(task({ runs: [run("awaiting_input", { waitsFor: "manager" })] }))).toContain("waiting, a run needs an answer from the manager");
    expect(taskHeadline(task())).toContain("waiting, nothing is running");
    const old = run("failed", { finishedAt: NOW - 60 * MIN });
    expect(taskHeadline(task({ runs: [old] }))).toEndWith("the last run failed");
    expect(taskHeadline(task({ runs: [old, run("succeeded")] }))).not.toContain("failed");
  });

  test("an empty listing suggests !new only where it works", () => {
    expect(body(tasksView([], undefined, true))).toBe("There are no tasks. !new [title] opens a draft of a new one.");
    expect(body(tasksView([], undefined, false))).toBe("There are no tasks. Create one in the web UI.");
  });

  test("a starting manager is not waiting for a runner", () => {
    const text = body(statusView(task({ manager: { status: "assigned", busy: true } }), {}, ""));
    expect(text).toContain("🟢 active: the manager is starting");
    expect(text).toContain("Manager: starting");
    expect(text).not.toContain("runner");
  });

  test("status names branches and final pull requests only where they exist", () => {
    const calm = body(statusView(task(), {}, ""));
    expect(calm).toContain("There is nothing you need to do.");
    expect(calm).toContain("Manager: idle, ready for messages");
    expect(calm).not.toMatch(/integration|pull request/i);
    const integration = {
      "gitea:orch/app": { branch: "orch/task-x" },
      "acme/app": { branch: "orch/task-x", finalPr: { number: 9, url: "https://github.com/acme/app/pull/9" } },
    };
    const text = statusView(task({ runs: [run("awaiting_input")] }), integration, "01JTASKA");
    expect(body(text)).toContain("Next: !requests 01JTASKA");
    expect(body(text)).toContain("orch/app (Gitea)\nIntegration branch: orch/task-x\n\nacme/app");
    expect(html(text)).toContain('Final pull request: <a href="https://github.com/acme/app/pull/9">acme/app#9</a>');
  });
});

describe("runs", () => {
  const view = (runs: RunOverview[], shown = runs) => runsView("Login", runs, shown, { selector: "", refPrefix: "", now: NOW });

  test("a run without a pull request does not mention one; several are listed", () => {
    const plain = run("running", { step: { id: "impl", name: "Implement", position: 2, total: 4 } });
    expect(body([runBlock(plain, "REF", { now: NOW })])).toBe("Fix form · REF\n▶️ running for 12 min\nStep 2 of 4: Implement");
    const two = run("succeeded", { pullRequests: ["https://github.com/acme/app/pull/9", "https://git.test/orch/app/pulls/3", "javascript:alert(1)"] });
    expect(body([runBlock(two, "REF", { now: NOW })])).toBe(
      "Fix form · REF\n✅ finished 5 min ago\nPull requests: https://github.com/acme/app/pull/9, https://git.test/orch/app/pulls/3",
    );
    expect(html([runBlock(two, "REF", { now: NOW })])).toContain(
      '<a href="https://github.com/acme/app/pull/9">acme/app#9</a>, <a href="https://git.test/orch/app/pulls/3">orch/app#3</a>',
    );
  });

  test("a failed run shows its error on one bounded line; a waiting one the command", () => {
    const failed = body([runBlock(run("failed", { error: `boom\n${"x".repeat(5000)}` }), "REF", { now: NOW })]).split("\n");
    expect(failed).toHaveLength(3);
    expect(failed[2]).toStartWith("Error: boom xxx");
    expect(failed[2]!.length).toBeLessThan(250);
    expect(body([runBlock(run("awaiting_approval"), "REF", { now: NOW })])).toEndWith("Next: !approve REF");
    // The times of a retried run are those of its first attempt.
    expect(body([runBlock(run("running", { retried: true }), "REF", { now: NOW })])).toEndWith("▶️ running (retried) · first started 12 min ago");
    expect(body([runBlock(run("queued", { retried: true, startedAt: null }), "REF", { now: NOW })])).toEndWith("⏳ queued (retried) · created 20 min ago");
  });

  test("a run that can be retried shows the id of its step", () => {
    const step = { id: "commit_msg", name: "Commit message", position: 2, total: 3 };
    const stepLine = (r: RunOverview) => body([runBlock(r, "REF", { now: NOW })]).split("\n")[2];
    for (const status of ["failed", "cancelled"] as const) expect(stepLine(run(status, { step }))).toBe("Step 2 of 3: Commit message (commit_msg)");
    expect(html([runBlock(run("failed", { step }), "REF")])).toContain("(<code>commit_msg</code>)");
    expect(stepLine(run("running", { step }))).toBe("Step 2 of 3: Commit message");
    expect(stepLine(run("failed", { step: { ...step, name: "commit_msg" } }))).toBe("Step 2 of 3: commit_msg");
  });

  test("waiting for the user, then live, then finished; a cut list says what is missing", () => {
    const done = run("succeeded");
    const live = run("queued");
    const waiting = run("awaiting_input");
    const later = run("failed", { finishedAt: NOW });
    const ordered = orderRuns<RunState>([done, live, waiting, later]);
    expect(ordered.map((r) => r.id)).toEqual([waiting, live, later, done].map((r) => r.id));

    const text = body(view([waiting, live, later, done], [waiting, live]));
    expect(text).toContain(shortRunId(live.id));
    expect(text).not.toContain(shortRunId(done.id));
    expect(text).toEndWith("2 more runs not shown: 1 finished · 1 failed. The web UI lists all of them.");
    expect(body(view([done]))).not.toContain("not shown");
    expect(body(view([]))).toBe("Login has no runs yet.");
  });
});

describe("requests", () => {
  const gate = (over: object) =>
    ({ runId: "r", seq: 1, ts: NOW, stepId: "gate", type: "intervention.request", payload: { requestId: "gate1", message: "Which DB?", sessions: [], ...over } }) as OpenRequest;

  test("a gate lists its numbered choices and only the commands it takes", () => {
    const choices = [{ id: "pg", label: "Postgres" }, { id: "yes", label: "Yes" }];
    const r = run("awaiting_input", { waitsFor: "manager", step: { id: "gate", name: "Pick a DB", position: 1, total: 2 } });
    expect(body([requestBlock("REF", gate({ choices }), r)])).toBe(
      [
        "Fix form · REF",
        "✋ asks a question",
        "The manager is asked too; you may answer first.",
        "Step: Pick a DB",
        "Question: Which DB?",
        "1. Postgres (pg)",
        "2. Yes",
        "Continue: !continue REF#gate1 <n>",
      ].join("\n"),
    );
    const loop = body([requestBlock("REF", gate({ sessions: [{ id: "a", label: "a", output: "" }], repeat: { toStepId: "x", iteration: 2, maxIterations: 3 } }), undefined)]);
    expect(loop).toContain("!continue REF#gate1\n");
    expect(loop).toContain("!answer REF#gate1 <text>");
    expect(loop).toEndWith("Repeat (pass 2 of 3): !repeat REF#gate1");
  });
});

describe("requests without a message", () => {
  const request = (type: string, payload: object) =>
    ({ runId: "r", seq: 1, ts: NOW, stepId: "gate", type, payload: { requestId: "g1", ...payload } }) as UnansweredRequest;

  test.each(["", " \n "])("a pause with the message %j is no question, a form shows no empty line", (message) => {
    const choices = [{ id: "yes", label: "Yes" }];
    expect(body([requestBlock("REF", request("intervention.request", { message, sessions: [], choices }), undefined)])).toBe(
      "Run REF\n✋ is paused and waits for an answer\nStep: gate\n1. Yes\nContinue: !continue REF#g1 <n>",
    );
    expect(body([requestBlock("REF", request("acp.elicitation_request", { message, requestedSchema: {} }), undefined)])).toBe(
      "Run REF\n✋ asks you to fill in a form\nStep: gate\nNext: answer it in the web UI",
    );
  });
});

describe("permission options", () => {
  test("a tool call cut inside an emoji shows no half of it", () => {
    // One of the two inputs has an emoji across the cut, whatever its exact position.
    for (const pad of [200, 201]) {
      const toolCall = { title: "Edit", rawInput: { a: " ".repeat(pad) + "😀".repeat(100) } };
      const ev = { runId: "r", seq: 1, ts: NOW, type: "acp.permission_request", payload: { requestId: "p1", toolCall, options: [] } } as OpenRequest;
      const text = body([requestBlock("REF", ev, undefined)]);
      expect(text).toContain("😀…");
      expect(text.isWellFormed()).toBe(true);
    }
  });

  test("only an id that is short and plain gets a command, always complete", () => {
    const ids = ["allow_once", "https://evil.test/a @bob:ex.org", "x".repeat(200)];
    const options = ids.map((optionId, i) => ({ optionId, name: `Option ${i}`, kind: "allow_always" }));
    const ev = { runId: "r", seq: 1, ts: NOW, type: "acp.permission_request", payload: { requestId: "p1", toolCall: { title: "Edit" }, options } } as OpenRequest;
    expect(body([requestBlock("REF", ev, undefined)])).toBe(
      "Run REF\n✋ asks for permission\nTool: Edit\nOption 0: !allow REF#p1 allow_once\n" +
        "Option 1: choose it in the web UI\nOption 2: choose it in the web UI\nDeny: !deny REF#p1",
    );
  });

  test("the option !allow picks by itself needs no id in its command", () => {
    const options = [
      { optionId: "allow:once", name: "Once", kind: "allow_once" },
      { optionId: "allow:always", name: "Always", kind: "allow_always" },
    ];
    const ev = { runId: "r", seq: 1, ts: NOW, type: "acp.permission_request", payload: { requestId: "p1", toolCall: { title: "Edit" }, options } } as OpenRequest;
    expect(body([requestBlock("REF", ev, undefined)])).toContain("\nOnce: !allow REF#p1\nAlways: choose it in the web UI\n");
    expect(defaultAllow(options)?.optionId).toBe("allow:once");
  });
});

describe("arbitrary text", () => {
  test("cannot create formatting, links, mentions or lines anywhere", () => {
    const r = run("failed", { name: HOSTILE, error: HOSTILE, step: { id: "s", name: HOSTILE, position: 1, total: 1 } });
    const permission = {
      runId: "r",
      seq: 1,
      ts: NOW,
      type: "acp.permission_request",
      payload: { requestId: "p1", toolCall: { title: HOSTILE }, options: [{ optionId: "ok", name: HOSTILE, kind: "allow_once" }] },
    } as OpenRequest;
    const gate = {
      runId: "r",
      seq: 1,
      ts: NOW,
      type: "intervention.request",
      payload: { requestId: "g1", message: HOSTILE, sessions: [], choices: [{ id: "a", label: HOSTILE }] },
    } as OpenRequest;
    const t = task({ title: HOSTILE });
    const views: [RichText, number][] = [
      [tasksView([t], undefined, true), 3],
      [statusView(t, {}, ""), 7 - 1],
      [[runBlock(r, "REF")], 4],
      [[requestBlock("REF", permission, r)], 5],
      [[requestBlock("REF", gate, r)], 5],
      [statusNotice(HOSTILE, "done", false)!, 1],
    ];
    for (const [view, lines] of views) {
      expect(body(view).split("\n")).toHaveLength(lines);
      for (const text of [body(view), html(view)]) {
        expect(text).not.toMatch(/https:\/\/evil|evil\.test|@bob:|#room:|localhost|sms:\+|\u202e/);
      }
      expect(html(view)).not.toMatch(/<b>|<em>|<a |<li>|<ol/);
      expect(html(view)).toContain("*x* 2. &lt;b&gt;fake&lt;/b&gt;");
    }
  });

  test("safe bounds the text and keeps surrogate pairs whole", () => {
    expect(safe("a\u0085b\u2028c\td")).toBe("a b c d");
    expect(safe("😀😀😀", 4)).toBe("😀…");
  });

  test("the sign of action cards is quoted as it is, and a choice is found by its label with or without it", () => {
    expect(safe("✋ Go 🤚🖐️")).toBe("✋ Go 🤚🖐️");
    expect(isShownLabel("✋ Go", "✋ Go")).toBe(true);
    expect(isShownLabel("✋ Go", "□ Go")).toBe(false);
    expect(isShownLabel("✋ Go", "□ go", true)).toBe(true);
    expect(isShownLabel("✋ Go", "Go", true)).toBe(false);
  });

  test("safe breaks up host names, whatever they start with, but no plain sentences or numbers", () => {
    expect(safe("evil.test 💩.la")).toBe("evil.\u200btest 💩.\u200bla");
    expect(safe("http://localhost:3000/x LocalHost")).toBe("http:\u200b//local\u200bhost:\u200b3000/x Local\u200bHost");
    for (const uri of ["sms:+15551234", "bitcoin:1Boat", "URN:isbn", "im:a", "web+app:x"]) expect(safe(uri)).toBe(uri.replace(":", ":\u200b"));
    expect(safe("At 12:30, Error: text")).toBe("At 12:30, Error: text");
    expect(safe("Done. Took 1.5 s, see …")).toBe("Done. Took 1.5 s, see …");
  });

  test("help shows placeholders literally", () => {
    expect(body(HELP_VIEW)).toContain("!allow <run>[#request] [option] — allow a tool call");
    expect(html(HELP_VIEW)).toContain("<code>!allow &lt;run&gt;[#request] [option]</code>");
    expect(body(HELP_VIEW)).toContain("!newchat [now] — ");
    for (const name of "tasks dashboard managers use leave new skip back create discard status runs pick history done archive reopen stop requests allow deny answer continue repeat retry cancel approve assistant confirm reject stopreply newchat model help".split(" ")) {
      expect(body(HELP_VIEW)).toMatch(new RegExp(`!${name}\\b`));
    }
  });
});

test("richChunks splits long text between blocks, and a too large block between its lines, losing nothing", () => {
  const blocks: RichText = Array.from({ length: 30 }, (_, i) => Array.from({ length: i === 5 ? 400 : 3 }, (_, k) => [{ bold: `${i}.${k} '''''` }, " žžž ".repeat(20)]));
  const chunks = richChunks(blocks);
  expect(chunks.length).toBeGreaterThan(2);
  for (const c of chunks) {
    expect(c.body.length).toBeLessThanOrEqual(CHUNK_MAX);
    expect(Buffer.byteLength(JSON.stringify({ body: c.body, formatted_body: c.html }))).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
  }
  const lines = chunks.flatMap((c) => c.body.split("\n")).filter((l) => l !== "");
  expect(lines).toEqual(blocks.flat().map((l) => `${(l[0] as { bold: string }).bold}${l[1]}`));
});
