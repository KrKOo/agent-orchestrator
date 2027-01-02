import { describe, expect, test } from "bun:test";
import { MatrixClient, MatrixError, reconnectDelayMs } from "../src/matrix-client";

const HS = "https://hs.test";
/** Distinctive enough that finding it in a message proves a leak. */
const TOKEN = "syt_secret_123";

interface Call {
  url: URL;
  init: RequestInit;
}

/** Fake fetch: records every call and answers from `responses` in order; honours an aborted signal like fetch does. */
function fakeFetch(responses: (() => Response)[]): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fn = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    calls.push({ url: new URL(String(input)), init });
    if (init.signal?.aborted) throw new DOMException("The operation was aborted.", "AbortError");
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return next();
  };
  return { fetch: fn as typeof fetch, calls };
}

const json = (body: unknown, status = 200, headers?: Record<string, string>) => () => Response.json(body, { status, headers });

function client(responses: (() => Response)[], userId?: string) {
  const f = fakeFetch(responses);
  const c = new MatrixClient({ homeserverUrl: HS, accessToken: TOKEN, fetch: f.fetch, ...(userId ? { userId } : {}) });
  return { c, calls: f.calls };
}

/** A fetch that never answers; it rejects (like fetch) once `init.signal` aborts. */
const hangingFetch = (async (_input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
  const { promise, reject } = Promise.withResolvers<Response>();
  const signal = init.signal!;
  if (signal.aborted) reject(signal.reason);
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  return promise;
}) as typeof fetch;

async function failure(p: Promise<unknown>): Promise<MatrixError> {
  const err = await p.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(MatrixError);
  return err as MatrixError;
}

