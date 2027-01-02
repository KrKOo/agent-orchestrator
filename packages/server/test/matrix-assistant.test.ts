import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { DEFAULT_MODEL, type RunEvent } from "@orch/protocol";
import { eq, like } from "drizzle-orm";
import { upsertUser } from "../src/auth/session";
import { PASSWORD_USER_ID } from "../src/auth/users";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { MatrixService } from "../src/matrix";
import { handleRunnerRpc, RunnerSession } from "../src/ws/runner";
import { addRun, addTask, caps, connectRunner, flowDef, testDeps } from "./helpers";
import { CHUNK_MAX, CONTENT_MAX_BYTES } from "../src/matrix-format";
import { RECONNECT_GRACE_MS } from "../src/matrix-assistant";
import { BLOCKED_TTL_MS } from "../src/matrix-outbox";
import { ALICE, BOT, FakeClock, MATRIX, ROOM, settle } from "./matrix-helpers";

const OTHER = "!other:ex.org";
const SESSION_SECRET = "s".repeat(40);
const taskSettings = { repos: [{ github: "acme/app" }], managerModels: { model: "m" } };

interface Posted {
  roomId: string;
  msgtype: string;
  body: string;
  formatted_body: string;
}

/** A homeserver with a timeline: what the bot sends comes back through `/sync` like everybody's messages. */
class Homeserver {
  readonly timeline: { roomId: string; event: object }[] = [];
  readonly posted: Posted[] = [];
  readonly typing: { roomId: string; typing: boolean }[] = [];
  /** Event ids by transaction id: a send that is repeated posts nothing. */
  private readonly txns = new Map<string, string>();
  /** The next send arrives, but its answer never does. */
  loseAnswer = false;
  /** Lets the send reach the timeline, then delays its acknowledgment. */
  holdSend: Promise<void> | undefined;
  /** Drops this many earlier events from a limited timeline and its backfill. */
  truncateBefore: number | undefined;
  /** Answers the next typing notice. */
  refuseTyping: Response | undefined;
  /** Answers a send itself, which then does not reach the timeline. */
  refuse: ((roomId: string, body: string) => Response | undefined) | undefined;
  /** Answers `/account/whoami` instead. */
  refuseWhoami: (() => Response) | undefined;
  /** Keeps a sent message out of `/sync`. */
  swallow: ((body: string) => boolean) | undefined;
  /** Rooms the bot is invited to and has not joined. */
  readonly invites = new Set<string>();
  /** Joins get no answer. */
  holdJoins = false;
  /** Holds back what the next sync answers until it resolves. */
  hold: Promise<void> | undefined;
  private waiting: { since: number; answer: () => void } | undefined;

  add(roomId: string, sender: string, body: string, eventId: string, msgtype = "m.text"): void {
    this.timeline.push({ roomId, event: { type: "m.room.message", event_id: eventId, sender, content: { msgtype, body } } });
    this.waiting?.answer();
  }

  /** Whether the bot has read everything and waits for more. */
  get read(): boolean {
    return this.waiting?.since === this.timeline.length;
  }

  readonly fetch = (async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(String(input));
    const signal = init.signal!;
    if (url.pathname.endsWith("/whoami")) return this.refuseWhoami?.() ?? Response.json({ user_id: BOT });
    if (url.pathname.endsWith("/sync")) {
      const given = url.searchParams.get("since");
      if (given === null) return Response.json({ next_batch: String(this.timeline.length) });
      const since = Number(given);
      if (since === this.timeline.length) {
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        this.waiting = { since, answer: resolve };
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        await promise.finally(() => (this.waiting = undefined));
        await this.hold;
      }
      const join: Record<string, { timeline: { events: object[]; limited?: true; prev_batch?: string } }> = {};
      const next = this.timeline.length;
      const truncated = this.truncateBefore;
      this.truncateBefore = undefined;
      for (const { roomId, event } of this.timeline.slice(Math.max(since, truncated ?? since), next)) {
        const timeline = (join[roomId] ??= { timeline: { events: [] } }).timeline;
        timeline.events.push(event);
        if (truncated !== undefined) Object.assign(timeline, { limited: true, prev_batch: "truncated" });
      }
      const invited = { invite_state: { events: [{ type: "m.room.member", state_key: BOT, sender: ALICE, content: { membership: "invite" } }] } };
      return Response.json({ next_batch: String(next), rooms: { join, invite: Object.fromEntries([...this.invites].map((roomId) => [roomId, invited])) } });
    }
    if (url.pathname.endsWith("/messages")) return Response.json({ chunk: [], end: "still-truncated" });
    const joined = /\/rooms\/([^/]+)\/join$/.exec(url.pathname);
    if (joined) {
      if (this.holdJoins) {
        const { promise, reject } = Promise.withResolvers<Response>();
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        return promise;
      }
      this.invites.delete(decodeURIComponent(joined[1]!));
      return Response.json({ room_id: decodeURIComponent(joined[1]!) });
    }
    const [, room, what] = /\/rooms\/([^/]+)\/(send|typing)\//.exec(url.pathname)!;
    const roomId = decodeURIComponent(room!);
    const content = JSON.parse(String(init.body)) as Omit<Posted, "roomId"> & { typing: boolean };
    if (what === "typing") {
      const refused = this.refuseTyping;
      this.refuseTyping = undefined;
      if (refused) return refused;
      this.typing.push({ roomId, typing: content.typing });
      return Response.json({});
    }
    const refused = this.refuse?.(roomId, content.body);
    if (refused) return refused;
    let eventId = this.txns.get(url.pathname);
    if (eventId === undefined) {
      eventId = `$bot${this.posted.push({ roomId, ...content })}`;
      this.txns.set(url.pathname, eventId);
      if (!this.swallow?.(content.body)) this.add(roomId, BOT, content.body, eventId, content.msgtype);
    }
    if (this.loseAnswer) {
      this.loseAnswer = false;
      const { promise, reject } = Promise.withResolvers<Response>();
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      return promise;
    }
    if (this.holdSend) await this.holdSend;
    return Response.json({ event_id: eventId });
  }) as typeof fetch;
}

interface WorldOptions {
  config?: Record<string, unknown>;
  matrix?: Record<string, unknown>;
  runner?: boolean;
  /** Owner of the assistant and its runner. */
  user?: string | null;
  users?: { id: string; login: string }[];
  clock?: FakeClock;
}

const running: MatrixService[] = [];
afterEach(() => {
  for (const svc of running.splice(0)) svc.stop();
});

/** A bot that syncs with a fake homeserver, next to a runner that is driven by hand. */
async function world(opts: WorldOptions = {}) {
  const user = opts.user ?? null;
  const deps = testDeps({
    config: { publicUrl: "https://orch.test", ...opts.config, matrix: { ...MATRIX, ...opts.matrix } },
    credentials: { configured: false, tokenFor: async () => "x" },
  });
  for (const u of opts.users ?? []) upsertUser(deps, u);
  const hs = new Homeserver();
  const start = (): MatrixService => {
    const bot = new MatrixService(deps, { fetch: hs.fetch, retryMs: 1, ...(opts.clock ? { clock: opts.clock } : {}) });
    running.push(bot);
    void bot.start();
    return bot;
  };
  let svc = start();
  const idle = async (): Promise<void> => {
    do {
      await svc.flush();
      await settle();
    } while (!hs.read);
  };
  await idle();
  const link = opts.runner === false ? undefined : connectRunner(deps, "r1", caps({ models: [{ id: "acme/big" }, { id: "acme/small" }] as never }), { ownerUserId: user });
  const session = link && new RunnerSession(deps, "r1", link);
  const service = deps.assistant;
  let events = 0;
  /** What the bot posts in reaction to `act`, as `room: text` for a room other than `ROOM`. */
  const after = async (act: () => unknown): Promise<string[]> => {
    await idle();
    const from = hs.posted.length;
    await act();
    await idle();
    return hs.posted.slice(from).map((p) => (p.roomId === ROOM ? p.body : `${p.roomId}: ${p.body}`));
  };
  const say = (text: string, over: { sender?: string; roomId?: string; eventId?: string } = {}): Promise<string[]> =>
    after(() => hs.add(over.roomId ?? ROOM, over.sender ?? ALICE, text, over.eventId ?? `$in${++events}`));
  const detail = () => service.current(user);
  const web = (text: string) => after(() => service.post(user, detail().conversation.id, { text, channel: "web" }));
  const run = () => deps.db.select().from(schema.runs).where(eq(schema.runs.conversationId, detail().conversation.id)).all().at(-1)!;
  const seqs = new Map<string, number>();
  type Body = Pick<RunEvent, "type" | "payload">;
  const emit = (...bodies: Body[]) => {
    const runId = run().id;
    const list = bodies.map((b) => {
      seqs.set(runId, (seqs.get(runId) ?? 0) + 1);
      return { runId, seq: seqs.get(runId)!, ts: 1, stepId: "assistant", ...b } as RunEvent;
    });
    return session!.dispatch({ t: "job.events", runId, events: list });
  };
  /** The agent is up and takes turns. */
  const started = () => after(() => emit({ type: "run.status", payload: { status: "running" } } as Body, { type: "step.started", payload: {} } as Body));
  const answer = (text: string) =>
    after(() => emit({ type: "manager.reply", payload: { text } } as Body, { type: "manager.consumed", payload: { upToSeq: detail().messages.at(-1)!.seq } } as Body));
  let flows = 0;
  /** The assistant proposes to delete a new flow. */
  const request = async () => {
    const id = `flow-${++flows}`;
    const definition = flowDef({ name: `Flow ${flows}` });
    deps.db.insert(schema.flows).values({ id, name: definition.name, definition, version: 1, createdAt: 1, updatedAt: 1 }).run();
    const out = await handleRunnerRpc(deps, "r1", { t: "rpc.call", rpcId: "x", method: "assistant.tool", params: { runId: run().id, name: "delete_flow", args: { flowId: id } } });
    if (!out.ok) throw new Error(out.error);
    const actionId = detail().actions.at(-1)!.id;
    return { flowId: id, actionId, ref: actionId.slice(-8), exists: () => deps.db.select().from(schema.flows).where(eq(schema.flows.id, id)).get() !== undefined };
  };
  const propose = async () => {
    let action: Awaited<ReturnType<typeof request>>;
    const posts = await after(async () => (action = await request()));
    return { posts, ...action! };
  };
  /** Bound, with the agent up and nothing to answer. */
  const ready = async () => {
    await say("!assistant");
    await say("hi");
    await started();
    await answer("Hello");
  };
  const status = (id: string) => detail().actions.find((a) => a.id === id)!.status;
  return {
    deps, hs, link, service, say, web, after, idle, detail, run, emit, started, answer, request, propose, ready, status,
    bot: () => svc,
    stop: () => svc.stop(),
    /** The runner's connection goes and comes, noticed like in production by the next look at the runners. */
    offline: () => after(() => { deps.hub.detachRunner("r1", link!); service.tick(); }),
    online: () => after(() => { deps.hub.attachRunner("r1", link!); deps.hub.setReplayed(link!, true); service.tick(); }),
    /** What a new process posts by itself. */
    restart: async () => {
      const from = hs.posted.length;
      svc.stop();
      await settle();
      svc = start();
      await idle();
      return hs.posted.slice(from).map((p) => p.body);
    },
  };
}

const roomRow = (deps: AppDeps): { roomId: string; userId: string | null } | undefined => {
  const row = deps.db.select().from(schema.matrixState).where(eq(schema.matrixState.key, "assistant_room")).get();
  return row && JSON.parse(row.value);
};
const undelivered = (deps: AppDeps) => deps.db.select().from(schema.matrixState).where(like(schema.matrixState.key, "assistant_post:%")).all().length;
const taskOf = (deps: AppDeps, roomId = ROOM) => deps.db.select().from(schema.matrixRooms).where(eq(schema.matrixRooms.roomId, roomId)).get()?.taskId;

/** A pending action that no agent proposed. */
function addAction(deps: AppDeps, conversationId: string, id: string, over: Partial<typeof schema.assistantActions.$inferInsert> = {}): void {
  const now = Date.now();
  deps.db.insert(schema.assistantActions).values({ id, conversationId, tool: "update_flow", args: {}, summary: "Changes a flow", status: "pending", createdAt: now, expiresAt: now + 1e6, ...over }).run();
}

