import { describe, expect, test } from "bun:test";
import { MatrixClient, MatrixError } from "../src/matrix-client";

const HS = "https://hs.test";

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

const json = (body: unknown, status = 200) => () => Response.json(body, { status });

function client(responses: (() => Response)[], userId?: string) {
  const f = fakeFetch(responses);
  const c = new MatrixClient({ homeserverUrl: HS, accessToken: "tok", fetch: f.fetch, ...(userId ? { userId } : {}) });
  return { c, calls: f.calls };
}

function body(call: Call): Record<string, unknown> {
  return JSON.parse(String(call.init.body));
}

describe("MatrixClient", () => {
  test("whoami sends the bearer token and returns the user id", async () => {
    const { c, calls } = client([json({ user_id: "@bot:ex.org" })]);
    expect(await c.whoami()).toBe("@bot:ex.org");
    expect(calls[0]!.url.pathname).toBe("/_matrix/client/v3/account/whoami");
    expect(new Headers(calls[0]!.init.headers).get("Authorization")).toBe("Bearer tok");
    expect(calls[0]!.url.search).not.toContain("tok");
  });

  test("sync keeps only plain text messages and reports invites", async () => {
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
      messages: [{ roomId: "!a:ex.org", eventId: "$1", sender: "@me:ex.org", body: "hello", msgtype: "m.text" }],
      invites: [{ roomId: "!b:ex.org", inviter: "@me:ex.org" }],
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
    expect(await c.sync({ timeoutMs: 0 })).toEqual({ nextBatch: "s1", messages: [], invites: [] });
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
    expect(body(calls[0]!)).toEqual({ msgtype: "m.text", body: "plain" });
    expect(body(calls[1]!)).toEqual({ msgtype: "m.text", body: "rich", format: "org.matrix.custom.html", formatted_body: "<b>rich</b>" });
    expect(body(calls[2]!)).toEqual({ msgtype: "m.notice", body: "note" });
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
    const err = await c.join("!a:ex.org").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MatrixError);
    expect((err as MatrixError).status).toBe(403);
    expect((err as MatrixError).message).toContain("M_FORBIDDEN: not in room");
    expect((err as MatrixError).message).not.toContain("tok");
  });

  test("a malformed success body becomes a MatrixError", async () => {
    const { c } = client([json({ nope: true })]);
    const err = await c.sync({ timeoutMs: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MatrixError);
    expect((err as MatrixError).status).toBe(200);
  });

  test("a network failure becomes a MatrixError with status 0", async () => {
    const c = new MatrixClient({
      homeserverUrl: HS,
      accessToken: "tok",
      fetch: (async (): Promise<Response> => {
        throw new TypeError("connection refused");
      }) as typeof fetch,
    });
    const err = await c.whoami().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(MatrixError);
    expect((err as MatrixError).status).toBe(0);
  });
});
