import { describe, expect, test } from "bun:test";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { HISTORY_PAGE_CHARS, HISTORY_PAGE_MAX } from "../src/matrix";
import { CHUNK_MAX } from "../src/matrix-format";
import { addTask, caps, connectRunner } from "./helpers";
import { ROOM, setup } from "./matrix-helpers";

const TASK = "01JTASKAAAAAAAAAAAAAAAAAAA";
const taskSettings = {
  repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
  managerModels: { model: "anthropic/claude-sonnet-4-5" },
};
const TIME = "\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}Z";

/** Task "Login" bound to ROOM, with `n` manager messages "m1"…"mn" (manager rows start no manager run). */
function world(n = 0) {
  const s = setup();
  addTask(s.deps, { id: TASK, title: "Login" });
  s.svc.bind(ROOM, TASK);
  for (let i = 1; i <= n; i++) s.deps.tasks.append({ taskId: TASK, role: "manager", text: `m${i}` });
  return s;
}

describe("Matrix !history", () => {
  test("unbound room, empty task, bad arguments", async () => {
    const { deps, say } = setup();
    expect((await say("!history"))[0]).toContain("!use");
    addTask(deps, { id: TASK, title: "Login" });
    deps.matrix!.bind(ROOM, TASK);
    expect(await say("!history")).toEqual(['Login has no messages yet.']);
    expect(await say("!history abc")).toEqual(["Usage: !history [seq]"]);
    expect(await say("!history 0")).toEqual(["Usage: !history [seq]"]);
  });

  test("a short history: one page in seq order, events without their detail, escaped", async () => {
    const { deps, say, sent } = world();
    deps.tasks.append({ taskId: TASK, role: "user", text: "fix the login" });
    deps.tasks.append({ taskId: TASK, role: "manager", text: "Ship it?", choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
    await say("!pick 1");
    // Texts as `ManagerService.event` builds them: the detail starts on the first line.
    deps.tasks.append({
      taskId: TASK,
      role: "event",
      text: 'run_finished for run 01ABCDEFGHJKMNPQ "build" (flow f1): status succeeded; PR: https://gh.test/pr/1\n<untrusted_pr_text>secret output</untrusted_pr_text>',
      runId: "01ABCDEFGHJKMNPQ",
      event: "run_finished",
    });
    deps.tasks.append({
      taskId: TASK,
      role: "event",
      text: 'permission for run 01ABCDEFGHJKMNPQ "build" (flow f1): requestId p1; tool: Edit file {"path":"secret.ts"}; options: allow_once (Allow)',
      runId: "01ABCDEFGHJKMNPQ",
      event: "permission",
    });
    deps.tasks.append({ taskId: TASK, role: "manager", text: "<b>@room</b>" });

    // The manager rows' live relays are queued; flushed first so `before` points at the history notice.
    await deps.matrix!.flush();
    const before = sent.length;
    const replies = await say("!history");
    expect(replies).toHaveLength(1);
    const lines = replies[0]!.split("\n");
    expect(lines[0]).toBe(`History of "Login" (${TASK.slice(0, 8)}): #1–#6`);
    expect(lines[1]).toMatch(new RegExp(`^\\[#1 user ${TIME}\\] fix the login$`));
    expect(lines[2]).toMatch(new RegExp(`^\\[#2 manager ${TIME}\\] Ship it\\?$`));
    expect(lines[3]).toBe("choices: 1. Yes (yes) · 2. No (no)");
    expect(lines[4]).toMatch(new RegExp(`^\\[#3 user ${TIME}\\] User picked "yes" for question #2$`));
    expect(lines[5]).toBe('[#4 run GHJKMNPQ] "build" ✅ finished');
    expect(lines[6]).toBe('[#5 run GHJKMNPQ] "build" asked for permission');
    expect(lines[7]).toMatch(new RegExp(`^\\[#6 manager ${TIME}\\] <b>@room</b>$`));
    expect(lines.slice(8)).toEqual(["Start of history."]);
    for (const secret of ["secret output", "secret.ts", "requestId", "allow_once"]) expect(replies[0]).not.toContain(secret);

    const notice = sent[before]!;
    expect(notice.msgtype).toBe("m.notice");
    expect(notice["m.mentions"]).toEqual({ user_ids: [], room: false });
    expect(notice.formatted_body).toContain("&lt;b&gt;@room&lt;/b&gt;");
    expect(notice.formatted_body).not.toContain("<b>");
  });

  test("fence lines in a title or choice label cannot turn later lines into code", async () => {
    const { deps, say, sent } = setup();
    addTask(deps, { id: TASK, title: "Login\n```" });
    deps.matrix!.bind(ROOM, TASK);
    deps.tasks.append({ taskId: TASK, role: "manager", text: "Which?", choices: [{ id: "a", label: "A\n```" }] });
    deps.tasks.append({ taskId: TASK, role: "manager", text: "after" });
    await deps.matrix!.flush();
    const before = sent.length;
    await say("!history");
    const html = sent[before]!.formatted_body!;
    expect(html).not.toContain("<pre>");
    expect(html).toContain("] after<br>Start of history.");
  });

  test("titles, run names and choice labels cannot become links or mentions; chat messages stay as written", async () => {
    const hostile = "https://evil.test/a @bob:ex.org";
    const { deps, say } = setup();
    addTask(deps, { id: TASK, title: hostile });
    deps.matrix!.bind(ROOM, TASK);
    deps.tasks.append({ taskId: TASK, role: "manager", text: "See https://docs.test", choices: [{ id: "a", label: hostile }] });
    deps.tasks.append({
      taskId: TASK,
      role: "event",
      text: `run_finished for run 01ABCDEFGHJKMNPQ "${hostile}" (flow f1): status failed`,
      runId: "01ABCDEFGHJKMNPQ",
      event: "run_finished",
    });
    const page = (await say("!history"))[0]!;
    expect(page).not.toMatch(/https:\/\/evil|evil\.test|@bob:/);
    expect(page.replaceAll("\u200b", "").split(hostile)).toHaveLength(4);
    expect(page).toContain("See https://docs.test");
    expect(page).toContain("❌ failed");
  });

  test("the newest page names the open question", async () => {
    const { deps, say } = world();
    deps.tasks.append({ taskId: TASK, role: "manager", text: "Ship it?", choices: [{ id: "yes", label: "Yes" }] });
    expect((await say("!history"))[0]).toEndWith("Start of history.\nOpen question #1 — !pick <n|choice>");
  });

  test("a long history pages by seq", async () => {
    const { say } = world(50);
    const page = async (cmd: string) => (await say(cmd))[0]!.split("\n");
    const newest = await page("!history");
    expect(newest[0]).toEndWith("#31–#50");
    expect(newest).toHaveLength(HISTORY_PAGE_MAX + 2);
    expect(newest[1]).toContain("] m31");
    expect(newest.at(-1)).toBe("Older: !history 31");
    const middle = await page("!history 31");
    expect(middle[0]).toEndWith("#11–#30");
    expect(middle.at(-1)).toBe("Older: !history 11");
    const oldest = await page("!history 11");
    expect(oldest[0]).toEndWith("#1–#10");
    expect(oldest.at(-1)).toBe("Start of history.");
    expect(await say("!history 1")).toEqual(["No messages before #1."]);
  });

  test("long messages are cut, the page stays within its character cap, fences stay balanced", async () => {
    const { deps, say, sent } = world();
    for (let i = 1; i <= 10; i++) {
      const body = i === 10 ? `Here:\n\`\`\`ts\n${`${"x".repeat(80)}\n`.repeat(60)}` : `${"word ".repeat(15)}\n`.repeat(70);
      deps.tasks.append({ taskId: TASK, role: "manager", text: body });
    }
    await deps.matrix!.flush();
    const before = sent.length;
    const [reply] = await say("!history");
    const lines = reply!.split("\n");
    const entries = lines.filter((l) => /^\[#\d+ manager /.test(l));
    expect(entries.length).toBeGreaterThan(1);
    expect(entries.length).toBeLessThan(10);
    expect(lines.filter((l) => l === "… (cut; full text in the web UI)")).toHaveLength(entries.length);
    const header = lines[0]!.length + 1;
    const footer = lines.at(-1)!.length + 1;
    expect(reply!.length - header - footer).toBeLessThanOrEqual(HISTORY_PAGE_CHARS);
    expect(lines.at(-1)).toMatch(/^Older: !history \d+$/);
    for (const s of sent.slice(before)) expect(s.body.length).toBeLessThanOrEqual(CHUNK_MAX);
    expect(reply!.split("\n").filter((l) => /^ {0,3}```[^`]{0,40}$/.test(l)).length % 2).toBe(0);
    // The newest entry's open fence is closed before its cut marker, so the footer renders as text, not code.
    expect(sent[before]!.formatted_body).toEndWith(`<br>${lines.at(-1)}`);
  });

  test("history and replay change no state and wake no manager", async () => {
    const { deps, say } = world();
    const link = connectRunner(deps, "r1", caps());
    deps.tasks.append({ taskId: TASK, role: "user", text: "hello" });
    deps.tasks.append({ taskId: TASK, role: "manager", text: "hi" });
    deps.tasks.append({ taskId: TASK, role: "event", text: "note", event: "note" });
    const snapshot = (d: AppDeps) => ({
      messages: d.tasks.messages(TASK),
      task: d.tasks.get(TASK),
      runs: d.db.select().from(schema.runs).all().length,
      rows: d.db.select().from(schema.taskMessages).all().length,
      sent: link.sent.length,
    });
    const before = snapshot(deps);
    await say("!history");
    await say("!history 2");
    await say(`!use ${TASK}`);
    await say(`!use ${TASK}`);
    expect(snapshot(deps)).toEqual(before);
    expect(link.sent.slice(before.sent).filter((m) => m.t === "manager.inbox" || m.t === "job.assign")).toEqual([]);
  });

  test("!use replays the latest page after its confirmation, the same each time, without gap or duplicate", async () => {
    const { deps, say } = setup();
    addTask(deps, { id: TASK, title: "Login" });
    deps.tasks.append({ taskId: TASK, role: "manager", text: "first" });
    const first = await say(`!use ${TASK}`);
    expect(first).toHaveLength(2);
    expect(first[0]).toContain('now follows Login');
    expect(first[1]).toStartWith('History of "Login"');
    expect(first[1]).toContain("] first");
    expect(await say(`!use ${TASK}`)).toEqual(first);

    deps.tasks.append({ taskId: TASK, role: "manager", text: "second" });
    await deps.matrix!.flush();
    const third = await say(`!use ${TASK}`);
    expect(third[1]).toContain("] second");
    expect(first[1]).not.toContain("second");
  });

  test("a manager message after !use is relayed once", async () => {
    const { deps, say, sent } = setup();
    addTask(deps, { id: TASK, title: "Login" });
    deps.tasks.append({ taskId: TASK, role: "manager", text: "old" });
    const replay = await say(`!use ${TASK}`);
    const before = sent.length;
    deps.tasks.append({ taskId: TASK, role: "manager", text: "new reply" });
    await deps.matrix!.flush();
    expect(sent.slice(before).map((s) => s.body)).toEqual(["new reply"]);
    expect(replay.join("\n")).not.toContain("new reply");
  });

  test("!use of an empty task only confirms; a long task's replay points to older pages", async () => {
    const { deps, say } = setup();
    addTask(deps, { id: TASK, title: "Login" });
    expect(await say(`!use ${TASK}`)).toHaveLength(1);
    for (let i = 1; i <= 25; i++) deps.tasks.append({ taskId: TASK, role: "manager", text: `m${i}` });
    await deps.matrix!.flush();
    const replies = await say(`!use ${TASK}`);
    expect(replies).toHaveLength(2);
    expect(replies[1]).toEndWith("Older: !history 6");
  });

  test("unauthorized senders get nothing; !new posts no history page", async () => {
    const { say } = world(3);
    expect(await say("!history", "@mallory:ex.org")).toEqual([]);
    const { say: sayNew } = setup({ taskSettings });
    const replies = [...(await sayNew("!new Fix the login")), ...(await sayNew("!create"))];
    expect(replies.join("\n")).not.toContain("History of");
  });
});