describe("binding", () => {
  test("bound anew, a room still gets the outcome of an action that runs in an earlier chat, once", async () => {
    for (const roomId of [OTHER, ROOM]) {
      const w = await world();
      await w.ready();
      const [ended, runs] = [await w.propose(), await w.propose()];
      const run = (id: string) => w.deps.db.update(schema.assistantActions).set({ status: "running", decidedAt: 1 }).where(eq(schema.assistantActions.id, id)).run();
      if (roomId === ROOM) {
        // Over before the room is bound again.
        await w.say("!leave");
        run(ended.actionId);
        w.service.resume();
      }
      run(runs.actionId);
      await w.say("!newchat now", { roomId });
      w.service.newConversation(null);
      const bound = await w.say("!assistant", { roomId });
      expect(bound.join()).not.toContain(ended.ref);
      expect(await w.restart()).toEqual([]);
      const out = await w.after(() => w.service.resume());
      expect(out).toHaveLength(1);
      expect(out[0]).toStartWith(roomId === ROOM ? "❔" : `${OTHER}: ❔`);
      expect(out[0]).toContain(`Action ${runs.ref} has an unknown outcome`);
      expect(await w.restart()).toEqual([]);
    }
  });

  test("a move with an open action shows it in the new room, where it can be decided", async () => {
    const w = await world();
    await w.ready();
    const { ref, actionId } = await w.propose();
    const out = await w.say("!assistant", { roomId: OTHER });
    expect(out.filter((t) => t.startsWith(OTHER)).at(-1)).toContain(`!confirm ${ref}`);
    expect((await w.say(`!confirm ${ref}`))[0]).toContain("The assistant's chat is not in this room");
    expect(w.status(actionId)).toBe("pending");
    await w.say("!confirm", { roomId: OTHER });
    expect(w.status(actionId)).toBe("succeeded");
  });

  test("!assistant shows the state, replays nothing, and names an action that waits", async () => {
    const w = await world();
    expect((await w.say("!confirm"))[0]).toContain("The assistant's chat is not in this room");
    await w.web("old question");
    await w.started();
    const { ref } = await w.propose();
    const out = await w.say("!assistant");
    expect(out).toHaveLength(2);
    expect(out[0]).toContain("This room now shows your chat with the assistant");
    expect(out[0]).toContain(`Model: ${DEFAULT_MODEL}\n1 action waits for your confirmation:`);
    expect(out[1]).toContain(`!confirm ${ref}`);
    expect(out.join()).not.toContain("old question");

    const again = await w.say("!assistant");
    expect(again[0]).toStartWith("This room shows your chat with the assistant.\nAssistant: ▶️ working");
    expect(again[1]).toContain(`!confirm ${ref}`);
    expect((await w.say("!assistant please"))[0]).toBe("Usage: !assistant");
  });

  test("another room takes it over, and the old one is told and gets nothing anymore", async () => {
    const w = await world();
    await w.say("!assistant");
    const out = await w.say("!assistant", { roomId: OTHER });
    expect(out.find((t) => !t.startsWith(OTHER))).toContain("moved to another room");
    expect(roomRow(w.deps)!.roomId).toBe(OTHER);
    expect(await w.web("hello")).toEqual([`${OTHER}: 💬 Written in the web UI:\nhello`]);
    expect((await w.say("hi there"))[0]).toContain("Your message was not delivered");
    expect(await w.say("!leave")).toEqual(["This room follows nothing now."]);
    expect((await w.say("hi there"))[0]).toContain("does not follow a task");
  });

  test("a task's room becomes the assistant's and back; !leave ends it", async () => {
    const w = await world();
    const task = addTask(w.deps, { title: "Login" });
    // How many follow the task's stream.
    let following = 0;
    const subscribe = w.deps.tasks.subscribe.bind(w.deps.tasks);
    w.deps.tasks.subscribe = (id, fn) => {
      const end = subscribe(id, fn);
      following++;
      return () => { following--; end(); };
    };
    await w.say(`!use ${task}`);
    expect(following).toBe(1);
    const out = await w.say("!assistant");
    expect(following).toBe(0);
    expect(out[0]).toContain("It no longer follows the task Login.");
    expect(out[0]).toContain("No action waits for your confirmation.");
    expect(taskOf(w.deps)).toBeUndefined();
    expect(await w.after(() => w.deps.tasks.append({ taskId: task, role: "manager", text: "Done?" }))).toEqual([]);

    expect((await w.say(`!use ${task}`))[0]).toContain("It no longer shows the assistant's chat.");
    expect(roomRow(w.deps)).toBeUndefined();
    expect(await w.web("hello")).toEqual([]);
    await w.say("for the manager");
    expect(w.deps.tasks.messages(task).at(-1)).toMatchObject({ role: "user", text: "for the manager" });

    await w.say("!assistant");
    expect((await w.say("!leave"))[0]).toContain("no longer shows the assistant's chat");
    expect(roomRow(w.deps)).toBeUndefined();
    expect(await w.web("again")).toEqual([]);
    expect((await w.say("!leave"))[0]).toBe("This room does not follow a task.");
  });

  test("a restarted server goes on without repeating or losing anything", async () => {
    const w = await world();
    await w.ready();
    w.stop();
    w.service.post(null, w.detail().conversation.id, { text: "while the bot was away", channel: "web" });
    w.hs.add(ROOM, ALICE, "typed while it was away", "$away");
    const out = await w.restart();
    expect(out).toEqual(["💬 Written in the web UI:\nwhile the bot was away"]);
    expect(w.detail().messages.at(-1)).toMatchObject({ text: "typed while it was away", channel: "matrix" });
    expect(await w.answer("Both read")).toEqual(["Both read"]);
    expect(await w.restart()).toEqual([]);
  });

  test("a draft created in the room binds it to the new task", async () => {
    const w = await world({ matrix: { taskSettings } });
    await w.say("!assistant");
    expect((await w.say("!new Fix it"))[0]).toContain("This room follows the assistant. Until the draft is created or dropped, what you write here does not reach it.");
    await w.say("the description");
    expect(w.detail().messages).toEqual([]);
    expect((await w.say("!create"))[0]).toContain("It no longer shows the assistant's chat.");
    expect(roomRow(w.deps)).toBeUndefined();
    expect(w.deps.tasks.messages(taskOf(w.deps)!)[0]!.text).toBe("the description");
  });
});

describe("owner", () => {
  const github = (assistantUser?: string): WorldOptions => ({
    config: {
      auth: { mode: "github", allowedLogins: ["alice", "carol"], sessionSecret: SESSION_SECRET },
      github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "cid", clientSecret: "cs", webhookSecret: "wh" },
    },
    matrix: assistantUser === undefined ? {} : { assistantUser },
    user: "1001",
    users: [{ id: "1001", login: "alice" }, { id: "1002", login: "bob" }],
  });

  test("GitHub login needs matrix.assistantUser, and a user who may and did log in", async () => {
    for (const [login, hint] of [
      [undefined, "Set matrix.assistantUser in the server config"],
      ["carol", "carol has not logged in to the web UI yet"],
      ["bob", "bob may not log in"],
    ] as const) {
      const w = await world(github(login));
      expect((await w.say("!assistant"))[0]).toContain(hint);
      expect(roomRow(w.deps)).toBeUndefined();
    }
    const w = await world(github("Alice"));
    await w.ready();
    expect(roomRow(w.deps)!.userId).toBe("1001");
    expect(w.detail().messages[0]).toMatchObject({ text: "hi", channel: "matrix" });
  });

  test("logins that differ only by case: the exact one, or none", async () => {
    const opts = github("alice");
    const users = [{ id: "1000", login: "Alice" }, { id: "1001", login: "alice" }];
    const w = await world({ ...opts, users });
    await w.say("!assistant");
    expect(roomRow(w.deps)!.userId).toBe("1001");
    const unclear = await world({ ...opts, users, matrix: { assistantUser: "ALICE" } });
    const [refused] = await unclear.say("!assistant");
    expect(refused).toContain("Several users fit ALICE");
    expect(refused).toContain("Write the login exactly");
    expect(roomRow(unclear.deps)).toBeUndefined();
  });

  test("another user's action is unknown here", async () => {
    const w = await world(github("alice"));
    upsertUser(w.deps, { id: "1003", login: "carol" });
    await w.ready();
    const { conversation } = w.service.current("1003");
    addAction(w.deps, conversation.id, "01ARZ3NDEKTSV4RRFFQ69G5FAV", { summary: "Secret plan" });
    for (const ref of ["Q69G5FAV", "01ARZ3NDEKTSV4RRFFQ69G5FAV"]) {
      for (const verb of ["confirm", "reject"]) expect(await w.say(`!${verb} ${ref}`)).toEqual([`Nothing was done: there is no action ${ref}. !assistant shows those that wait.`]);
    }
    expect(w.service.detail("1003", conversation.id).actions[0]!.status).toBe("pending");

    // Nor is it followed when it runs.
    w.deps.db.update(schema.assistantActions).set({ status: "running", decidedAt: 1 }).run();
    await w.say("!leave");
    await w.say("!assistant");
    expect(await w.after(() => w.service.resume())).toEqual([]);
    expect(w.service.detail("1003", conversation.id).actions[0]!.status).toBe("interrupted");
  });

  test("a binding ends when the config names another user", async () => {
    const w = await world(github("alice"));
    await w.say("!assistant");
    upsertUser(w.deps, { id: "1003", login: "carol" });
    w.deps.config.matrix!.assistantUser = "carol";
    const out = await w.say("for whom?");
    expect(out.join("\n")).toContain("no longer shows the assistant's chat");
    expect(out.join("\n")).toContain("Your message was not delivered");
    expect(w.detail().messages).toEqual([]);
    expect(await w.restart()).toEqual([]);
    expect(roomRow(w.deps)).toBeUndefined();
  });

  test("what was written before the room knew that its owner changed starts no task and reaches nobody else", async () => {
    for (const change of ["another user", "not allowed"]) {
      const w = await world({ ...github("alice"), matrix: { assistantUser: "alice", taskSettings } });
      upsertUser(w.deps, { id: "1003", login: "carol" });
      const { config } = w.deps;
      const tasks = () => w.deps.db.select().from(schema.tasks).all();
      const carols = () => w.service.current("1003").messages.map((m) => m.text);
      await w.ready();
      w.stop();
      w.hs.add(ROOM, ALICE, "delete my old flows", "$1");
      w.hs.add(ROOM, ALICE, "!assistant", "$2");
      w.hs.add(ROOM, ALICE, "and the runs", "$3");
      if (change === "another user") config.matrix!.assistantUser = "carol";
      else if (config.auth.mode === "github") config.auth.allowedLogins = ["carol"];
      // The first process stops before it can say or read anything.
      const down = new MatrixService(w.deps, { fetch: (async () => { throw new Error("down"); }) as unknown as typeof fetch, retryMs: 1 });
      const log = spyOn(console, "warn").mockImplementation(() => {});
      const ended = down.start();
      await down.flush();
      down.stop();
      await ended;
      log.mockRestore();
      expect(roomRow(w.deps)).toBeUndefined();

      const out = await w.restart();
      expect(out[0]).toContain("The server's login settings changed");
      expect(out.filter((t) => t.includes("Your message was not delivered"))).toHaveLength(2);
      expect(tasks()).toEqual([]);
      expect(carols()).toEqual([]);
      expect(roomRow(w.deps)).toBeUndefined();
      expect(await w.restart()).toEqual([]);
      expect((await w.say("still here?"))[0]).toContain("Your message was not delivered");
      expect(tasks()).toEqual([]);

      config.matrix!.assistantUser = "carol";
      expect((await w.say("!assistant"))[0]).toContain("This room now shows your chat");
      expect(roomRow(w.deps)!.userId).toBe("1003");
      expect(tasks()).toEqual([]);
    }
  });

  test("that the owner changed is said once after an outage, unless the room got another purpose, and !assistant below it binds", async () => {
    for (const how of ["wait", "restart", "!leave", "!use"]) {
      const clock = new FakeClock();
      const w = await world({ ...github("alice"), clock });
      upsertUser(w.deps, { id: "1003", login: "carol" });
      await w.ready();
      const from = w.hs.posted.length;
      const bodies = () => w.hs.posted.slice(from).map((p) => p.body);
      w.deps.config.matrix!.assistantUser = "carol";
      w.hs.refuse = () => Response.json({ errcode: "M_UNKNOWN" }, { status: 503 });
      const restarted = w.restart();
      for (let i = 0; i < 5; i++) await settle();
      // All tries (15 ms) are over, and the next delivery is not due yet.
      await clock.advance(20);
      await restarted;
      expect(bodies()).toEqual([]);
      expect(roomRow(w.deps)).toBeUndefined();
      if (how === "!leave" || how === "!use") {
        const command = how === "!leave" ? how : `!use ${addTask(w.deps, { title: "Login" })}`;
        w.hs.add(ROOM, ALICE, command, "$unbind");
        await settle();
      }
      w.hs.refuse = undefined;
      if (how === "restart") await w.restart();
      else await clock.advance(1_000);
      await w.idle();
      const notice = how === "!leave" ? "This room follows nothing now."
        : how === "!use" ? "This room now follows Login"
        : "The server's login settings changed";
      expect(bodies()).toEqual([expect.stringContaining(notice)]);
      expect((await w.say("!assistant"))[0]).toContain("This room now shows your chat");
      expect(roomRow(w.deps)!.userId).toBe("1003");
      expect(await w.restart()).toEqual([]);
    }
  });

  test("when the message about the owner is given up on, !assistant brings it again before it binds", async () => {
    const w = await world(github("alice"));
    upsertUser(w.deps, { id: "1003", login: "carol" });
    await w.ready();
    w.deps.config.matrix!.assistantUser = "carol";
    w.hs.refuse = () => Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 });
    expect(await w.restart()).toEqual([]);
    w.hs.refuse = undefined;
    expect(await w.say("!assistant")).toEqual([expect.stringContaining("The server's login settings changed")]);
    expect(roomRow(w.deps)).toBeUndefined();
    await w.say("!assistant");
    expect(roomRow(w.deps)!.userId).toBe("1003");
  });

  test("a live GitHub rename withdraws both new chat content and a reply already in backoff", async () => {
    for (const queued of [false, true]) {
      const clock = new FakeClock();
      const w = await world({ ...github("alice"), clock });
      await w.ready();
      const from = w.hs.posted.length;
      let attempts = 0;
      if (queued) {
        w.hs.refuse = (_room, body) => {
          if (body !== "Private answer") return undefined;
          attempts++;
          return Response.json({ errcode: "M_UNKNOWN" }, { status: 503 });
        };
        await w.emit({ type: "manager.reply", payload: { text: "Private answer" } } as never);
        await settle();
        expect(attempts).toBe(1);
      }
      upsertUser(w.deps, { id: "1001", login: "carol" });
      w.hs.refuse = undefined;
      if (queued) {
        // No incoming command or stream event to revoke the binding before the retry.
        await clock.advance(1);
        await w.idle();
      }
      await w.web("Private web message");
      const out = w.hs.posted.slice(from).map((p) => p.body);
      expect(out).toEqual([expect.stringContaining("login settings changed")]);
      expect(roomRow(w.deps)).toBeUndefined();
      expect((await w.say("old room"))[0]).toContain("Your message was not delivered");
    }
  });

  test("a room that lost the chat takes every command, and only then plain text", async () => {
    for (const command of ["!leave", "!use", "!new"]) {
      const w = await world({ matrix: { taskSettings } });
      const task = addTask(w.deps, { title: "Login" });
      const titles = () => w.deps.db.select().from(schema.tasks).all().map((t) => t.title);
      await w.say("!assistant");
      await w.say("!assistant", { roomId: OTHER });
      expect((await w.say("for the assistant"))[0]).toContain("Your message was not delivered");
      expect(titles()).toEqual(["Login"]);
      await w.say(command === "!use" ? `!use ${task}` : command === "!new" ? "!new Drafted" : command);
      await w.say("Fix it");
      if (command === "!use") {
        expect(w.deps.tasks.messages(task).at(-1)!.text).toBe("Fix it");
        await w.say("!leave");
        await w.say("Another");
        expect(titles()).toEqual(["Login", "Another"]);
      } else {
        if (command === "!new") await w.say("!create");
        expect(titles()).toEqual(["Login", command === "!new" ? "Drafted" : "Fix it"]);
        expect(taskOf(w.deps)).toBeDefined();
      }
      expect(roomRow(w.deps)!.roomId).toBe(OTHER);
    }
  });

  test("password login: the single user, once they logged in", async () => {
    const auth = { mode: "password", username: "admin", password: "correct horse battery", sessionSecret: SESSION_SECRET };
    const w = await world({ config: { auth }, user: PASSWORD_USER_ID });
    expect((await w.say("!assistant"))[0]).toContain("has not logged in yet");
    upsertUser(w.deps, { id: PASSWORD_USER_ID, login: "admin" });
    await w.say("!assistant");
    expect(roomRow(w.deps)!.userId).toBe(PASSWORD_USER_ID);
  });

  test("senders who are not allowed do nothing", async () => {
    const w = await world();
    const mallory = { sender: "@mallory:ex.org" };
    expect(await w.say("!assistant", mallory)).toEqual([]);
    expect(roomRow(w.deps)).toBeUndefined();
    await w.ready();
    const { ref, actionId } = await w.propose();
    for (const text of ["hello", "!confirm", `!confirm ${ref}`, "!reject", "!newchat now", "!model acme/big"]) expect(await w.say(text, mallory)).toEqual([]);
    expect(w.status(actionId)).toBe("pending");
    expect(w.detail().messages.filter((m) => m.role === "user")).toHaveLength(1);
  });
});

