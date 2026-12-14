import { describe, expect, test } from "bun:test";
import { CreateTaskBody } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { MatrixError } from "../src/matrix-client";
import { CHUNK_MAX, CONTENT_MAX_BYTES, MatrixService, reconnectDelayMs, sleep } from "../src/matrix";
import { addRun, addTask, flowDef, testDeps } from "./helpers";

const ALICE = "@alice:ex.org";
const BOT = "@bot:ex.org";
const ROOM = "!room:ex.org";

const taskSettings = {
  repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
  managerModels: { model: "anthropic/claude-sonnet-4-5" },
};

const MATRIX = { homeserverUrl: "https://hs.test", accessToken: "syt_tok", userId: BOT, allowedUsers: [ALICE] };

/** The `body` field of a request our client sent (its own JSON). */
function sentBody(init: RequestInit): string {
  const parsed: unknown = JSON.parse(String(init.body));
  return typeof parsed === "object" && parsed !== null && "body" in parsed ? String(parsed.body) : "";
}

interface Sent {
  roomId: string;
  msgtype: string;
  body: string;
  formatted_body?: string;
  "m.mentions"?: unknown;
}

/** A homeserver that accepts every send and join; `sent` records the sends in order. */
function homeserver(): { fetch: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const path = new URL(String(input)).pathname;
    const send = /\/rooms\/([^/]+)\/send\//.exec(path);
    if (send) {
      sent.push({ roomId: decodeURIComponent(send[1]!), ...(JSON.parse(String(init.body)) as Omit<Sent, "roomId">) });
      return Response.json({ event_id: `$e${sent.length}` });
    }
    const join = /\/rooms\/([^/]+)\/join$/.exec(path);
    if (join) return Response.json({ room_id: decodeURIComponent(join[1]!) });
    return Response.json({ errcode: "M_UNRECOGNIZED" }, { status: 404 });
  };
  return { fetch: fn as typeof fetch, sent };
}

function setup(matrix: Record<string, unknown> = {}): { deps: AppDeps; svc: MatrixService; sent: Sent[]; say: (text: string, sender?: string) => Promise<string[]> } {
  const hs = homeserver();
  const deps = testDeps({
    config: { matrix: { homeserverUrl: "https://hs.test", accessToken: "syt_tok", userId: BOT, allowedUsers: [ALICE], ...matrix } },
    matrixFetch: hs.fetch,
  });
  const svc = deps.matrix!;
  let eventNo = 0;
  /** Sends `text` into ROOM and returns the bodies the bot sent in reaction (earlier queued sends excluded). */
  const say = async (text: string, sender = ALICE): Promise<string[]> => {
    await svc.flush();
    const before = hs.sent.length;
    await svc.handleMessage({ roomId: ROOM, eventId: `$in${++eventNo}`, sender, body: text, msgtype: "m.text" });
    await svc.flush();
    return hs.sent.slice(before).map((s) => s.body);
  };
  return { deps, svc, sent: hs.sent, say };
}

function binding(deps: AppDeps, roomId = ROOM): string | undefined {
  return deps.db.select().from(schema.matrixRooms).where(eq(schema.matrixRooms.roomId, roomId)).get()?.taskId;
}

describe("reconnectDelayMs", () => {
  test("a 429 waits at least its retry_after", () => {
    expect(reconnectDelayMs(new MatrixError("limited", 429, 5000), 1000)).toBe(5000);
    expect(reconnectDelayMs(new MatrixError("limited", 429, 100), 4000)).toBe(4000);
  });

  test("other errors wait the backoff", () => {
    expect(reconnectDelayMs(new MatrixError("down", 502, 5000), 1000)).toBe(1000);
    expect(reconnectDelayMs(new Error("boom"), 2000)).toBe(2000);
  });
});

describe("sleep", () => {
  test("an abort ends a long sleep at once", async () => {
    const ac = new AbortController();
    const started = Date.now();
    const pending = sleep(60_000, ac.signal);
    ac.abort();
    await pending;
    expect(Date.now() - started).toBeLessThan(1000);
  });
});