function body(call: Call): Record<string, unknown> {
  return JSON.parse(String(call.init.body));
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

describe("MatrixClient", () => {
  test("whoami sends the bearer token and returns the user id", async () => {
    const { c, calls } = client([json({ user_id: "@bot:ex.org" })]);
    expect(await c.whoami()).toBe("@bot:ex.org");
    expect(calls[0]!.url.pathname).toBe("/_matrix/client/v3/account/whoami");
    expect(new Headers(calls[0]!.init.headers).get("Authorization")).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]!.url.search).not.toContain(TOKEN);
  });

  test("sync keeps only plain text messages and the bot's own notices, and reports invites", async () => {
    const text = { type: "m.room.message", event_id: "$1", sender: "@me:ex.org", content: { msgtype: "m.text", body: "hello" } };
    const sync = {
      next_batch: "s2",
      rooms: {
        join: {
          "!a:ex.org": {
            timeline: {
              events: [
                text,
                { type: "m.room.message", event_id: "$2", sender: "@me:ex.org", content: { msgtype: "m.notice", body: "fyi" } },
                { type: "m.room.message", event_id: "$own", sender: "@bot:ex.org", content: { msgtype: "m.notice", body: "done" } },
                {
                  type: "m.reaction",
                  event_id: "$3",
                  sender: "@me:ex.org",
                  content: { "m.relates_to": { rel_type: "m.annotation", event_id: "$1", key: "👍" } },
                },
                {
                  type: "m.room.message",
                  event_id: "$4",
                  sender: "@me:ex.org",
                  content: {
                    msgtype: "m.text",
                    body: "* hello!",
                    "m.new_content": { msgtype: "m.text", body: "hello!" },
                    "m.relates_to": { rel_type: "m.replace", event_id: "$1" },
                  },
                },
                { type: "m.room.message", event_id: "$5", sender: "@me:ex.org", content: {}, unsigned: { redacted_because: {} } },
                { type: "m.room.message", sender: "@me:ex.org" },
              ],
            },
          },
        },
        invite: {
          "!b:ex.org": {
            invite_state: {
              events: [
                { type: "m.room.name", state_key: "", sender: "@me:ex.org", content: { name: "work" } },
                { type: "m.room.member", state_key: "@me:ex.org", sender: "@me:ex.org", content: { membership: "join" } },
                { type: "m.room.member", state_key: "@bot:ex.org", sender: "@me:ex.org", content: { membership: "invite" } },
              ],
            },
          },
        },
      },
    };
    const { c, calls } = client([json(sync)], "@bot:ex.org");

    const res = await c.sync({ since: "s1", timeoutMs: 30_000 });

    expect(res).toEqual({
      nextBatch: "s2",
      messages: [
        { roomId: "!a:ex.org", eventId: "$1", sender: "@me:ex.org", body: "hello", msgtype: "m.text" },
        { roomId: "!a:ex.org", eventId: "$own", sender: "@bot:ex.org", body: "done", msgtype: "m.notice" },
      ],
      invites: [{ roomId: "!b:ex.org", inviter: "@me:ex.org" }],
      redacted: [],
      truncated: [],
    });
    const url = calls[0]!.url;
    expect(url.pathname).toBe("/_matrix/client/v3/sync");
    expect(url.searchParams.get("since")).toBe("s1");
    expect(url.searchParams.get("timeout")).toBe("30000");
    const filter = JSON.parse(url.searchParams.get("filter")!);
    expect(filter.room.timeline.limit).toBe(20);
    expect(filter.room.state.lazy_load_members).toBe(true);
  });

  test("sync ignores invites addressed to someone else once the user id is known", async () => {
    const sync = {
      next_batch: "s1",
      rooms: {
        invite: {
          "!c:ex.org": {
            invite_state: {
              events: [{ type: "m.room.member", state_key: "@other:ex.org", sender: "@me:ex.org", content: { membership: "invite" } }],
            },
          },
        },
      },
    };
    const { c, calls } = client([json({ user_id: "@bot:ex.org" }), json(sync)]);
    await c.whoami();
    expect(await c.sync({ timeoutMs: 0 })).toEqual({ nextBatch: "s1", messages: [], invites: [], redacted: [], truncated: [] });
    expect(calls[1]!.url.searchParams.has("since")).toBe(false);
  });

  test("an aborted sync returns null", async () => {
    const { c } = client([]);
    expect(await c.sync({ since: "s1", timeoutMs: 30_000, signal: AbortSignal.abort() })).toBeNull();
  });

  test("sendText puts a message under a fresh transaction id", async () => {
    const { c, calls } = client([json({ event_id: "$a" }), json({ event_id: "$b" }), json({ event_id: "$c" })]);

    await c.sendText("!a:ex.org", { body: "plain" });
    await c.sendText("!a:ex.org", { body: "rich", html: "<b>rich</b>" });
    await c.sendText("!a:ex.org", { body: "note", notice: true });

    const prefix = "/_matrix/client/v3/rooms/!a%3Aex.org/send/m.room.message/";
    const txns = calls.map((call) => {
      expect(call.init.method).toBe("PUT");
      expect(call.url.pathname.startsWith(prefix)).toBe(true);
      expect(new Headers(call.init.headers).get("Content-Type")).toBe("application/json");
      return call.url.pathname.slice(prefix.length);
    });
    expect(txns.every((t) => t.length > 0)).toBe(true);
    expect(new Set(txns).size).toBe(3);
    const noMentions = { "m.mentions": { user_ids: [], room: false } };
    expect(body(calls[0]!)).toEqual({ msgtype: "m.text", body: "plain", ...noMentions });
    expect(body(calls[1]!)).toEqual({
      msgtype: "m.text",
      body: "rich",
      format: "org.matrix.custom.html",
      formatted_body: "<b>rich</b>",
      ...noMentions,
    });
    expect(body(calls[2]!)).toEqual({ msgtype: "m.notice", body: "note", ...noMentions });
  });

  test("text naming @room or a user id is sent with mentions disabled", async () => {
    const { c, calls } = client([json({ event_id: "$a" })]);
    const text = "@room please look, @alice:ex.org too";
    await c.sendText("!a:ex.org", { body: text, html: text });
    const sent = body(calls[0]!);
    expect(sent.body).toBe(text);
    expect(sent.formatted_body).toBe(text);
    expect(sent["m.mentions"]).toEqual({ user_ids: [], room: false });
  });

  test("typing names the bot, and only a shown notice has a timeout", async () => {
    const { c, calls } = client([json({}), json({})]);
    await c.typing("!a:ex.org", "@bot:ex.org", true, 30_000);
    await c.typing("!a:ex.org", "@bot:ex.org", false, 30_000);
    expect(calls[0]!.init.method).toBe("PUT");
    expect(calls[0]!.url.pathname).toBe("/_matrix/client/v3/rooms/!a%3Aex.org/typing/%40bot%3Aex.org");
    expect(calls.map(body)).toEqual([{ typing: true, timeout: 30_000 }, { typing: false }]);
  });

  test("join posts to the encoded room", async () => {
    const { c, calls } = client([json({ room_id: "!a:ex.org" })]);
    await c.join("!a:ex.org");
    expect(calls[0]!.init.method).toBe("POST");
    expect(calls[0]!.url.pathname).toBe("/_matrix/client/v3/rooms/!a%3Aex.org/join");
    expect(body(calls[0]!)).toEqual({});
  });

  test("an error status becomes a MatrixError without the token", async () => {
    const { c } = client([json({ errcode: "M_FORBIDDEN", error: "not in room" }, 403)]);
    const err = await failure(c.join("!a:ex.org"));
    expect(err.status).toBe(403);
    expect(err.message).toContain("M_FORBIDDEN: not in room");
    expect(err.message).not.toContain(TOKEN);
  });

  test("a token echoed in the error body is redacted", async () => {
    const { c } = client([json({ errcode: "M_UNKNOWN_TOKEN", error: `Unknown token ${TOKEN}` }, 401)]);
    const err = await failure(c.whoami());
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain("M_UNKNOWN_TOKEN: Unknown token «redacted»");
  });

  test("a token echoed in a non-JSON error body is redacted", async () => {
    const { c } = client([() => new Response(`<html>bad bearer ${TOKEN}</html>`, { status: 401 })]);
    const err = await failure(c.whoami());
    expect(err.status).toBe(401);
    expect(err.message).not.toContain(TOKEN);
    expect(err.message).toContain("bad bearer «redacted»");
  });

  test("a malformed success body becomes a MatrixError", async () => {
    const { c } = client([json({ nope: true })]);
    expect((await failure(c.sync({ timeoutMs: 0 }))).status).toBe(200);
  });

  test("a network failure becomes a MatrixError with status 0, token redacted", async () => {
    const c = new MatrixClient({
      homeserverUrl: HS,
      accessToken: TOKEN,
      fetch: (async (_input: string | URL | Request): Promise<Response> => {
        throw new TypeError(`connection refused (Bearer ${TOKEN})`);
      }) as typeof fetch,
    });
    const err = await failure(c.whoami());
    expect(err.status).toBe(0);
    expect(err.message).toContain("connection refused");
    expect(err.message).not.toContain(TOKEN);
  });

  // Real (20 ms) clock: the deadline is an `AbortSignal.timeout`, which fake timers do not drive.
  test("a sync that outlasts its deadline fails with status 0", async () => {
    const c = new MatrixClient({ homeserverUrl: HS, accessToken: TOKEN, fetch: hangingFetch, syncGraceMs: 20 });
    const err = await failure(c.sync({ timeoutMs: 0 }));
    expect(err.status).toBe(0);
    expect(err.message).toContain("timed out");
  });

  test("a hanging sync the caller aborts returns null", async () => {
    const c = new MatrixClient({ homeserverUrl: HS, accessToken: TOKEN, fetch: hangingFetch, syncGraceMs: 60_000 });
    const ac = new AbortController();
    const pending = c.sync({ since: "s1", timeoutMs: 0, signal: ac.signal });
    ac.abort();
    expect(await pending).toBeNull();
  });

  test("a 429 carries the requested wait", async () => {
    const { c } = client([
      json({ errcode: "M_LIMIT_EXCEEDED", retry_after_ms: 1500 }, 429),
      json({ errcode: "M_LIMIT_EXCEEDED" }, 429, { "Retry-After": "3" }),
      json({ errcode: "M_UNKNOWN" }, 500, { "Retry-After": "3" }),
    ]);
    const limited = await failure(c.whoami());
    expect(limited.status).toBe(429);
    expect(limited.retryAfterMs).toBe(1500);
    expect((await failure(c.whoami())).retryAfterMs).toBe(3000);
    expect((await failure(c.whoami())).retryAfterMs).toBeUndefined();
  });

  // Real (20 ms) clock, as for the sync deadline above.
  test("whoami, join and sendText time out instead of hanging", async () => {
    const c = new MatrixClient({ homeserverUrl: HS, accessToken: TOKEN, fetch: hangingFetch, requestTimeoutMs: 20 });
    // One at a time: a rejection nobody awaits yet would count as unhandled.
    for (const call of [() => c.whoami(), () => c.join("!a:ex.org"), () => c.sendText("!a:ex.org", { body: "hi" })]) {
      const err = await failure(call());
      expect(err.status).toBe(0);
      expect(err.message).toContain("timed out");
    }
  });

  test("a request the caller aborts rejects with the abort, not a MatrixError", async () => {
    const c = new MatrixClient({ homeserverUrl: HS, accessToken: TOKEN, fetch: hangingFetch, requestTimeoutMs: 60_000 });
    const ac = new AbortController();
    const pending = c.sendText("!a:ex.org", { body: "hi" }, { signal: ac.signal }).catch((e: unknown) => e);
    ac.abort();
    const err = await pending;
    expect(err).not.toBeInstanceOf(MatrixError);
  });

  test("sendText uses a given transaction id", async () => {
    const { c, calls } = client([json({ event_id: "$a" }), json({ event_id: "$b" })]);
    await c.sendText("!a:ex.org", { body: "x" }, { txnId: "t1" });
    await c.sendText("!a:ex.org", { body: "x" }, { txnId: "t1" });
    expect(calls.map((call) => call.url.pathname)).toEqual([
      "/_matrix/client/v3/rooms/!a%3Aex.org/send/m.room.message/t1",
      "/_matrix/client/v3/rooms/!a%3Aex.org/send/m.room.message/t1",
    ]);
  });

  const msg = (id: string, body: string) => ({ type: "m.room.message", event_id: id, sender: "@me:ex.org", content: { msgtype: "m.text", body } });
  const limitedSync = (events: unknown[]) => ({
    next_batch: "s2",
    rooms: { join: { "!a:ex.org": { timeline: { limited: true, prev_batch: "p1", events } } } },
  });

  test("a limited timeline is completed from /messages back to since, oldest first", async () => {
    const { c, calls } = client(
      [
        json(limitedSync([msg("$4", "four")])),
        // `/messages` with dir=b answers newest first.
        json({ chunk: [msg("$3", "three"), msg("$2", "two")], end: "p2" }),
        json({ chunk: [msg("$1", "one")], end: "p3" }),
        json({ chunk: [] }),
      ],
      "@bot:ex.org",
    );
    const res = await c.sync({ since: "s1", timeoutMs: 0 });
    expect(res!.messages.map((m) => m.body)).toEqual(["one", "two", "three", "four"]);
    expect(res!.truncated).toEqual([]);
    const pages = calls.slice(1).map((call) => call.url);
    expect(pages.every((u) => u.pathname === "/_matrix/client/v3/rooms/!a%3Aex.org/messages")).toBe(true);
    expect(pages.map((u) => u.searchParams.get("from"))).toEqual(["p1", "p2", "p3"]);
    expect(pages.every((u) => u.searchParams.get("to") === "s1" && u.searchParams.get("dir") === "b")).toBe(true);
  });

  test("a redaction in the gap of a limited timeline is reported", async () => {
    const redaction = { type: "m.room.redaction", event_id: "$r", sender: "@me:ex.org", content: { redacts: "$old" } };
    const { c, calls } = client([json(limitedSync([])), json({ chunk: [redaction] })], "@bot:ex.org");
    expect((await c.sync({ since: "s1", timeoutMs: 0 }))!.redacted).toEqual([{ roomId: "!a:ex.org", eventId: "$old" }]);
    expect(JSON.parse(calls[1]!.url.searchParams.get("filter")!).types).toContain("m.room.redaction");
  });

  test("a redaction's top-level target wins over the one its sender put into the content", async () => {
    const redaction = (id: string, over: object) => ({ type: "m.room.redaction", event_id: id, sender: "@me:ex.org", content: {}, ...over });
    const events = [
      redaction("$r1", { redacts: "$own", content: { redacts: "$dashboard" } }),
      redaction("$r2", { redacts: "$top" }),
      redaction("$r3", { content: { redacts: "$content" } }),
    ];
    const { c } = client([json({ next_batch: "s2", rooms: { join: { "!a:ex.org": { timeline: { events } } } } })], "@bot:ex.org");
    expect((await c.sync({ since: "s1", timeoutMs: 0 }))!.redacted.map((r) => r.eventId)).toEqual(["$own", "$top", "$content"]);
  });

  test("a limited timeline without a backfill token is still reported as truncated", async () => {
    const { c, calls } = client([json({
      next_batch: "s2",
      rooms: { join: { "!a:ex.org": { timeline: { limited: true, events: [msg("$2", "retained")] } } } },
    })], "@bot:ex.org");
    const result = await c.sync({ since: "s1", timeoutMs: 0 });
    expect(result?.truncated).toEqual(["!a:ex.org"]);
    expect(result?.messages.map((m) => m.body)).toEqual(["retained"]);
    expect(calls).toHaveLength(1);
  });

  test("a gap longer than the backfill cap is reported as truncated", async () => {
    const pages = Array.from({ length: 10 }, (_, i) => json({ chunk: [msg(`$p${i}`, `page ${i}`)], end: `p${i + 2}` }));
    const { c, calls } = client([json(limitedSync([msg("$n", "newest")])), ...pages], "@bot:ex.org");
    const res = await c.sync({ since: "s1", timeoutMs: 0 });
    expect(calls).toHaveLength(11);
    expect(res!.truncated).toEqual(["!a:ex.org"]);
    expect(res!.messages.at(0)!.body).toBe("page 9");
    expect(res!.messages.at(-1)!.body).toBe("newest");
  });

  test("an empty /messages page that still has an end does not stop the backfill", async () => {
    const { c, calls } = client(
      [json(limitedSync([msg("$2", "two")])), json({ chunk: [], end: "p2" }), json({ chunk: [msg("$1", "one")] })],
      "@bot:ex.org",
    );
    const res = await c.sync({ since: "s1", timeoutMs: 0 });
    expect(calls).toHaveLength(3);
    expect(calls[2]!.url.searchParams.get("from")).toBe("p2");
    expect(res!.messages.map((m) => m.body)).toEqual(["one", "two"]);
    expect(res!.truncated).toEqual([]);
  });

  test("the first sync (no since) does not backfill", async () => {
    const { c, calls } = client([json(limitedSync([msg("$1", "one")]))], "@bot:ex.org");
    const res = await c.sync({ timeoutMs: 0 });
    expect(calls).toHaveLength(1);
    expect(res!.messages.map((m) => m.body)).toEqual(["one"]);
  });

  test("a failed backfill fails the sync, so its since is not advanced", async () => {
    const { c } = client([json(limitedSync([])), json({ errcode: "M_UNKNOWN" }, 502)], "@bot:ex.org");
    expect((await failure(c.sync({ since: "s1", timeoutMs: 0 }))).status).toBe(502);
  });
});