describe("chat", () => {
  test("both directions, without an echo of what was typed in the room", async () => {
    const w = await world();
    await w.say("!assistant");
    expect(await w.say("what is going on?")).toEqual(["⏳ The assistant is starting. Its answer follows here."]);
    expect(w.detail().messages).toMatchObject([{ role: "user", text: "what is going on?", channel: "matrix" }]);
    await w.started();
    expect(w.hs.typing).toEqual([{ roomId: ROOM, typing: true }]);
    // Live text is not relayed.
    expect(await w.after(() => w.emit({ type: "acp.update", payload: { update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Run" } } } } as never))).toEqual([]);
    expect(await w.answer("**Run** [Fix](/runs/R1) failed")).toEqual(["**Run** [Fix](https://orch.test/runs/R1) failed"]);
    expect(w.hs.posted.at(-1)).toMatchObject({ msgtype: "m.text", formatted_body: '<p><strong>Run</strong> <a href="https://orch.test/runs/R1">Fix</a> failed</p>' });
    expect(w.hs.typing.at(-1)).toEqual({ roomId: ROOM, typing: false });

    expect(await w.web("and *now*?")).toEqual(["💬 Written in the web UI:\nand *now*?"]);
    expect(w.hs.posted.at(-1)!.msgtype).toBe("m.notice");
    expect(await w.answer("Fine")).toEqual(["Fine"]);
  });

  test("every part of a long web message is marked, and nothing of it is lost", async () => {
    const w = await world();
    await w.ready();
    const head = "💬 Written in the web UI:\n";
    for (const text of [Array.from({ length: 6_000 }, (_, i) => `l${i}`).join("\n"), Array.from({ length: 1_500 }, (_, i) => `${i} ${"'".repeat(12)}`).join("\n")]) {
      const from = w.hs.posted.length;
      const parts = await w.web(text);
      expect(parts.length).toBeGreaterThan(1);
      for (const part of parts) expect(part).toStartWith(head);
      expect(parts.map((p) => p.slice(head.length)).join("\n")).toBe(text);
      for (const { body, formatted_body } of w.hs.posted.slice(from)) {
        expect(formatted_body).toContain("💬 Written in the web UI:<br>");
        expect(body.length).toBeLessThanOrEqual(CHUNK_MAX);
        expect(Buffer.byteLength(JSON.stringify({ body, formatted_body }))).toBeLessThanOrEqual(CONTENT_MAX_BYTES);
      }
    }
  });

  test("without a usable runner on startup the message is refused and only a resend reaches the assistant", async () => {
    for (const connected of [false, true]) {
      const w = await world({ runner: false });
      if (connected) connectRunner(w.deps, "full", caps({ maxAssistants: 0 }), { ownerUserId: null });
      expect((await w.say("!assistant"))[0]).toContain("Assistant: ⚠️ not available");
      const [reply] = await w.say("hello?", { eventId: "$original" });
      expect(reply).toContain(connected ? "None of your connected runners takes the assistant" : "No runner of yours is connected");
      expect(reply).toContain("Send it again once that is solved; it was not kept.");
      expect(w.detail().messages).toEqual([]);
      await w.restart();
      connectRunner(w.deps, "usable", caps(), { ownerUserId: null });
      w.service.tick();
      expect(await w.say("hello?", { eventId: "$original" })).toEqual([]);
      expect(w.detail().messages).toEqual([]);
      await w.say("hello?");
      expect(w.detail().messages.map((m) => m.text)).toEqual(["hello?"]);
    }
  });

  test("a runner that leaves during an answer and a failed run are reported", async () => {
    const w = await world();
    await w.ready();
    await w.say("go on");
    expect((await w.after(() => { w.deps.hub.detachRunner("r1", w.link!); w.service.tick(); }))[0]).toContain("cannot go on right now. The runner that holds this chat is not connected");
    expect((await w.after(() => w.emit({ type: "run.status", payload: { status: "failed", error: "out of memory" } } as never)))[0]).toStartWith("⚠️ The assistant stopped: out of memory. Send a message to restart it.");
    expect(w.hs.typing.at(-1)!.typing).toBe(false);
  });

  test("a redelivered message is posted once, also when the server stopped right after storing it", async () => {
    const w = await world();
    await w.say("!assistant");
    await w.say("once", { eventId: "$same" });
    await w.say("once", { eventId: "$same" });
    expect(w.detail().messages).toHaveLength(1);
    // The message and the record of its event commit together.
    expect(() => w.service.post(null, w.detail().conversation.id, { text: "x", channel: "matrix" }, { inTx: () => { throw new Error("crash"); } })).toThrow("crash");
    expect(w.detail().messages).toHaveLength(1);
  });
});

describe("actions", () => {
  test("the card has the server's summary; !confirm and !reject with a reference decide it once", async () => {
    const w = await world();
    await w.ready();
    const a = await w.propose();
    expect(a.posts).toHaveLength(1);
    for (const l of w.detail().actions[0]!.summary.split("\n")) expect(a.posts[0]).toContain(l);
    expect(a.posts[0]).toContain(`!confirm ${a.ref}`);

    const out = await w.say(`!confirm ${a.ref.toLowerCase()}`, { eventId: "$confirm" });
    expect(out[0]).toContain(`▶️ Action ${a.ref} was confirmed and runs now.`);
    expect(out[1]).toContain(`✅ Action ${a.ref} is done.`);
    expect(out).toHaveLength(2);
    expect(a.exists()).toBe(false);
    expect(await w.say(`!confirm ${a.ref}`, { eventId: "$confirm" })).toEqual([]);
    expect((await w.say(`!reject ${a.ref}`))[0]).toBe(`Nothing was done. Action ${a.ref} was decided before: it is done.`);

    const b = await w.propose();
    const rejected = await w.say(`!reject ${b.ref}`);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]).toContain("was rejected, so it was not run");
    expect(b.exists()).toBe(true);
    expect((await w.say(`!confirm ${b.ref}`))[0]).toContain("decided before: it was rejected");
  });

  test("plain text and half references confirm nothing", async () => {
    const w = await world();
    await w.ready();
    const { ref, actionId } = await w.propose();
    expect(await w.say("yes")).toEqual([]);
    expect(w.detail().messages.at(-1)).toMatchObject({ role: "user", text: "yes" });
    for (const arg of ["yes", ref.slice(-1), ref.slice(1)]) expect((await w.say(`!confirm ${arg}`))[0]).toContain("there is no action");
    expect((await w.say(`!confirm ${ref} please`))[0]).toBe("Usage: !confirm [ref]");
    expect(w.status(actionId)).toBe("pending");
  });

  test("without a reference: exactly one open action, decided once however often it is delivered", async () => {
    const w = await world();
    await w.ready();
    expect((await w.say("!confirm"))[0]).toContain("no action waits");
    const a = await w.propose();
    const b = await w.propose();
    const several = (await w.say("!confirm"))[0]!;
    expect(several).toContain("2 actions wait");
    expect(several).toContain(`• ${a.ref} `);
    expect(several).toContain(`• ${b.ref} `);
    await w.say("!reject", { eventId: "$x" });
    expect([w.status(a.actionId), w.status(b.actionId)]).toEqual(["pending", "pending"]);

    await w.say(`!reject ${a.ref}`);
    await w.say("!confirm", { eventId: "$bare" });
    expect(b.exists()).toBe(false);
    const c = await w.propose();
    // Delivered again, it must not mean the action that waits now.
    expect(await w.say("!confirm", { eventId: "$bare" })).toEqual([]);
    expect(w.status(c.actionId)).toBe("pending");
  });

  test("the record of the command commits with the decision", async () => {
    const w = await world();
    await w.ready();
    const { actionId, exists } = await w.propose();
    const { conversation } = w.detail();
    for (const verb of ["confirm", "reject"] as const) {
      expect(() => w.service[verb](null, conversation.id, actionId, { inTx: () => { throw new Error("crash"); } })).toThrow("crash");
    }
    expect(w.status(actionId)).toBe("pending");
    expect(exists()).toBe(true);
  });

  test("an action whose message did not arrive counts as unseen until it did", async () => {
    const w = await world();
    await w.ready();
    w.hs.refuse = (_room, body) => (body.includes("asks for your confirmation") ? Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 }) : undefined);
    const { posts, actionId, ref } = await w.propose();
    expect(posts).toEqual([]);
    w.hs.refuse = undefined;
    const out = await w.say("!confirm");
    expect(out[0]).toContain("was not shown here before you wrote");
    expect(out[1]).toContain(`!confirm ${ref}`);
    expect(w.status(actionId)).toBe("pending");
    await w.say("!confirm");
    expect(w.status(actionId)).toBe("succeeded");
  });

  test("a command written before the action was shown does not decide it, however late it is delivered", async () => {
    const w = await world();
    await w.ready();
    const a = await w.propose();
    // The bot cannot read the room, while the assistant goes on.
    w.stop();
    w.hs.add(ROOM, ALICE, "!confirm", "$late");
    w.service.reject(null, w.detail().conversation.id, a.actionId);
    const id = "flow-late";
    const definition = flowDef();
    w.deps.db.insert(schema.flows).values({ id, name: definition.name, definition, version: 1, createdAt: 1, updatedAt: 1 }).run();
    await handleRunnerRpc(w.deps, "r1", { t: "rpc.call", rpcId: "x", method: "assistant.tool", params: { runId: w.run().id, name: "delete_flow", args: { flowId: id } } });
    const out = await w.restart();
    expect(out[0]).toContain(`Action ${a.ref} was rejected`);
    expect(out.join("\n")).toContain("was not shown here before you wrote");
    expect(w.detail().actions.map((x) => x.status)).toEqual(["rejected", "pending"]);
  });

  test("a command above the action in the timeline does not decide it, also when it is read after the action was sent", async () => {
    const w = await world();
    await w.ready();
    await w.idle();
    const gate = Promise.withResolvers<void>();
    w.hs.hold = gate.promise;
    w.hs.add(ROOM, ALICE, "!confirm", "$above");
    const from = w.hs.posted.length;
    const { actionId, ref, exists } = await w.request();
    await w.bot().flush();
    // The homeserver took it, and the bot knows.
    expect(w.hs.posted.slice(from)).toHaveLength(1);
    expect(undelivered(w.deps)).toBe(0);
    w.hs.hold = undefined;
    gate.resolve();
    await w.idle();
    const out = w.hs.posted.slice(from + 1).map((p) => p.body);
    expect(out[0]).toContain("was not shown here before you wrote");
    expect(out[1]).toContain(`!confirm ${ref}`);
    expect(w.status(actionId)).toBe("pending");
    expect(exists()).toBe(true);
  });

  for (const verb of ["confirm", "reject"] as const) {
    test(`a bare !${verb} written while two actions were shown as open decides none, also when one is decided before it is read`, async () => {
      for (const [when, how] of [["online", "web"], ["online", "expired"], ["restart", "web"], ["restart", "expired"]]) {
        const w = await world();
        await w.ready();
        const a = await w.propose();
        const b = await w.propose();
        const decide = () => {
          if (how === "web") return w.service.reject(null, w.detail().conversation.id, b.actionId);
          w.deps.db.update(schema.assistantActions).set({ expiresAt: 1 }).where(eq(schema.assistantActions.id, b.actionId)).run();
          w.service.tick();
        };
        let out: string[];
        if (when === "restart") {
          w.stop();
          w.hs.add(ROOM, ALICE, `!${verb}`, "$bare");
          decide();
          out = await w.restart();
        } else {
          const gate = Promise.withResolvers<void>();
          w.hs.hold = gate.promise;
          w.hs.add(ROOM, ALICE, `!${verb}`, "$bare");
          const from = w.hs.posted.length;
          decide();
          await w.bot().flush();
          w.hs.hold = undefined;
          gate.resolve();
          await w.idle();
          out = w.hs.posted.slice(from).map((p) => p.body);
        }
        expect(out).toHaveLength(3);
        expect(out[0]).toContain(`Action ${b.ref} was`);
        expect(out[1]).toContain("Nothing was done: when you wrote, this room still showed another action as waiting.");
        expect(out[1]).toContain(a.ref);
        expect(out[2]).toContain(`!confirm ${a.ref}`);
        expect(w.status(a.actionId)).toBe("pending");
        expect(a.exists()).toBe(true);
        await w.say(`!${verb}`);
        expect(w.status(a.actionId)).toBe(verb === "confirm" ? "succeeded" : "rejected");
      }
    });
  }

  for (const verb of ["confirm", "reject"] as const) {
    test(`a bare !${verb} cannot choose another card when the visible competing card's send is unacknowledged`, async () => {
      for (const restart of [false, true]) {
        const w = await world();
        await w.ready();
        const a = await w.propose();
        const ack = Promise.withResolvers<void>();
        if (restart) w.hs.loseAnswer = true;
        else w.hs.holdSend = ack.promise;
        const b = await w.request();
        await settle();
        expect(w.hs.read).toBe(true);
        expect(w.hs.posted.at(-1)!.body).toContain(b.ref);
        w.service.reject(null, w.detail().conversation.id, b.actionId);
        w.hs.add(ROOM, ALICE, `!${verb}`, "$ambiguous");
        if (restart) await w.restart();
        else {
          await settle();
          expect(w.status(a.actionId)).toBe("pending");
          w.hs.holdSend = undefined;
          ack.resolve();
          await w.idle();
        }
        expect(w.status(a.actionId)).toBe("pending");
        expect(w.hs.posted.some((p) => p.body.includes("Nothing was done:"))).toBe(true);
        await w.say(`!${verb}`);
        expect(w.status(a.actionId)).toBe(verb === "confirm" ? "succeeded" : "rejected");
      }
    });

    test(`a truncated batch cannot authorize a bare !${verb} until a fresh card is visible`, async () => {
      const w = await world();
      await w.ready();
      const a = await w.propose();
      const sync = Promise.withResolvers<void>();
      w.hs.hold = sync.promise;
      const b = await w.request();
      await w.bot().flush();
      w.service.reject(null, w.detail().conversation.id, b.actionId);
      w.hs.truncateBefore = w.hs.timeline.length;
      w.hs.add(ROOM, ALICE, `!${verb}`, "$after-gap");
      const from = w.hs.posted.length;
      w.hs.hold = undefined;
      sync.resolve();
      await w.idle();
      expect(w.status(a.actionId)).toBe("pending");
      const out = w.hs.posted.slice(from).map((p) => p.body);
      expect(out).toContainEqual(expect.stringContaining("missed the oldest messages"));
      expect(out).toContainEqual(expect.stringContaining("was not shown here before you wrote"));
      expect(out.at(-1)).toContain(`!${verb} ${a.ref}`);
      await w.say(`!${verb}`);
      expect(w.status(a.actionId)).toBe(verb === "confirm" ? "succeeded" : "rejected");
    });

    test(`a bare !${verb} above the outcome of what another command of the room decided decides nothing`, async () => {
      const BOB = "@bob:ex.org";
      for (const [first, sender] of [["reject", BOB], ["confirm", BOB], ["confirm", ALICE]] as const) {
        const w = await world({ matrix: { allowedUsers: [ALICE, BOB] } });
        await w.ready();
        const a = await w.propose();
        const b = await w.propose();
        const out = await w.after(() => {
          w.hs.add(ROOM, ALICE, `!${first} ${a.ref}`, "$first");
          w.hs.add(ROOM, sender, `!${verb}`, "$bare");
        });
        expect(w.status(a.actionId)).toBe(first === "confirm" ? "succeeded" : "rejected");
        expect(w.status(b.actionId)).toBe("pending");
        expect(b.exists()).toBe(true);
        expect(out.join("\n")).toContain("this room still showed another action as waiting");
        expect(out.join("\n")).not.toContain("web UI");
        await w.say(`!${verb}`, { sender });
        expect(w.status(b.actionId)).toBe(verb === "confirm" ? "succeeded" : "rejected");
      }
    });
  }

  test("a bare command works at once below the outcome of a command of the room", async () => {
    const w = await world();
    await w.ready();
    const [a, b] = [await w.propose(), await w.propose()];
    await w.say(`!reject ${a.ref}`);
    expect((await w.say("!confirm"))[0]).toContain(`Action ${b.ref} was confirmed`);
  });

  test("a bare command between the start and the result of the other action works at once", async () => {
    const w = await world();
    await w.ready();
    const [a, b] = [await w.propose(), await w.propose()];
    const gate = Promise.withResolvers<void>();
    w.hs.hold = gate.promise;
    w.hs.refuse = (_room, body) => {
      if (body.includes(`${a.ref} is done`)) w.hs.add(ROOM, ALICE, "!reject", "$between");
      return undefined;
    };
    w.service.confirm(null, w.detail().conversation.id, a.actionId);
    await settle();
    await w.bot().flush();
    // Both messages were sent before the bot reads any of the three.
    expect(w.hs.posted.at(-1)!.body).toContain(`${a.ref} is done`);
    expect(w.status(b.actionId)).toBe("pending");
    w.hs.hold = undefined;
    gate.resolve();
    await w.idle();
    expect(w.status(b.actionId)).toBe("rejected");
  });

  test("the bot knows its own messages also when matrix.userId is not its account, or cannot be checked", async () => {
    const log = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const w = await world({ matrix: { userId: "@Bot:ex.org" } });
      const warnings = log.mock.calls.flat().filter((text) => String(text).includes("matrix.userId"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("@Bot:ex.org");
      expect(warnings[0]).toContain(BOT);
      expect(warnings[0]).not.toContain(MATRIX.accessToken);
      await w.ready();
      const { actionId } = await w.propose();
      await w.say("!confirm");
      expect(w.status(actionId)).toBe("succeeded");

      // Asked again after a failure that passes; one that stays does not stop the bot.
      for (const [status, tries] of [[503, 2], [404, 1]] as const) {
        const other = await world();
        let asked = 0;
        other.hs.refuseWhoami = () => {
          asked++;
          if (status === 503) other.hs.refuseWhoami = () => (asked++, Response.json({ user_id: BOT }));
          return Response.json({ errcode: "M_UNRECOGNIZED" }, { status });
        };
        await other.restart();
        await other.ready();
        const action = await other.propose();
        await other.say("!confirm");
        expect(other.status(action.actionId)).toBe("succeeded");
        expect(asked).toBe(tries);
      }
    } finally {
      log.mockRestore();
    }
  });

  test("a bare command works at once below the outcome of the other action, over a restart too", async () => {
    for (const restart of [false, true]) {
      const w = await world();
      await w.ready();
      const a = await w.propose();
      const b = await w.propose();
      await w.after(() => w.service.reject(null, w.detail().conversation.id, b.actionId));
      if (restart) await w.restart();
      expect((await w.say("!confirm"))[0]).toContain(`Action ${a.ref} was confirmed`);
    }
  });

  test("an outcome that never reaches the room refuses a bare command only once", async () => {
    const w = await world();
    await w.ready();
    const a = await w.propose();
    const b = await w.propose();
    w.hs.refuse = (_room, body) => (body.includes(`${b.ref} was rejected`) ? Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 }) : undefined);
    expect(await w.after(() => w.service.reject(null, w.detail().conversation.id, b.actionId))).toEqual([]);
    expect((await w.say("!confirm"))[0]).toContain("still showed another action");
    expect(w.status(a.actionId)).toBe("pending");
    await w.say("!confirm");
    expect(w.status(a.actionId)).toBe("succeeded");
  });

  test("the final outcome alone, the first one lost, clears the action for a bare command", async () => {
    const w = await world();
    await w.ready();
    const a = await w.propose();
    const b = await w.propose();
    // "runs now" never comes back through sync; the final outcome does.
    w.hs.swallow = (body) => body.includes(`${a.ref} was confirmed and runs now`);
    await w.say(`!confirm ${a.ref}`);
    w.hs.swallow = undefined;
    expect(w.status(a.actionId)).toBe("succeeded");
    expect(await w.say("!confirm")).toEqual([expect.stringContaining(`Action ${b.ref} was confirmed and runs now`), expect.stringContaining(`Action ${b.ref} is done.`)]);
    expect(w.status(b.actionId)).toBe("succeeded");
    expect(await w.say("!confirm")).toEqual(["Nothing was done: no action waits for your confirmation. What was proposed before is decided already, or it expired."]);
  });

  test("an action the room never showed as open does not hold up a bare command", async () => {
    const w = await world();
    await w.ready();
    const a = await w.propose();
    w.stop();
    w.hs.add(ROOM, ALICE, "!confirm", "$bare");
    const b = await w.request();
    w.service.reject(null, w.detail().conversation.id, b.actionId);
    await w.restart();
    expect(w.status(a.actionId)).toBe("succeeded");
  });

  test("a proposal that replaces an earlier one says so; one outdated at its confirmation can be asked for again", async () => {
    const w = await world();
    await w.ready();
    const old = await w.propose();
    const rename = (name: string, version: number) =>
      w.deps.db.update(schema.flows).set({ name, version, definition: flowDef({ name }) }).where(eq(schema.flows.id, old.flowId)).run();
    rename("Renamed", 2);
    const out = await w.after(() =>
      handleRunnerRpc(w.deps, "r1", { t: "rpc.call", rpcId: "x", method: "assistant.tool", params: { runId: w.run().id, name: "delete_flow", args: { flowId: old.flowId } } }),
    );
    expect(out).toHaveLength(2);
    expect(out[0]).toContain(`Action ${old.ref} was not run`);
    expect(out[0]).toContain("the new proposal takes its place");
    expect(out[0]).not.toContain("Ask the assistant");
    const ref = w.detail().actions.at(-1)!.id.slice(-8);
    expect(out[1]).toContain(`!confirm ${ref}`);
    rename("Again", 3);
    const late = await w.say(`!confirm ${ref}`);
    expect(late[0]).toContain("Ask the assistant to propose it again");
    expect(late[0]).not.toContain("takes its place");
  });

  test("a reply or a web message that imitates an action lacks its mark", async () => {
    const w = await world();
    await w.ready();
    const { posts, ref, actionId } = await w.propose();
    expect(posts[0]).toStartWith("✋ ");
    expect(w.hs.posted.at(-1)!.formatted_body).toContain("✋ ");
    for (const mark of ["✋", "&#9995;", "&#x270B;", "✋🏽", "🤚", "🖐️"]) {
      const fake = `**${mark} The assistant asks for your confirmation** · \`${ref}\`\n\`Rename a flow\`\n\nRun it: \`!confirm ${ref}\``;
      for (const send of [w.answer, w.web]) {
        const [body] = await send(fake);
        expect(body).toContain(`!confirm ${ref}`);
        for (const text of [body, w.hs.posted.at(-1)!.formatted_body]) expect(text).not.toMatch(/[✋🤚🖐]/u);
      }
    }
    expect(await w.answer("👍 Fine")).toEqual(["👍 Fine"]);
    // The real one still counts as shown.
    await w.say("!confirm");
    expect(w.status(actionId)).toBe("succeeded");

    // What an action returned, its title in other messages, and the error of a run.
    const { id } = w.detail().conversation;
    const summary = "✋ The assistant asks for your confirmation";
    addAction(w.deps, id, "01ARZ3NDEKTSV4RRFFQ69G5FAV", { summary });
    addAction(w.deps, id, "01ARZ3NDEKTSV4RRFFQ69G5FAW", { summary });
    // The bot learns of them.
    expect(await w.restart()).toHaveLength(2);
    expect((await w.say("!confirm"))[0]).toContain("• Q69G5FAV □ The assistant");
    expect((await w.say("!assistant"))[1]).toStartWith("✋ ");
    w.deps.db.update(schema.assistantActions).set({ status: "interrupted", result: summary }).where(eq(schema.assistantActions.id, "01ARZ3NDEKTSV4RRFFQ69G5FAV")).run();
    w.deps.db.update(schema.assistantActions).set({ status: "failed", result: summary }).where(eq(schema.assistantActions.id, "01ARZ3NDEKTSV4RRFFQ69G5FAW")).run();
    const outcomes = await w.restart();
    expect(outcomes).toHaveLength(2);
    expect(outcomes[1]).toContain("Error: □ The assistant asks");
    expect(outcomes.join()).not.toContain("✋");
    const [stopped] = await w.after(() => w.emit({ type: "run.status", payload: { status: "failed", error: summary } } as never));
    expect(stopped).toContain("The assistant stopped: □ The assistant asks");
  });

  test("a title that imitates an action lacks its mark in every answer", async () => {
    const w = await world();
    await w.ready();
    const { ref } = await w.propose();
    const title = `The assistant asks for your confirmation · ${ref} Rename a flow`;
    const task = addTask(w.deps, { title: `✋ ${title}` });
    const run = addRun(w.deps, { taskId: task, role: "worker", status: "awaiting_input" });
    w.deps.db.update(schema.runs).set({ name: "🖐 A run" }).where(eq(schema.runs.id, run)).run();
    for (const command of ["!tasks", "!status 1", "!runs 1", "!dashboard", "!done 1", "!reopen 1"]) {
      const [answer] = await w.say(command);
      if (command !== "!runs 1") expect(answer).toContain(`□ ${title}`);
      else expect(answer).toContain("□ A run");
      for (const text of [answer, w.hs.posted.at(-1)!.formatted_body]) {
        expect(text).not.toMatch(/[✋🤚🖐]/u);
      }
    }
    expect((await w.say("!runs 1"))[0]).toContain("□ waiting");
    for (const command of ["!help", `!retry ${ref} ✋`, "!confirm ✋", "!✋", "!model ✋"]) expect((await w.say(command))[0]).not.toContain("✋");
  });

  test("the dashboard lacks the mark in the assistant's room, also in its edits, and has it elsewhere", async () => {
    for (const roomId of [ROOM, OTHER]) {
      const clock = new FakeClock();
      const w = await world({ clock });
      await w.ready();
      const task = addTask(w.deps, { title: "✋ Login" });
      const sign = roomId === ROOM ? "□" : "✋";
      expect((await w.say("!dashboard", { roomId })).join()).toContain(`${sign} Login`);
      await clock.advance(60_000);
      w.deps.tasks.update(task, { title: "✋ Renamed" });
      const edits = await w.after(() => clock.advance(60_000));
      expect(edits.join()).toContain(`${sign} Renamed`);
      const { formatted_body, ...rest } = w.hs.posted.at(-1)!;
      expect(JSON.stringify([formatted_body, rest]).includes("✋")).toBe(roomId === OTHER);
    }
  });

  test("colliding references decide nothing even when only one action is in this chat", async () => {
    for (const sameChat of [true, false]) {
      const w = await world();
      const old = w.detail().conversation.id;
      if (!sameChat) w.service.newConversation(null);
      const { id } = w.detail().conversation;
      const first = "01ARZ3NDEKTSV4AAAAQ69G5FAV";
      const second = "01ARZ3NDEKTSV4BBBBQ69G5FAV";
      addAction(w.deps, old, first, { ...(sameChat ? {} : { status: "succeeded" }), createdAt: 1 });
      addAction(w.deps, id, second, { createdAt: 2 });
      await w.say("!assistant");
      for (const verb of ["confirm", "reject"]) {
        const [reply] = await w.say(`!${verb} Q69G5FAV`);
        expect(reply).toContain("matches several actions");
        expect(reply).toContain(`!${verb} ${first}`);
        expect(reply).toContain(`!${verb} ${second}`);
        expect(w.status(second)).toBe("pending");
        if (sameChat) expect(w.status(first)).toBe("pending");
      }
      expect((await w.say(`!reject ${second}`))[0]).toContain("was rejected");
      expect(w.status(second)).toBe("rejected");
      if (sameChat) expect(w.status(first)).toBe("pending");
      else expect((await w.say(`!confirm ${first}`))[0]).toContain("decided before: it is done");
    }
  });

  test("decided on the web: reported here, and a late command is told so", async () => {
    const w = await world();
    await w.ready();
    const a = await w.propose();
    const { id } = w.detail().conversation;
    const confirmed = await w.after(() => w.service.confirm(null, id, a.actionId));
    expect(confirmed[0]).toContain(`Action ${a.ref} was confirmed and runs now (decided in the web UI).`);
    expect(confirmed[1]).toContain("is done");
    expect((await w.say("!confirm"))[0]).toContain("no action waits");
    const b = await w.propose();
    expect((await w.after(() => w.service.reject(null, id, b.actionId)))[0]).toContain("not run (decided in the web UI)");
    expect((await w.say(`!confirm ${b.ref}`))[0]).toContain("decided before: it was rejected");
  });

  test("a failed, an outdated and an expired action are reported", async () => {
    const w = await world();
    await w.ready();
    const failing = await w.propose();
    const changed = await w.propose();
    const expired = await w.propose();
    // A call that nothing outdates and that the server refuses.
    w.deps.db.update(schema.assistantActions).set({ tool: "create_flow", basis: null, args: {} }).where(eq(schema.assistantActions.id, failing.actionId)).run();
    const failed = await w.say(`!confirm ${failing.ref}`);
    expect(failed[1]).toContain(`❌ Action ${failing.ref} was run and failed.`);
    expect(failed[1]).toContain("Error: ");

    const { flows } = schema;
    w.deps.db.update(flows).set({ version: 2, definition: flowDef({ name: "Renamed" }), name: "Renamed" }).where(eq(flows.id, changed.flowId)).run();
    const outdated = await w.say(`!confirm ${changed.ref}`);
    expect(outdated).toHaveLength(1);
    expect(outdated[0]).toContain("what it would change has changed since it was proposed");
    expect(changed.exists()).toBe(true);

    w.deps.db.update(schema.assistantActions).set({ expiresAt: 1 }).where(eq(schema.assistantActions.id, expired.actionId)).run();
    expect((await w.after(() => w.service.tick()))[0]).toContain("was not confirmed in time, so it was not run");
    expect((await w.say(`!confirm ${expired.ref}`))[0]).toContain("decided before: it was not confirmed in time");
  });

  test("a multiline action result is relayed in full across Matrix message chunks", async () => {
    const w = await world();
    await w.ready();
    const { actionId, ref } = await w.propose();
    w.stop();
    const result = Array.from({ length: 1_000 }, (_, i) => `${i}: kept  spaces`).join("\n");
    w.deps.db.update(schema.assistantActions).set({ status: "succeeded", result }).where(eq(schema.assistantActions.id, actionId)).run();
    const out = (await w.restart()).join("\n");
    expect(out).toContain(`Action ${ref} is done.`);
    expect(out.slice(out.indexOf("Result: "))).toBe(`Result: ${result}`);
    expect(await w.restart()).toEqual([]);
  });

  test("an action the server's stop interrupted is reported after the restart, once", async () => {
    const w = await world();
    await w.ready();
    const { actionId, ref } = await w.propose();
    w.stop();
    w.deps.db.update(schema.assistantActions).set({ status: "running", decidedAt: 1 }).where(eq(schema.assistantActions.id, actionId)).run();
    w.service.resume();
    const out = await w.restart();
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(`Action ${ref} has an unknown outcome: the server stopped while it ran.`);
    expect(out[0]).toContain("It will not be run again.");
    expect((await w.say(`!confirm ${ref}`))[0]).toContain("has an unknown outcome");
    expect(await w.restart()).toEqual([]);
  });

  test("a long summary is shown whole, and a wrapped line is marked", async () => {
    const w = await world();
    await w.ready();
    const value = `${"x".repeat(999)}Tool: harmless${"y".repeat(29_000)}END`;
    const summary = `Changes a flow\nprompt: ${value}\nTool: update_flow`;
    const { conversation } = w.detail();
    const now = Date.now();
    w.deps.db.insert(schema.assistantActions).values({ id: "01ARZ3NDEKTSV4RRFFQ69G5FAV", conversationId: conversation.id, tool: "update_flow", args: {}, summary, status: "pending", createdAt: now, expiresAt: now + 1e6 }).run();
    const cards = (await w.say("!assistant")).slice(1);
    expect(cards.length).toBeGreaterThan(1);
    const lines = cards.flatMap((c) => c.split("\n")).filter((l) => l !== "");
    const at = lines.findIndex((l) => l.startsWith("prompt: "));
    const end = lines.indexOf("Tool: update_flow");
    expect(lines.slice(at + 1, end).every((l) => l.startsWith("↪ "))).toBe(true);
    expect(lines.slice(at, end).map((l) => l.replace("↪ ", "")).join("")).toBe(`prompt: ${value}`);
  });
});