describe("MatrixService", () => {
  test("is null without a matrix config", () => {
    expect(testDeps().matrix).toBeNull();
  });

  test("ignores unauthorized senders and itself", async () => {
    const { deps, say } = setup({ taskSettings });
    expect(await say("!help", "@mallory:ex.org")).toEqual([]);
    expect(await say("make a task", BOT)).toEqual([]);
    expect(deps.tasks.list(true)).toHaveLength(0);
  });

  test("joins only invites from allowed users", async () => {
    const { svc, sent } = setup();
    await svc.handleInvite({ roomId: "!evil:ex.org", inviter: "@mallory:ex.org" });
    await svc.handleInvite({ roomId: "!ok:ex.org", inviter: ALICE });
    await svc.flush();
    expect(sent.map((s) => s.roomId)).toEqual(["!ok:ex.org"]);
    expect(sent[0]!.body).toContain("!help");
  });

  test("!new creates a task and binds the room; plain text then goes to it", async () => {
    const { deps, say } = setup({ taskSettings });
    const replies = await say("!new Fix the login");
    const [task] = deps.tasks.list(false);
    expect(task!.title).toBe("Fix the login");
    expect(task!.createdBy).toBeNull();
    expect(binding(deps)).toBe(task!.id);
    expect(replies.join("\n")).toContain("Fix the login");

    expect(await say("also check the logout")).toEqual([]);
    const messages = deps.tasks.messages(task!.id);
    expect(messages[1]).toMatchObject({ seq: 2, role: "user", text: "also check the logout" });
  });

  test("!new without taskSettings explains why", async () => {
    const { deps, say } = setup();
    expect((await say("!new X"))[0]).toContain("taskSettings");
    expect(deps.tasks.list(true)).toHaveLength(0);
  });

  test("!tasks numbers work for !use; !leave unbinds", async () => {
    const { deps, say } = setup();
    addTask(deps, { title: "First" });
    const second = addTask(deps, { title: "Second" });
    const listing = (await say("!tasks"))[0]!;
    const lines = listing.split("\n");
    expect(lines).toHaveLength(2);
    // The listing's order decides the numbers; find which line is "Second".
    const n = lines.findIndex((l) => l.includes("Second")) + 1;
    await say(`!use ${n}`);
    expect(binding(deps)).toBe(second);
    expect((await say("!tasks")).join("\n")).toMatch(/Second.* \*$/m);
    await say("!leave");
    expect(binding(deps)).toBeUndefined();
  });

  test("an id prefix reaches archived tasks; an unknown one says so", async () => {
    const { deps, say } = setup();
    const id = addTask(deps, { title: "Old", status: "archived" });
    // Lowercased: ids match case-insensitively. The whole id, so it never looks like a listing number.
    expect((await say(`!reopen ${id.toLowerCase()}`))[0]).toContain("reopened");
    expect(deps.tasks.get(id)!.status).toBe("active");
    expect((await say("!status zzzz"))[0]).toContain("No task id");
  });

  test("plain text in an unbound room creates a task with taskSettings", async () => {
    const { deps, say } = setup({ taskSettings });
    await say("Add dark mode\nwith a toggle in settings");
    const [task] = deps.tasks.list(false);
    expect(task!.title).toBe("Add dark mode");
    expect(deps.tasks.messages(task!.id)[0]!.text).toBe("Add dark mode\nwith a toggle in settings");
    expect(binding(deps)).toBe(task!.id);
  });

  test("plain text in an unbound room without taskSettings gets a hint", async () => {
    const { deps, say } = setup();
    expect((await say("hello"))[0]).toContain("!use");
    expect(deps.tasks.list(true)).toHaveLength(0);
  });

  test("an archived bound task gets a !reopen hint", async () => {
    const { deps, svc, say } = setup();
    const id = addTask(deps, { status: "archived" });
    svc.bind(ROOM, id);
    expect((await say("hi"))[0]).toContain("!reopen");
  });

  test("relays manager rows with numbered choices, not user rows or events (notifyRuns off)", async () => {
    const { deps, svc, sent } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await svc.flush();
    const before = sent.length;
    deps.tasks.append({ taskId: id, role: "user", text: "from the web" });
    deps.tasks.append({ taskId: id, role: "event", text: "run finished", runId: "r1", event: "run_finished" });
    deps.tasks.append({
      taskId: id,
      role: "manager",
      text: "Which way?",
      choices: [
        { id: "a", label: "Option A" },
        { id: "b", label: "Option B" },
      ],
    });
    await svc.flush();
    const out = sent.slice(before);
    expect(out).toHaveLength(1);
    expect(out[0]!.msgtype).toBe("m.text");
    expect(out[0]!.body).toContain("Which way?");
    expect(out[0]!.body).toContain("1. Option A (a)");
    expect(out[0]!.body).toContain("2. Option B (b)");
    expect(out[0]!.body).toContain("!pick");
  });

  test("relays run events as notices with notifyRuns", async () => {
    const { deps, svc, sent } = setup({ notifyRuns: true });
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await svc.flush();
    const before = sent.length;
    deps.tasks.append({ taskId: id, role: "event", text: "run finished\ndetails", runId: "01ABCDEFGHJKMNPQ", event: "run_finished" });
    await svc.flush();
    expect(sent.slice(before)).toEqual([expect.objectContaining({ msgtype: "m.notice", body: "[run_finished] GHJKMNPQ: run finished" })]);
  });

  test("!pick answers the open question without a status notice; web-side changes notify", async () => {
    const { deps, svc, sent, say } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    const q = deps.tasks.append({ taskId: id, role: "manager", text: "Ship it?", choices: [{ id: "yes", label: "Yes" }, { id: "no", label: "No" }] });
    deps.tasks.setNeedsInput(id);
    await svc.flush();
    expect(sent.at(-1)!.body).toContain("needs input");

    expect((await say("!pick")).join("\n")).toContain("1. Yes (yes)");
    const replies = await say("!pick 1");
    expect(replies).toEqual(['Picked "Yes".']);
    expect(deps.tasks.messages(id).at(-1)).toMatchObject({ role: "user", choice: "yes", answerTo: q.seq });
    expect(deps.tasks.get(id)!.status).toBe("active");
    expect((await say("!pick 1"))[0]).toContain("no open question");

    // A status change from the web UI still reaches the room.
    deps.tasks.update(id, { status: "done" });
    await svc.flush();
    expect(sent.at(-1)!.body).toContain("is done");
  });

  test("!status and !runs show child runs and their PRs", async () => {
    const { deps, svc, say } = setup();
    const id = addTask(deps, { title: "Login", integration: { "acme/app": { branch: "orch/task-x" } } });
    svc.bind(ROOM, id);
    const def = flowDef({
      steps: [
        { id: "impl", name: "Implement", kind: "prompt", prompt: "do it" },
        { id: "push", name: "Push", kind: "git_push" },
        { id: "pr", name: "PR", kind: "github_pr", titleFrom: "impl", bodyFrom: "impl" },
      ],
    });
    const worker = addRun(deps, { taskId: id, role: "worker", status: "succeeded", definition: def, name: "Fix form" });
    addRun(deps, { taskId: id, role: "worker", status: "running" });
    deps.db
      .update(schema.runSteps)
      .set({ status: "succeeded", output: "https://github.com/acme/app/pull/9" })
      .where(eq(schema.runSteps.runId, worker))
      .run();

    const status = (await say("!status"))[0]!;
    expect(status).toContain("Login");
    expect(status).toContain("acme/app: branch orch/task-x");
    expect(status).toContain("1 running");
    expect(status).toContain("1 succeeded");

    const runs = (await say("!runs"))[0]!;
    expect(runs).toContain(`${worker.slice(-8)} Fix form: succeeded https://github.com/acme/app/pull/9`);
  });

  test("!stop without a live manager says so; unknown commands get a hint", async () => {
    const { deps, svc, say } = setup();
    svc.bind(ROOM, addTask(deps));
    expect((await say("!stop"))[0]).toContain("no live manager run");
    expect((await say("!frobnicate"))[0]).toContain("!help");
  });

  test("long text is split into several sends with escaped HTML", async () => {
    const { deps, svc, sent } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await svc.flush();
    const before = sent.length;
    const line = "<b>not bold</b> ".repeat(20);
    const text = Array.from({ length: Math.ceil((CHUNK_MAX * 2) / line.length) }, () => line).join("\n");
    deps.tasks.append({ taskId: id, role: "manager", text });
    await svc.flush();
    const out = sent.slice(before);
    expect(out.length).toBeGreaterThan(1);
    for (const s of out) {
      expect(s.body.length).toBeLessThanOrEqual(CHUNK_MAX);
      expect(s.formatted_body).toContain("&lt;b&gt;");
      expect(s.formatted_body).not.toContain("<b>");
    }
    expect(out.map((s) => s.body).join("\n")).toBe(text);
  });

  test("a code fence cut by a split is closed and reopened", async () => {
    const { deps, svc, sent } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await svc.flush();
    const before = sent.length;
    const code = Array.from({ length: 2000 }, (_, i) => `const x${i} = ${i};`).join("\n");
    deps.tasks.append({ taskId: id, role: "manager", text: `Here:\n\`\`\`ts\n${code}\n\`\`\`` });
    await svc.flush();
    const out = sent.slice(before);
    expect(out.length).toBeGreaterThan(1);
    for (const s of out) {
      expect(s.formatted_body!.match(/<pre><code>/g)).toHaveLength(1);
      expect(s.body.trimEnd().endsWith("```")).toBe(true);
    }
    expect(out[1]!.body.startsWith("```ts\n")).toBe(true);
  });

  test("every chunk stays within the byte limit, even for multi-byte or escape-heavy text", async () => {
    for (const text of ["漢".repeat(30_000), "'".repeat(30_000), '"<>&'.repeat(8_000)]) {
      const { deps, svc, sent } = setup();
      const id = addTask(deps);
      svc.bind(ROOM, id);
      await svc.flush();
      const before = sent.length;
      deps.tasks.append({ taskId: id, role: "manager", text });
      await svc.flush();
      const out = sent.slice(before);
      for (const s of out) expect(Buffer.byteLength(JSON.stringify({ body: s.body, formatted_body: s.formatted_body }))).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
      // One long line: the chunks are its pieces, with nothing added in between.
      expect(out.map((s) => s.body).join("")).toBe(text);
    }
  });
});