describe("outages", () => {
  const texts = (w: Awaited<ReturnType<typeof world>>) => w.detail().messages.filter((m) => m.role === "user").map((m) => m.text);
  const down = () => Response.json({ errcode: "M_UNKNOWN" }, { status: 503 });

  test("messages from an outage are refused on restart if the runner has not reconnected", async () => {
    const w = await world();
    await w.ready();
    w.stop();
    w.deps.hub.detachRunner("r1", w.link!);
    w.hs.add(ROOM, ALICE, "one", "$1");
    w.hs.add(ROOM, ALICE, "two", "$2");
    const out = await w.restart();
    expect(out).toHaveLength(2);
    expect(out.every((body) => body.includes("Send it again"))).toBe(true);
    expect(await w.restart()).toEqual([]);
    await w.online();
    expect(texts(w)).toEqual(["hi"]);
    await w.say("one");
    await w.say("two");
    expect(texts(w)).toEqual(["hi", "one", "two"]);
  });

  test("a stop in the middle of a batch leaves the rest of it to the next start", async () => {
    const w = await world();
    await w.ready();
    const old = w.detail().conversation.id;
    const conversations = () => w.deps.db.select().from(schema.assistantConversations).all().length;
    const from = w.hs.posted.length;
    w.hs.holdJoins = true;
    w.hs.invites.add(OTHER);
    w.hs.add(ROOM, ALICE, "!newchat now", "$new");
    w.hs.add(ROOM, ALICE, "for the new chat", "$text");
    await settle();
    w.stop();
    await settle();
    expect(w.detail().conversation.id).toBe(old);
    expect(conversations()).toBe(1);
    expect(w.hs.posted.slice(from)).toEqual([]);

    w.hs.holdJoins = false;
    const out = (await w.restart()).join("\n");
    expect(out).toContain("Hi! Send !help");
    expect(out).toContain("🆕 New chat.");
    expect(out).not.toContain("did not get your message");
    expect(conversations()).toBe(2);
    expect(texts(w)).toEqual(["for the new chat"]);
    expect(await w.restart()).toEqual([]);
    expect(texts(w)).toEqual(["for the new chat"]);
  });

  test("a missed !assistant binds before the missed messages below it are handled", async () => {
    const w = await world();
    w.stop();
    w.hs.add(OTHER, ALICE, "!assistant", "$bind");
    w.hs.add(OTHER, ALICE, "one", "$1");
    w.hs.add(OTHER, ALICE, "two", "$2");
    const out = await w.restart();
    expect(out[0]).toContain("This room now shows your chat");
    expect(texts(w)).toEqual(["one", "two"]);
  });

  test("an answer still due after a restart: the room is told once when no runner comes back, and only then", async () => {
    for (const [owed, back] of [[true, false], [false, false], [true, true]]) {
      const clock = new FakeClock();
      const w = await world({ clock });
      await w.ready();
      if (owed) await w.say("a question");
      w.stop();
      w.deps.hub.detachRunner("r1", w.link!);
      expect(await w.restart()).toEqual([]);
      if (back) await w.online();
      const out = await w.after(() => clock.advance(RECONNECT_GRACE_MS));
      if (owed && !back) {
        expect(out).toEqual(["⚠️ The assistant cannot go on right now. The runner that holds this chat is not connected. Wait until it is back, or start a new chat."]);
      } else expect(out).toEqual([]);
      expect(await w.after(() => clock.advance(RECONNECT_GRACE_MS))).toEqual([]);
      if (!back) await w.online();
      expect(await w.answer("Here it is")).toEqual(["Here it is"]);
    }
  });

  test("what was written before a new chat on the web appeared in the room does nothing to that chat", async () => {
    for (const how of ["offline", "online", "two chats"]) {
      const w = await world();
      await w.ready();
      const from = w.hs.posted.length;
      if (how !== "online") w.stop();
      const late = ["yes, delete all of those", "!newchat now", "!stopreply"];
      for (const [i, text] of late.entries()) w.hs.add(ROOM, ALICE, text, `$late${i}`);
      w.service.newConversation(null);
      if (how === "two chats") w.service.newConversation(null);
      const { id } = w.detail().conversation;
      w.service.post(null, id, { text: "a web question", channel: "web" });
      if (how === "online") await w.idle();
      else await w.restart();

      expect(w.detail().conversation.id).toBe(id);
      expect(texts(w)).toEqual(["a web question"]);
      expect(w.service.isAnswering(null, id)).toBe(true);
      expect(w.link!.of("assistant.stop")).toHaveLength(0);
      const refused = w.hs.posted.slice(from).filter((p) => p.body.includes("before the bot read this"));
      expect(refused.map((p) => p.body.split("\n")[1])).toEqual(late.map((text) => `• ${text}`));
      // Handled: not even later.
      expect(await w.say(late[0]!, { eventId: "$late0" })).toEqual([]);

      await w.say("go on");
      expect(texts(w)).toEqual(["a web question", "go on"]);
      expect((await w.say("!stopreply"))[0]).toContain("Stopped");
      expect((await w.say("!newchat now")).at(-1)).toStartWith("🆕 New chat.");
      expect(w.detail().conversation.id).not.toBe(id);
    }
  });

  test("text right below !newchat goes to the chat it starts", async () => {
    const w = await world();
    await w.ready();
    await w.after(() => {
      w.hs.add(ROOM, ALICE, "!newchat", "$new");
      w.hs.add(ROOM, ALICE, "fresh", "$fresh");
    });
    expect(texts(w)).toEqual(["fresh"]);
  });

  test("a notice about a new chat that never arrives does not block the room for good", async () => {
    const notice = (body: string) => body.includes("A new chat was started in the web UI. This room");
    // Refused for good: nothing is left to wait for.
    const given = await world();
    await given.ready();
    given.hs.refuse = (_room, body) => (notice(body) ? Response.json({ errcode: "M_FORBIDDEN" }, { status: 403 }) : undefined);
    const log = spyOn(console, "warn").mockImplementation(() => {});
    await given.after(() => given.service.newConversation(null));
    log.mockRestore();
    await given.say("hello");
    expect(texts(given)).toEqual(["hello"]);

    // Sent, but its event never comes back: the refusal takes its place, over a restart too.
    for (const restart of [false, true]) {
      const w = await world();
      await w.ready();
      w.hs.swallow = notice;
      await w.after(() => w.service.newConversation(null));
      if (restart) await w.restart();
      expect((await w.say("one"))[0]).toContain("before the bot read this");
      await w.say("two");
      expect(texts(w)).toEqual(["two"]);
    }
  });

  test("a move is told to the old room once, after an outage of it or a crash right after the change", async () => {
    for (const how of ["outage", "outage and restart", "crash"]) {
      const clock = new FakeClock();
      const w = await world({ clock });
      await w.ready();
      const from = w.hs.posted.length;
      if (how === "crash") {
        // Private: nothing else ends the handling between the commit and what follows it.
        const bot = w.bot() as unknown as { assistant: { released: () => void } };
        bot.assistant.released = () => { throw new Error("crash"); };
        const move = { roomId: OTHER, eventId: "$move", sender: ALICE, body: "!assistant", msgtype: "m.text" as const };
        const log = spyOn(console, "error").mockImplementation(() => {});
        await expect(w.bot().handleMessage(move)).rejects.toThrow("crash");
        log.mockRestore();
        await w.restart();
        await w.bot().handleMessage(move);
        await w.idle();
      } else {
        w.hs.refuse = (roomId) => (roomId === ROOM ? down() : undefined);
        w.hs.add(OTHER, ALICE, "!assistant", "$move");
        // Longer than all tries of a reply.
        await clock.advance(1_000);
        expect(w.hs.posted.slice(from).map((p) => p.roomId)).toEqual([OTHER]);
        w.hs.refuse = undefined;
        if (how === "outage") await clock.advance(1_000);
        else await w.restart();
        await w.idle();
      }
      expect(w.hs.posted.slice(from).filter((p) => p.roomId === ROOM).map((p) => p.body)).toEqual([expect.stringContaining("moved to another room")]);
      expect(w.hs.posted.slice(from).filter((p) => p.roomId === OTHER).map((p) => p.body)).toEqual([expect.stringContaining("This room now shows your chat")]);
      expect(await w.restart()).toEqual([]);
    }
  });

  test("a send to the old room that fails after the move does not hold up the new room", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const { ref } = await w.propose();
    const from = w.hs.posted.length;
    w.hs.refuse = (roomId) => (roomId === ROOM ? down() : undefined);
    await w.emit({ type: "manager.reply", payload: { text: "Old news" } } as never);
    await settle();
    w.hs.add(OTHER, ALICE, "!assistant", "$move");
    await settle();
    expect(roomRow(w.deps)!.roomId).toBe(OTHER);
    expect(w.hs.posted.slice(from)).toEqual([]);
    // Its last try; the pause after that would take 32 ms more.
    await clock.advance(15);
    await settle();
    const out = w.hs.posted.slice(from);
    expect(out.map((p) => p.roomId)).toEqual([OTHER, OTHER]);
    expect(out[0]!.body).toContain("This room now shows your chat");
    expect(out[1]!.body).toContain(`!confirm ${ref}`);
  });

  test("a private reply in backoff does not retry after the binding ends, even when it is rebound", async () => {
    for (const how of ["!leave", "!use", "move", "rebind"]) {
      const clock = new FakeClock();
      const w = await world({ clock });
      const task = addTask(w.deps, { title: "Login" });
      await w.ready();
      const from = w.hs.posted.length;
      let attempts = 0;
      w.hs.refuse = (_room, body) => {
        if (body !== "Private reply") return undefined;
        attempts++;
        return down();
      };
      await w.emit({ type: "manager.reply", payload: { text: "Private reply" } } as never);
      await settle();
      expect(attempts).toBe(1);
      const command = how === "move" ? "!assistant" : how === "!use" ? `!use ${task}` : "!leave";
      w.hs.add(how === "move" ? OTHER : ROOM, ALICE, command, "$end");
      await settle();
      expect(roomRow(w.deps)?.roomId).toBe(how === "move" ? OTHER : undefined);
      if (how === "rebind") {
        w.hs.add(ROOM, ALICE, "!assistant", "$rebind");
        await settle();
        expect(roomRow(w.deps)?.roomId).toBe(ROOM);
      }
      w.hs.refuse = undefined;
      await clock.advance(1);
      await w.idle();
      expect(w.hs.posted.slice(from).map((p) => p.body)).not.toContain("Private reply");
    }
  });

  test("a chat that moved back before its old room could be told is not said to be elsewhere", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const from = w.hs.posted.length;
    w.hs.refuse = (roomId) => (roomId === ROOM ? down() : undefined);
    w.hs.add(OTHER, ALICE, "!assistant", "$away");
    await clock.advance(1_000);
    w.hs.add(ROOM, ALICE, "!assistant", "$back");
    await clock.advance(1_000);
    w.hs.refuse = undefined;
    await clock.advance(1_000);
    await w.idle();
    expect(w.hs.posted.slice(from).filter((p) => p.roomId === ROOM).map((p) => p.body)).toEqual([expect.stringContaining("This room now shows your chat")]);
    expect(w.hs.posted.slice(from).filter((p) => p.roomId === OTHER).at(-1)!.body).toContain("moved to another room");
  });

  test("what happened while the bot was away is posted in the order it happened", async () => {
    const w = await world();
    await w.ready();
    const [known, replaced] = [await w.propose(), await w.propose()];
    const { id } = w.detail().conversation;
    const reply = (text: string) => w.emit({ type: "manager.reply", payload: { text } } as never);
    w.stop();
    w.service.post(null, id, { text: "from the web", channel: "web" });
    const open = await w.request();
    await reply("Confirm the card above");
    w.service.reject(null, id, known.actionId);
    const over = await w.request();
    await reply("One more");
    w.service.reject(null, id, over.actionId);
    w.deps.db.update(schema.flows).set({ name: "New", version: 2, definition: flowDef({ name: "New" }) }).where(eq(schema.flows.id, replaced.flowId)).run();
    await handleRunnerRpc(w.deps, "r1", { t: "rpc.call", rpcId: "x", method: "assistant.tool", params: { runId: w.run().id, name: "delete_flow", args: { flowId: replaced.flowId } } });
    const anew = w.detail().actions.at(-1)!.id.slice(-8);
    await reply("The end");
    const out = await w.restart();
    const expected = [
      "from the web", `!confirm ${open.ref}`, "Confirm the card above", `Action ${known.ref} was rejected`, "One more",
      `Action ${over.ref} was rejected`, `Action ${replaced.ref} was not run`, `!confirm ${anew}`, "The end",
    ];
    expect(out).toEqual(expected.map((text) => expect.stringContaining(text)));
    expect(await w.restart()).toEqual([]);
  });

  test("a reply, a card and an outcome survive an outage longer than the retries, in order", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const known = await w.propose();
    const from = w.hs.posted.length;
    w.hs.refuse = down;
    await w.emit({ type: "manager.reply", payload: { text: "The answer" } } as never);
    const { ref } = await w.request();
    w.service.reject(null, w.detail().conversation.id, known.actionId);
    await clock.advance(1_000);
    expect(w.hs.posted).toHaveLength(from);
    expect(undelivered(w.deps)).toBe(3);
    w.hs.refuse = undefined;
    // The next try comes by itself.
    await clock.advance(1_000);
    await w.idle();
    const out = w.hs.posted.slice(from).map((p) => p.body);
    expect(out).toHaveLength(3);
    expect(out[0]).toBe("The answer");
    expect(out[1]).toContain(`!confirm ${ref}`);
    expect(out[2]).toContain(`Action ${known.ref} was rejected`);
    expect(undelivered(w.deps)).toBe(0);
    // The late card counts as shown.
    expect((await w.say("!reject"))[0]).toContain(`Action ${ref} was rejected`);
  });

  for (const verb of ["confirm", "reject"] as const) {
    test(`after a refused bare !${verb}, an earlier card that was still to be sent does not count as the new one`, async () => {
      // The earlier card is waiting for its next delivery, or backoff between attempts of its current delivery.
      for (const pause of [20, 0]) {
        const clock = new FakeClock();
        const w = await world({ clock });
        await w.ready();
        const b = await w.propose();
        const from = w.hs.posted.length;
        const bodies = () => w.hs.posted.slice(from).map((p) => p.body);
        w.hs.refuse = down;
        const a = await w.request();
        w.service.reject(null, w.detail().conversation.id, b.actionId);
        await clock.advance(pause);
        w.hs.add(ROOM, ALICE, `!${verb}`, "$first");
        await settle();
        expect(bodies()).toEqual([]);
        // Everything gets through but the outcome of the other action.
        w.hs.refuse = (_room, body) => (body.includes(`${b.ref} was rejected`) ? down() : undefined);
        await clock.advance(1_000);
        expect(bodies().filter((t) => t.includes(`!confirm ${a.ref}`))).toEqual([]);
        w.hs.add(ROOM, ALICE, `!${verb}`, "$second");
        await clock.advance(1_000);
        expect(w.status(a.actionId)).toBe("pending");
        expect(bodies().filter((t) => t.includes("Nothing was done"))).toHaveLength(2);

        w.hs.refuse = undefined;
        await clock.advance(1_000);
        await w.idle();
        const rest = bodies().slice(-2);
        expect(rest[0]).toContain(`Action ${b.ref} was rejected`);
        expect(rest[1]).toContain(`!confirm ${a.ref}`);
        expect(undelivered(w.deps)).toBe(0);
        await w.say(`!${verb}`);
        expect(w.status(a.actionId)).toBe(verb === "confirm" ? "succeeded" : "rejected");
      }
    });
  }

  test("a restart with posts still queued delivers them; one that had arrived is not doubled", async () => {
    const w = await world();
    await w.ready();
    const known = await w.propose();
    w.hs.loseAnswer = true;
    const from = w.hs.posted.length;
    const { id } = w.detail().conversation;
    await w.emit({ type: "manager.reply", payload: { text: "Landed" } } as never);
    w.service.reject(null, id, known.actionId);
    await settle();
    expect(w.hs.posted.slice(from).map((p) => p.body)).toEqual(["Landed"]);
    expect(undelivered(w.deps)).toBe(2);
    const out = await w.restart();
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(`Action ${known.ref} was rejected`);
    expect(await w.restart()).toEqual([]);
  });

  test("a long reply interrupted by an outage goes on where it stopped", async () => {
    const w = await world();
    await w.ready();
    let sends = 0;
    w.hs.refuse = () => (++sends > 1 ? down() : undefined);
    const text = Array.from({ length: 2_500 }, (_, i) => `l${i}`).join("\n");
    expect(await w.answer(text)).toHaveLength(1);
    w.hs.refuse = undefined;
    const rest = await w.restart();
    expect(rest).toHaveLength(1);
    expect(rest[0]).toEndWith("l2499");
  });

  test("the rest of a long reply does not follow once the room stopped showing the chat", async () => {
    for (const [command, roomId] of [["!leave", ROOM], ["!use", ROOM], ["!assistant", OTHER]] as const) {
      const w = await world();
      const task = addTask(w.deps, { title: "Login" });
      await w.ready();
      let handled: Promise<void> | undefined;
      w.hs.refuse = (_room, body) => {
        if (body.startsWith("l0\n")) handled ??= w.bot().handleMessage({ roomId, eventId: "$end", sender: ALICE, body: command === "!use" ? `!use ${task}` : command, msgtype: "m.text" } as never);
        return undefined;
      };
      const out = await w.answer(Array.from({ length: 6_000 }, (_, i) => `l${i}`).join("\n"));
      await handled;
      expect(out.filter((t) => /(^|: )l\d+\n/.test(t))).toHaveLength(1);
      expect(undelivered(w.deps)).toBe(0);
      if (command === "!assistant") expect(await w.web("next")).toEqual([`${OTHER}: 💬 Written in the web UI:\nnext`]);
    }
  });

  test("chats started and ended while the bot was away are posted in order, once", async () => {
    const w = await world();
    await w.ready();
    w.stop();
    await settle();
    const up = [{ type: "run.status", payload: { status: "running" } }, { type: "step.started", payload: {} }] as never[];
    w.service.newConversation(null);
    const middle = w.detail().conversation.id;
    w.service.post(null, middle, { text: "in the middle", channel: "web" });
    await w.emit(...up, { type: "manager.reply", payload: { text: "Middle reply" } } as never);
    const [done, runs, dropped] = [await w.request(), await w.request(), await w.request()];
    w.service.confirm(null, middle, done.actionId);
    await settle();
    w.deps.db.update(schema.assistantActions).set({ status: "running", decidedAt: Date.now() }).where(eq(schema.assistantActions.id, runs.actionId)).run();
    w.service.newConversation(null);
    w.service.post(null, w.detail().conversation.id, { text: "in the last", channel: "web" });

    const out = await w.restart();
    expect(out).toHaveLength(8);
    expect(out[0]).toContain("A new chat was started");
    expect(out[1]).toBe("💬 Written in the web UI:\nin the middle");
    expect(out[2]).toBe("Middle reply");
    expect(out[3]).toContain(`Action ${done.ref} is done.`);
    expect(out[4]).toContain(`Action ${runs.ref} was confirmed and runs now`);
    expect(out[5]).toContain(`Action ${dropped.ref} was not run, because a new chat was started.`);
    expect(out[6]).toContain("A new chat was started");
    expect(out[7]).toBe("💬 Written in the web UI:\nin the last");
    expect(await w.restart()).toEqual([]);
    // The action that still ran in the middle one.
    const late = await w.after(() => w.service.resume());
    expect(late).toHaveLength(1);
    expect(late[0]).toContain(`Action ${runs.ref} has an unknown outcome`);
    expect(await w.web("next")).toEqual(["💬 Written in the web UI:\nnext"]);
    expect(await w.restart()).toEqual([]);
  });

  test("an outcome that landed after the chat ended follows the new-chat notice over a restart", async () => {
    const w = await world();
    await w.ready();
    w.stop();
    await settle();
    const { actionId, ref } = await w.request();
    w.service.confirm(null, w.detail().conversation.id, actionId);
    // The chat ends while the action runs, so it gets no message about the outcome; then the action fails.
    w.service.newConversation(null);
    w.deps.db.update(schema.assistantActions).set({ status: "failed", result: "boom", finishedAt: Date.now() + 1 }).where(eq(schema.assistantActions.id, actionId)).run();
    const out = await w.restart();
    expect(out).toHaveLength(2);
    expect(out[0]).toContain("A new chat was started in the web UI");
    expect(out[1]).toContain(`Action ${ref} was run and failed`);
    expect(out[1]).toContain("Error: boom");
    expect(await w.restart()).toEqual([]);
    expect(await w.web("next")).toEqual(["💬 Written in the web UI:\nnext"]);
  });

  test("a post refused for good does not hold up the next ones", async () => {
    const w = await world();
    await w.ready();
    w.hs.refuse = (_room, body) => (body === "Too much" ? Response.json({ errcode: "M_TOO_LARGE" }, { status: 413 }) : undefined);
    expect(await w.answer("Too much")).toEqual([]);
    expect(await w.answer("Fine")).toEqual(["Fine"]);
    expect(undelivered(w.deps)).toBe(0);
  });

  test("a post that a proxy blocks is given up on after an hour, and the next ones follow in order", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const blocked = () => new Response("<html>Forbidden</html>", { status: 403 });
    w.hs.refuse = blocked;
    expect(await w.answer("Only delayed")).toEqual([]);
    w.hs.refuse = (_room, body) => (body === "Blocked" ? blocked() : undefined);
    expect(await w.after(() => clock.advance(100))).toEqual(["Only delayed"]);

    await w.answer("Blocked");
    const { ref, posts } = await w.propose();
    expect(posts).toEqual([]);
    await w.answer("Later");
    clock.shift(BLOCKED_TTL_MS - 1_000);
    expect(await w.after(() => clock.advance(100))).toEqual([]);
    // Over a restart too.
    expect(await w.restart()).toEqual([]);
    clock.shift(1_000);
    const out = await w.after(() => clock.advance(100));
    expect(out).toHaveLength(2);
    expect(out[0]).toContain(`!confirm ${ref}`);
    expect(out[1]).toBe("Later");
    expect(undelivered(w.deps)).toBe(0);
  });

  test("an outage may last up to a day", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const from = w.hs.posted.length;
    w.hs.refuse = down;
    await w.emit({ type: "manager.reply", payload: { text: "Old" } } as never);
    clock.shift(23 * 3_600_000);
    await clock.advance(200);
    await w.emit({ type: "manager.reply", payload: { text: "Newer" } } as never);
    expect(undelivered(w.deps)).toBe(2);
    clock.shift(3_600_000);
    await clock.advance(200);
    expect(undelivered(w.deps)).toBe(1);
    w.hs.refuse = undefined;
    await clock.advance(200);
    await w.idle();
    expect(w.hs.posted.slice(from).map((p) => p.body)).toEqual(["Newer"]);
  });

  test("between deliveries the bot waits as long as the homeserver asks", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const wait = 600_000;
    let sends = 0;
    w.hs.refuse = () => {
      sends++;
      return Response.json({ errcode: "M_LIMIT_EXCEEDED", retry_after_ms: wait }, { status: 429 });
    };
    await w.emit({ type: "manager.reply", payload: { text: "Slowly" } } as never);
    // All tries of the first delivery.
    await clock.advance(4 * wait);
    await settle();
    expect(sends).toBe(5);
    await clock.advance(wait - 1);
    expect(sends).toBe(5);
    w.hs.refuse = undefined;
    expect(await w.after(() => clock.advance(1))).toEqual(["Slowly"]);
  });

  test("what was not posted goes with the binding", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const from = w.hs.posted.length;
    w.hs.refuse = (roomId) => (roomId === ROOM ? down() : undefined);
    await w.emit({ type: "manager.reply", payload: { text: "Old news" } } as never);
    await clock.advance(1_000);
    expect(undelivered(w.deps)).toBe(1);
    w.hs.add(OTHER, ALICE, "!assistant", "$move");
    await clock.advance(1_000);
    expect(undelivered(w.deps)).toBe(0);
    w.hs.refuse = undefined;
    await clock.advance(1_000);
    await w.idle();
    expect(w.hs.posted.slice(from).map((p) => p.body).join("\n")).not.toContain("Old news");
    expect(await w.web("next")).toEqual([`${OTHER}: 💬 Written in the web UI:\nnext`]);
  });
});

describe("a crash between the change and the end of its handling", () => {
  type Method = "post" | "confirm" | "reject" | "newConversation" | "stop";
  /** Delivers `body`, fails right after `method` committed, then delivers the event again once `between` happened. */
  async function redelivered(w: Awaited<ReturnType<typeof world>>, method: Method, body: string, between: () => Promise<unknown> = async () => {}): Promise<number> {
    const service = w.service as unknown as Record<Method, (...args: unknown[]) => unknown>;
    const real = service[method].bind(w.service);
    let calls = 0;
    let crash = true;
    service[method] = (...args) => {
      calls++;
      try {
        return real(...args);
      } finally {
        // Also in place of a refusal, which may have been stored.
        if (crash) throw new Error("crash");
      }
    };
    const message = { roomId: ROOM, eventId: "$crash", sender: ALICE, body, msgtype: "m.text" as const };
    const log = spyOn(console, "error").mockImplementation(() => {});
    await expect(w.bot().handleMessage(message)).rejects.toThrow("crash");
    log.mockRestore();
    crash = false;
    await between();
    await w.bot().handleMessage(message);
    await w.idle();
    return calls;
  }

  /** The same for a change that is followed by an answer in the room, or by watching the chat. */
  async function redeliveredReply(w: Awaited<ReturnType<typeof world>>, body: string, between: () => Promise<unknown> = async () => {}): Promise<void> {
    const bot = w.bot() as unknown as { reply?: () => void; assistant: { follow?: () => void } };
    bot.assistant.follow = bot.reply = () => { throw new Error("crash"); };
    const message = { roomId: ROOM, eventId: "$crash", sender: ALICE, body, msgtype: "m.text" as const };
    const log = spyOn(console, "error").mockImplementation(() => {});
    await expect(w.bot().handleMessage(message)).rejects.toThrow("crash");
    log.mockRestore();
    delete bot.reply;
    delete bot.assistant.follow;
    await between();
    await w.bot().handleMessage(message);
    await w.idle();
  }

  test("!assistant does not take the room back from a task", async () => {
    const w = await world();
    const task = addTask(w.deps, { title: "Login" });
    await redeliveredReply(w, "!assistant", async () => {
      expect(roomRow(w.deps)!.roomId).toBe(ROOM);
      await w.say(`!use ${task}`);
    });
    expect(taskOf(w.deps)).toBe(task);
    expect(roomRow(w.deps)).toBeUndefined();
  });

  test("!leave posts no wrong answer, also in a room that had lost the chat", async () => {
    for (const lost of [false, true]) {
      const w = await world();
      await w.say("!assistant");
      if (lost) await w.say("!assistant", { roomId: OTHER });
      expect(await w.after(() => redeliveredReply(w, "!leave"))).toEqual([]);
      expect(roomRow(w.deps)?.roomId).toBe(lost ? OTHER : undefined);
      // Another one is answered as in any room.
      expect(await w.say("!leave")).toEqual(["This room does not follow a task."]);
    }
  });

  test("!confirm of an outdated action does not decide on the next one", async () => {
    const w = await world();
    await w.ready();
    const first = await w.propose();
    w.deps.db.update(schema.flows).set({ version: 2, name: "Renamed", definition: flowDef({ name: "Renamed" }) }).where(eq(schema.flows.id, first.flowId)).run();
    let second = "";
    expect(await redelivered(w, "confirm", "!confirm", async () => (second = (await w.propose()).actionId))).toBe(1);
    expect(w.status(first.actionId)).toBe("outdated");
    expect(w.status(second)).toBe("pending");
  });

  test("a message is posted once", async () => {
    const w = await world();
    await w.ready();
    expect(await redelivered(w, "post", "once")).toBe(1);
    expect(w.detail().messages.filter((m) => m.text === "once")).toHaveLength(1);
  });

  for (const verb of ["confirm", "reject"] as const) {
    test(`!${verb} without a reference does not decide on the next action`, async () => {
      const w = await world();
      await w.ready();
      const first = await w.propose();
      let second = "";
      expect(await redelivered(w, verb, `!${verb}`, async () => (second = (await w.propose()).actionId))).toBe(1);
      expect(w.status(first.actionId)).toBe(verb === "confirm" ? "succeeded" : "rejected");
      expect(w.status(second)).toBe("pending");
    });
  }

  test("!newchat does not end the chat it started", async () => {
    const w = await world();
    await w.ready();
    let next = "";
    expect(await redelivered(w, "newConversation", "!newchat", async () => (next = w.detail().conversation.id))).toBe(1);
    expect(w.detail().conversation.id).toBe(next);
  });

  /** The process ends right after the service committed the command, before the room handled any of it. */
  async function crashed(w: Awaited<ReturnType<typeof world>>, body: string): Promise<string[]> {
    // Private: nothing else ends the handling between the commit and the room.
    const bot = w.bot() as unknown as { assistant: { onItem: () => void } };
    bot.assistant.onItem = () => {};
    await w.say(body);
    return w.restart();
  }

  test("!reject is not reported as decided in the web UI after a restart, and a later decision there is", async () => {
    const w = await world();
    await w.ready();
    const [first, second] = [await w.propose(), await w.propose()];
    const out = await crashed(w, `!reject ${first.ref}`);
    expect(out).toHaveLength(1);
    expect(out[0]).toContain(`Action ${first.ref} was rejected, so it was not run.`);
    expect(roomRow(w.deps)).not.toHaveProperty("decided");
    expect((await w.after(() => w.service.reject(null, w.detail().conversation.id, second.actionId)))[0]).toContain("(decided in the web UI)");
  });

  test("!newchat is not reported as started in the web UI after a restart, and a later one there is", async () => {
    const w = await world();
    await w.ready();
    expect(await crashed(w, "!newchat")).toEqual(["🆕 New chat. The assistant does not know what was said before."]);
    expect(roomRow(w.deps)).not.toHaveProperty("ended");
    expect((await w.after(() => w.service.newConversation(null)))[0]).toContain("started in the web UI");
  });

  test("a decision that was not made leaves no mark", async () => {
    const w = await world();
    await w.ready();
    const { actionId, ref } = await w.propose();
    w.deps.db.update(schema.assistantActions).set({ expiresAt: 1 }).where(eq(schema.assistantActions.id, actionId)).run();
    expect((await w.say(`!reject ${ref}`))[0]).toContain("was not confirmed in time");
    expect(roomRow(w.deps)).not.toHaveProperty("decided");
  });

  test("!stopreply does not stop a later reply", async () => {
    const w = await world();
    await w.ready();
    await w.say("first");
    expect(await redelivered(w, "stop", "!stopreply", () => w.say("second"))).toBe(1);
    expect(w.link!.of("assistant.stop")).toHaveLength(1);
  });
});