describe("MatrixService duplicate delivery", () => {
  /** Delivers the same event (same id) `times` times, as a redelivered sync batch would. */
  async function deliver(svc: MatrixService, body: string, times = 2): Promise<void> {
    for (let i = 0; i < times; i++) {
      await svc.handleMessage({ roomId: ROOM, eventId: "$same", sender: ALICE, body, msgtype: "m.text" });
    }
    await svc.flush();
  }

  test("a redelivered !new creates one task and answers once", async () => {
    const { deps, svc, sent } = setup({ taskSettings });
    await deliver(svc, "!new Fix the login");
    expect(deps.tasks.list(true)).toHaveLength(1);
    expect(sent.filter((s) => s.body.includes("Created task"))).toHaveLength(1);
  });

  test("a redelivered plain message in an unbound room creates one task", async () => {
    const { deps, svc } = setup({ taskSettings });
    await deliver(svc, "Add dark mode");
    const tasks = deps.tasks.list(true);
    expect(tasks).toHaveLength(1);
    expect(deps.tasks.messages(tasks[0]!.id).map((m) => m.text)).toEqual(["Add dark mode"]);
  });

  test("a redelivered message in a bound room reaches the manager once", async () => {
    const { deps, svc } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await deliver(svc, "please also fix the logout", 3);
    expect(deps.tasks.messages(id).filter((m) => m.role === "user")).toHaveLength(1);
  });

  test("a message whose handling fails is not recorded, so its redelivery posts it", async () => {
    const { deps, svc } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    const real = deps.tasks.postMessage.bind(deps.tasks);
    let calls = 0;
    deps.tasks.postMessage = (...args) => {
      if (++calls === 1) throw new Error("database is locked");
      return real(...args);
    };
    const m = { roomId: ROOM, eventId: "$flaky", sender: ALICE, body: "hello", msgtype: "m.text" as const };
    // The failure propagates: the sync loop retries the batch instead of advancing past it.
    await expect(svc.handleMessage(m)).rejects.toThrow("database is locked");
    await svc.handleMessage(m);
    expect(deps.tasks.messages(id).filter((x) => x.role === "user").map((x) => x.text)).toEqual(["hello"]);
  });

  test("a message that keeps failing is given up on after three tries", async () => {
    const { deps, svc, sent } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    let calls = 0;
    deps.tasks.postMessage = () => {
      calls++;
      throw new Error("broken");
    };
    const m = { roomId: ROOM, eventId: "$poison", sender: ALICE, body: "hello", msgtype: "m.text" as const };
    await expect(svc.handleMessage(m)).rejects.toThrow("broken");
    await expect(svc.handleMessage(m)).rejects.toThrow("broken");
    await svc.handleMessage(m);
    await svc.handleMessage(m);
    await svc.flush();
    expect(calls).toBe(3);
    expect(sent.at(-1)!.body).toBe("That failed: broken");
  });

  test("the event record commits or rolls back with the task write", () => {
    const deps = testDeps();
    const boom = (): void => {
      throw new Error("boom");
    };
    const body = CreateTaskBody.parse({ title: "T", message: "go", settings: taskSettings });
    expect(() => deps.tasks.create(body, null, { inTx: boom })).toThrow("boom");
    expect(deps.tasks.list(true)).toHaveLength(0);
    const id = addTask(deps);
    expect(() => deps.tasks.postMessage(id, { text: "hi" }, { inTx: boom })).toThrow("boom");
    expect(deps.tasks.messages(id)).toHaveLength(0);
  });
});

describe("MatrixService mentions", () => {
  test("relayed text naming @room or a user id goes out with mentions disabled", async () => {
    const { deps, svc, sent } = setup();
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await svc.flush();
    const before = sent.length;
    deps.tasks.append({ taskId: id, role: "manager", text: "@room heads up, @bob:ex.org" });
    await svc.flush();
    expect(sent.slice(before)).toEqual([
      expect.objectContaining({ body: "@room heads up, @bob:ex.org", "m.mentions": { user_ids: [], room: false } }),
    ]);
  });
});

describe("MatrixService sends", () => {
  /** A homeserver whose send answer is chosen per message body; records every try (txn id + body). */
  function flakyHs(answer: (body: string, tryNo: number) => Response) {
    const tries: { txn: string; body: string }[] = [];
    const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const body = sentBody(init);
      tries.push({ txn: new URL(String(input)).pathname.split("/").pop()!, body });
      return answer(body, tries.filter((t) => t.body === body).length);
    };
    return { fetch: fn as typeof fetch, tries };
  }
  const ok = () => Response.json({ event_id: "$x" });

  test("a rate-limited send is retried under the same transaction id; later sends wait for it", async () => {
    const hs = flakyHs((body, tryNo) =>
      body === "first" && tryNo === 1 ? Response.json({ errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 30 }, { status: 429 }) : ok(),
    );
    const deps = testDeps({ config: { matrix: MATRIX } });
    const svc = new MatrixService(deps, { fetch: hs.fetch, retryMs: 1 });
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await svc.flush();
    hs.tries.length = 0;
    const started = Date.now();
    deps.tasks.append({ taskId: id, role: "manager", text: "first" });
    deps.tasks.append({ taskId: id, role: "manager", text: "second" });
    await svc.flush();
    expect(hs.tries.map((t) => t.body)).toEqual(["first", "first", "second"]);
    expect(hs.tries[0]!.txn).toBe(hs.tries[1]!.txn);
    expect(hs.tries[2]!.txn).not.toBe(hs.tries[0]!.txn);
    // The 429's retry_after (30 ms) beats the 1 ms backoff.
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  test("a send failing with 5xx gives up after 5 tries, a 403 at once; the room's next sends go on", async () => {
    const hs = flakyHs((body) =>
      body === "doomed"
        ? Response.json({ errcode: "M_UNKNOWN" }, { status: 502 })
        : body === "forbidden"
          ? Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 })
          : ok(),
    );
    const deps = testDeps({ config: { matrix: MATRIX } });
    const svc = new MatrixService(deps, { fetch: hs.fetch, retryMs: 1 });
    const id = addTask(deps);
    svc.bind(ROOM, id);
    await svc.flush();
    hs.tries.length = 0;
    for (const text of ["doomed", "forbidden", "after"]) deps.tasks.append({ taskId: id, role: "manager", text });
    await svc.flush();
    expect(hs.tries.map((t) => t.body)).toEqual(["doomed", "doomed", "doomed", "doomed", "doomed", "forbidden", "after"]);
  });
});