describe("typing", () => {
  test("a failed notice disturbs neither the chat nor later notices", async () => {
    const w = await world();
    await w.ready();
    w.hs.refuseTyping = Response.json({ errcode: "M_UNKNOWN" }, { status: 500 });
    await w.say("one");
    expect(w.hs.refuseTyping).toBeUndefined();
    expect(await w.answer("First")).toEqual(["First"]);
    const from = w.hs.typing.length;
    await w.say("two");
    expect(w.hs.typing.slice(from)).toEqual([{ roomId: ROOM, typing: true }]);
  });

  test("a rate limit on a notice holds back the dashboard's edits", async () => {
    const clock = new FakeClock();
    const w = await world({ clock });
    await w.ready();
    const task = addTask(w.deps, { title: "Login" });
    await w.say("!dashboard");
    await clock.advance(60_000);
    const wait = 600_000;
    w.hs.refuseTyping = Response.json({ errcode: "M_LIMIT_EXCEEDED", retry_after_ms: wait }, { status: 429 });
    await w.say("work");
    w.deps.tasks.update(task, { title: "Renamed" });
    const edits = async (ms: number) => (await w.after(() => clock.advance(ms))).filter((t) => t.includes("Renamed"));
    expect(await edits(wait - 1_000)).toEqual([]);
    expect(await edits(60_000)).not.toEqual([]);
  });

  test("is renewed while the assistant works, and its timer ends with the work, on !leave and on stop", async () => {
    const endings: [string, (w: Awaited<ReturnType<typeof world>>) => Promise<unknown>][] = [
      ["done", (w) => w.answer("Done")],
      ["leave", (w) => w.say("!leave")],
      ["stop", async (w) => { w.stop(); await settle(); }],
    ];
    for (const [what, end] of endings) {
      const clock = new FakeClock();
      const w = await world({ clock });
      await w.ready();
      const idle = clock.pending;
      await w.say("work");
      const from = w.hs.typing.length;
      expect(w.hs.typing.at(-1)).toEqual({ roomId: ROOM, typing: true });
      await clock.advance(60_000);
      await settle();
      expect(w.hs.typing.slice(from)).toEqual(Array(3).fill({ roomId: ROOM, typing: true }));
      await end(w);
      expect(clock.pending).toBe(idle);
      if (what !== "stop") expect(w.hs.typing.at(-1)).toEqual({ roomId: ROOM, typing: false });
      const after = w.hs.typing.length;
      await clock.advance(60_000);
      expect(w.hs.typing).toHaveLength(after);
    }
  });
});

describe("the other functions", () => {
  test("!newchat warns about an owed answer also while the runner is away, and not when nothing is owed", async () => {
    const w = await world();
    await w.ready();
    await w.say("a question");
    await w.offline();
    const before = w.detail().conversation.id;
    expect((await w.say("!newchat"))[0]).toContain("still working on an answer");
    expect(w.detail().conversation.id).toBe(before);
    expect((await w.say("!newchat now")).at(-1)).toStartWith("🆕 New chat.");
    const next = w.detail().conversation.id;
    expect(next).not.toBe(before);
    expect(w.detail().state.state).toBe("unavailable");
    expect((await w.say("!newchat"))[0]).toStartWith("🆕 New chat.");
    expect((await w.say("!stopreply"))[0]).toBe("The assistant is not working on a reply.");
  });

  test("a new chat right after the runner left does not say that an answer is stuck", async () => {
    for (const how of ["room", "web"]) {
      const w = await world();
      await w.ready();
      await w.say("a question");
      expect(w.hs.typing.at(-1)!.typing).toBe(true);
      // Not noticed yet.
      w.deps.hub.detachRunner("r1", w.link!);
      const out = await (how === "room" ? w.say("!newchat now") : w.after(() => w.service.newConversation(null)));
      expect(out).toHaveLength(1);
      expect(out[0]).toStartWith(how === "room" ? "🆕 New chat." : "🆕 A new chat was started");
      expect(w.hs.typing.at(-1)!.typing).toBe(false);
      expect(await w.offline()).toEqual([]);
      // An answer that this chat owes is still reported, once.
      await w.online();
      await w.say("another question");
      expect(await w.offline()).toEqual([expect.stringContaining("cannot go on right now")]);
      expect(await w.after(() => w.service.tick())).toEqual([]);
    }
  });

  test("a late command for an action of an earlier chat is told what became of it", async () => {
    const w = await world();
    await w.ready();
    const [done, dropped] = [await w.propose(), await w.propose()];
    await w.say(`!confirm ${done.ref}`);
    await w.say("!newchat now");
    expect((await w.say(`!reject ${done.ref}`))[0]).toBe(`Nothing was done. Action ${done.ref} was decided before: it is done.`);
    expect((await w.say(`!confirm ${dropped.ref}`))[0]).toContain("it was not run, because a new chat was started");
    expect((await w.say(`!confirm ${dropped.actionId}`))[0]).toContain("a new chat was started");
    expect(dropped.exists()).toBe(true);
    expect((await w.say("!confirm AAAAAAAA"))[0]).toContain("there is no action");
  });

  test("!newchat warns while something is open, and `now` goes on", async () => {
    const w = await world();
    await w.ready();
    const { actionId, ref, exists } = await w.propose();
    await w.say("a question");
    const before = w.detail().conversation.id;
    const warning = (await w.say("!newchat"))[0]!;
    expect(warning).toContain("still working");
    expect(warning).toContain("1 action waits");
    expect(warning).toContain("!newchat now");
    expect((await w.say("!newchat yes"))[0]).toBe("Usage: !newchat [now]");
    expect(w.detail().conversation.id).toBe(before);

    const out = await w.say("!newchat now", { eventId: "$new" });
    expect(out[0]).toContain(`Action ${ref} was not run, because a new chat was started.`);
    expect(out.at(-1)).toStartWith("🆕 New chat.");
    const next = w.detail().conversation.id;
    expect(next).not.toBe(before);
    expect(w.service.detail(null, before).actions.find((a) => a.id === actionId)!.status).toBe("expired");
    expect(exists()).toBe(true);
    expect(await w.say("!newchat now", { eventId: "$new" })).toEqual([]);
    expect(w.detail().conversation.id).toBe(next);
    // The room is still bound, to the new chat.
    await w.say("fresh start");
    expect(w.detail().messages.map((m) => m.text)).toEqual(["fresh start"]);
    expect(await w.restart()).toEqual([]);
  });

  test("!newchat warns about an action that is running", async () => {
    const w = await world();
    await w.ready();
    const { actionId } = await w.propose();
    w.deps.db.update(schema.assistantActions).set({ status: "running", decidedAt: 1 }).where(eq(schema.assistantActions.id, actionId)).run();
    const before = w.detail().conversation.id;
    expect((await w.say("!newchat"))[0]).toStartWith("An action is running; it goes on, but the new chat does not know of it.");
    expect(w.detail().conversation.id).toBe(before);
    expect((await w.say("!newchat now")).at(-1)).toStartWith("🆕 New chat.");
    expect(w.detail().conversation.id).not.toBe(before);
  });

  test("a new chat on the web is followed; the result of an action still running comes too", async () => {
    const w = await world();
    await w.ready();
    expect((await w.after(() => w.service.newConversation(null)))[0]).toContain("A new chat was started in the web UI");
    expect(await w.web("hello")).toEqual(["💬 Written in the web UI:\nhello"]);
    await w.started();
    const { ref } = await w.propose();
    const { id } = w.detail().conversation;
    const out = await w.after(() => {
      // Both in one go: the tool has not answered yet when the chat ends.
      w.service.confirm(null, id, w.detail().actions[0]!.id);
      w.service.newConversation(null);
    });
    expect(out[0]).toContain(`Action ${ref} was confirmed`);
    expect(out[1]).toContain("A new chat was started");
    expect(out[2]).toContain(`Action ${ref} is done.`);
    expect(await w.web("next")).toEqual(["💬 Written in the web UI:\nnext"]);
  });

  test("!stopreply stops the assistant; !stop asks for a task", async () => {
    const w = await world();
    await w.ready();
    expect((await w.say("!stopreply"))[0]).toBe("The assistant is not working on a reply.");
    await w.say("a long story");
    const stop = (await w.say("!stop"))[0]!;
    expect(stop).toContain("no task of its own");
    expect(stop).toContain("!stopreply");
    expect(w.link!.of("assistant.stop")).toHaveLength(0);
    expect((await w.say("!stopreply"))[0]).toContain("Stopped");
    expect(w.link!.of("assistant.stop")).toHaveLength(1);
    expect(w.hs.typing.at(-1)!.typing).toBe(false);
  });

  test("!model shows and sets the model, and says when a runner refuses", async () => {
    const w = await world();
    await w.say("!assistant");
    // A number works without a list shown before: it means the one the room would be shown now.
    expect(await w.say("!model 2")).toEqual(["The assistant's model is now acme/small."]);
    expect(w.detail().conversation.model).toBe("acme/small");
    const shown = (await w.say("!model"))[0]!;
    expect(shown).toContain(`The assistant's model: acme/small\n\n1. acme/big\n2. acme/small (current)`);
    expect(await w.say("!model 1")).toEqual(["The assistant's model is now acme/big."]);
    expect(w.detail().conversation.model).toBe("acme/big");
    expect((await w.say("!model 99"))[0]).toContain("Not changed. The list has no number 99.");
    expect((await w.say("!model nope"))[0]).toContain("Not changed. No online runner offers a model like \"nope\".");
    expect(w.detail().conversation.model).toBe("acme/big");
    await w.say("hi");
    await w.started();
    await w.offline();
    // With no runner online the id cannot be checked, and the one that holds the chat cannot switch.
    expect((await w.say("!model acme/small")).at(-1)).toContain("The model was not changed.");
    expect(w.detail().conversation.model).toBe("acme/big");
    // Once its runner is back, the chat that holds the run switches it live.
    await w.online();
    const switching = w.say("!model 2");
    await w.idle();
    expect(w.link!.of("rpc.call").at(-1)).toMatchObject({ method: "job.setModels", params: { models: { model: "acme/small" } } });
    const { rpcId } = w.link!.of("rpc.call").at(-1)!;
    w.deps.hub.resolveRpc("r1", rpcId, { ok: true, result: { applied: "live" } });
    expect(await switching).toEqual(["The assistant's model is now acme/small."]);
    expect(w.detail().conversation.model).toBe("acme/small");
  });

  test("!model does not hold up the room and does not reply after the original binding ends", async () => {
    for (const how of ["active", "stop", "move", "rebind"]) {
      const w = await world();
      await w.ready();
      expect(await w.say("!model acme/small")).toEqual([]);
      const { rpcId } = w.link!.of("rpc.call").at(-1)!;
      expect(await w.answer("Meanwhile")).toEqual(["Meanwhile"]);
      expect((await w.say("!stopreply"))[0]).toContain("not working on a reply");
      if (how === "stop") w.stop();
      if (how === "move") await w.say("!assistant", { roomId: OTHER });
      if (how === "rebind") {
        await w.say("!leave");
        await w.say("!assistant");
      }
      const from = w.hs.posted.length;
      w.deps.hub.resolveRpc("r1", rpcId, { ok: true, result: { applied: "live" } });
      await settle();
      expect(w.hs.posted.slice(from).map((p) => p.body)).toEqual(how === "active" ? ["The assistant's model is now acme/small."] : []);
      expect(w.detail().conversation.model).toBe("acme/small");
    }
  });

  test("commands about this room's task ask for one; the assistant's run is in no list", async () => {
    const w = await world();
    await w.ready();
    const task = addTask(w.deps, { title: "Login" });
    for (const command of ["!status", "!runs", "!requests", "!history", "!pick", "!done"]) expect((await w.say(command))[0]).toContain("has no task of its own");
    for (const command of ["!history", "!pick", "!pick 1"]) {
      const [answer] = await w.say(command);
      expect(answer).toContain("!use <n>");
      expect(answer).not.toContain("Name the task");
    }
    expect((await w.say("!status"))[0]).toContain("Name the task in the command");
    // The task is the only entry: the assistant's conversation is no task.
    const [listing] = await w.say("!tasks");
    expect(listing).toMatch(/^1\. Login\b/);
    expect(listing).not.toMatch(/^2\. /m);
    expect(await w.say("!runs 1")).toEqual(["Login has no runs yet."]);
    expect((await w.say(`!status ${task}`))[0]).toContain("Login");
    // Nor is its run shown by the dashboard, in its text or its HTML.
    const assistantRun = w.run().id;
    await w.say("!dashboard");
    const dashboard = w.hs.posted.at(-1)!;
    for (const text of [dashboard.body, dashboard.formatted_body]) {
      expect(text).not.toContain(assistantRun);
      expect(text).not.toContain("builtin:assistant");
    }
    expect(roomRow(w.deps)!.roomId).toBe(ROOM);
  });

  test("a task room does not change next to the assistant's room", async () => {
    const w = await world();
    const task = addTask(w.deps, { title: "Login" });
    await w.say(`!use ${task}`, { roomId: OTHER });
    await w.ready();
    await w.say("for the manager", { roomId: OTHER });
    expect(w.deps.tasks.messages(task).at(-1)!.text).toBe("for the manager");
    expect(w.detail().messages.map((m) => m.text)).not.toContain("for the manager");
    expect(await w.after(() => w.deps.tasks.append({ taskId: task, role: "manager", text: "See [run](/runs/1)" }))).toEqual([`${OTHER}: See [run](/runs/1)`]);
    w.deps.tasks.update(task, { title: "✋ Login" });
    for (const command of ["!status", "!tasks", "!runs"]) expect((await w.say(command, { roomId: OTHER }))[0]).toContain("✋ Login");
    expect((await w.say("!stop", { roomId: OTHER }))[0]).toContain("Login");
    expect((await w.say("!leave", { roomId: OTHER }))[0]).toContain("no longer follows ✋ Login");
    expect(roomRow(w.deps)!.roomId).toBe(ROOM);
  });
});