describe("MatrixService sync loop", () => {
  const msg = (id: string, sender: string, body: string) => ({ type: "m.room.message", event_id: id, sender, content: { msgtype: "m.text", body } });

  /**
   * Answers `/sync` from `syncs` in order. Once they run out, a short poll (the service has a join retry due soon) gets
   * an empty answer at once, and a full long poll hangs until aborted and resolves `idle`. `/messages` answers from
   * `pages`, joins from `join` (by try number). Records each sync's `since`, each join's room and each sent body.
   */
  function scriptedHs(syncs: unknown[], pages: unknown[], join: (tryNo: number) => Response = () => Response.json({ room_id: "!x" })) {
    const sent: string[] = [];
    const sinces: (string | null)[] = [];
    const joins: string[] = [];
    const idle = Promise.withResolvers<void>();
    const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/sync")) {
        sinces.push(url.searchParams.get("since"));
        const next = syncs.shift();
        if (next !== undefined) return Response.json(next);
        if (Number(url.searchParams.get("timeout")) < 30_000) return Response.json({ next_batch: "idle" });
        idle.resolve();
        const signal = init.signal!;
        const hang = Promise.withResolvers<Response>();
        signal.addEventListener("abort", () => hang.reject(signal.reason), { once: true });
        return hang.promise;
      }
      if (url.pathname.endsWith("/messages")) return Response.json(pages.shift() ?? { chunk: [] });
      const joined = /\/rooms\/([^/]+)\/join$/.exec(url.pathname);
      if (joined) {
        joins.push(decodeURIComponent(joined[1]!));
        return join(joins.length);
      }
      sent.push(sentBody(init));
      return Response.json({ event_id: "$x" });
    };
    return { fetch: fn as typeof fetch, sent, sinces, joins, idle: idle.promise };
  }

  const pendingJoinsState = (deps: AppDeps) =>
    deps.db.select().from(schema.matrixState).where(eq(schema.matrixState.key, "pending_joins")).get()?.value;

  const invite = (roomId: string) => ({
    next_batch: "s1",
    rooms: {
      invite: {
        [roomId]: { invite_state: { events: [{ type: "m.room.member", state_key: BOT, sender: ALICE, content: { membership: "invite" } }] } },
      },
    },
  });

  /** Runs the loop until it idles on a full long poll with nothing pending, then stops it. */
  async function runUntilIdle(svc: MatrixService, hs: { idle: Promise<void> }): Promise<void> {
    const loop = svc.start();
    await hs.idle;
    await svc.flush();
    svc.stop();
    await loop;
  }

  test("a join failing with a 5xx is retried after since moved on, then greets", async () => {
    const hs = scriptedHs([invite("!new:ex.org")], [], (tryNo) =>
      tryNo === 1 ? Response.json({ errcode: "M_UNKNOWN" }, { status: 502 }) : Response.json({ room_id: "!new:ex.org" }),
    );
    const deps = testDeps({ config: { matrix: MATRIX } });
    const svc = new MatrixService(deps, { fetch: hs.fetch, retryMs: 1 });
    await runUntilIdle(svc, hs);
    expect(hs.joins).toEqual(["!new:ex.org", "!new:ex.org"]);
    expect(hs.sent).toEqual(["Hi! Send !help for the commands."]);
    // The invite's batch was stored before the retry: the retry came from the pending list, not a redelivery.
    expect(hs.sinces.slice(0, 2)).toEqual([null, "s1"]);
    expect(pendingJoinsState(deps)).toBe("[]");
  });

  test("a join refused with a 403 is not retried", async () => {
    const hs = scriptedHs([invite("!no:ex.org")], [], () => Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 }));
    const deps = testDeps({ config: { matrix: MATRIX } });
    const svc = new MatrixService(deps, { fetch: hs.fetch, retryMs: 1 });
    await runUntilIdle(svc, hs);
    expect(hs.joins).toEqual(["!no:ex.org"]);
    expect(hs.sent).toEqual([]);
    expect(pendingJoinsState(deps)).toBeUndefined();
  });

  test("a pending join saved by an earlier process is retried on start", async () => {
    const hs = scriptedHs([], []);
    const deps = testDeps({ config: { matrix: MATRIX } });
    deps.db
      .insert(schema.matrixState)
      .values([
        { key: "sync_since", value: "s1" },
        { key: "pending_joins", value: JSON.stringify([{ roomId: "!p:ex.org", inviter: ALICE }]) },
      ])
      .run();
    const svc = new MatrixService(deps, { fetch: hs.fetch, retryMs: 1 });
    await runUntilIdle(svc, hs);
    expect(hs.joins).toEqual(["!p:ex.org"]);
    expect(hs.sent).toEqual(["Hi! Send !help for the commands."]);
    expect(pendingJoinsState(deps)).toBe("[]");
  });

  const limited = (events: unknown[]) => ({
    next_batch: "s2",
    rooms: { join: { [ROOM]: { timeline: { limited: true, prev_batch: "p1", events } } } },
  });

  test("messages a limited timeline left out are handled in order before since advances", async () => {
    const hs = scriptedHs(
      [{ next_batch: "s1" }, limited([msg("$3", ALICE, "third")])],
      [{ chunk: [msg("$2", ALICE, "second"), msg("$1", ALICE, "first")], end: "p2" }, { chunk: [] }],
    );
    const deps = testDeps({ config: { matrix: MATRIX }, matrixFetch: hs.fetch });
    const svc = deps.matrix!;
    const id = addTask(deps);
    svc.bind(ROOM, id);
    const loop = svc.start();
    await hs.idle;
    svc.stop();
    await loop;
    expect(deps.tasks.messages(id).map((m) => m.text)).toEqual(["first", "second", "third"]);
    // The first sync only set the starting point; the next ones continued from it.
    expect(hs.sinces).toEqual([null, "s1", "s2"]);
    expect(deps.db.select().from(schema.matrixState).where(eq(schema.matrixState.key, "sync_since")).get()?.value).toBe("s2");
  });

  test("a gap beyond the backfill cap is announced in the room", async () => {
    const pages = Array.from({ length: 10 }, (_, i) => ({ chunk: [msg(`$p${i}`, "@stranger:ex.org", "x")], end: `p${i + 2}` }));
    const hs = scriptedHs([{ next_batch: "s1" }, limited([])], pages);
    const deps = testDeps({ config: { matrix: MATRIX }, matrixFetch: hs.fetch });
    const svc = deps.matrix!;
    const loop = svc.start();
    await hs.idle;
    await svc.flush();
    svc.stop();
    await loop;
    expect(hs.sent).toHaveLength(1);
    expect(hs.sent[0]).toContain("missed the oldest messages");
  });
});
