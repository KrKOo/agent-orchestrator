import { describe, expect, test } from "bun:test";
import type { CreateMcpTokenResponse, McpTokenRow } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { websocket } from "hono/bun";
import { createApp } from "../src/app";
import { authenticateMcp, createMcpToken, LAST_USED_INTERVAL_MS, listMcpTokens, revokeMcpToken } from "../src/auth/mcp-tokens";
import { SESSION_COOKIE, signSession, upsertUser } from "../src/auth/session";
import { PASSWORD_USER_ID, type SessionUser } from "../src/auth/users";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { addRun, addRunner, addTask, testDeps } from "./helpers";

const SESSION_SECRET = "s".repeat(40);
const ALICE = { id: "1001", login: "alice" };
const BOB = { id: "2002", login: "bob" };
const ADMIN = { id: PASSWORD_USER_ID, login: "admin" };
const DAY_MS = 24 * 60 * 60_000;

function githubDeps(...users: SessionUser[]): AppDeps {
  const deps = testDeps({
    config: {
      publicUrl: "https://orch.example.com",
      auth: { mode: "github", allowedLogins: ["Alice", "bob"], sessionSecret: SESSION_SECRET },
      github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "cid", clientSecret: "cs", webhookSecret: "wh" },
    },
    credentials: { configured: false, tokenFor: async () => "x" },
  });
  for (const user of users) upsertUser(deps, user);
  return deps;
}

function passwordDeps(username = "admin"): AppDeps {
  return testDeps({
    config: { auth: { mode: "password", username, password: "correct horse battery", sessionSecret: SESSION_SECRET } },
  });
}

/** REST calls as `user` (a session cookie), or anonymous with null. */
function client(deps: AppDeps, user: SessionUser | null) {
  const app = createApp(deps);
  const headers: Record<string, string> = user ? { Cookie: `${SESSION_COOKIE}=${signSession(SESSION_SECRET, user)}` } : {};
  return {
    list: () => app.request("/api/mcp-tokens", { headers }),
    create: (body: unknown) =>
      app.request("/api/mcp-tokens", {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
    revoke: (id: string) => app.request(`/api/mcp-tokens/${id}`, { method: "DELETE", headers }),
  };
}

const bearer = (token: string) => `Bearer ${token}`;

describe("authenticateMcp", () => {
  test("only the hash is stored, and a token authenticates its owner", () => {
    const deps = githubDeps(ALICE, BOB);
    const { token } = createMcpToken(deps, ALICE.id, { name: "laptop" });
    expect(token).toMatch(/^orch_mcp_[\w-]{43}$/); // 32 bytes as base64url
    const row = deps.db.select().from(schema.mcpTokens).get()!;
    expect(JSON.stringify(row)).not.toContain(token.slice("orch_mcp_".length));

    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: ALICE });
    for (const header of [undefined, "", token, `Basic ${token}`, "Bearer ", bearer(`${token}x`), bearer(row.tokenHash), bearer("orch_mcp_")]) {
      expect(authenticateMcp(deps, header)).toBeNull();
    }
  });

  test("a runner token is refused", () => {
    const deps = githubDeps(ALICE);
    addRunner(deps, "orch_mcp_runner", { ownerUserId: ALICE.id }); // its token is its id
    expect(authenticateMcp(deps, bearer("orch_mcp_runner"))).toBeNull();
  });

  test("expiry", () => {
    const deps = githubDeps(ALICE);
    const now = 1_000_000;
    const { token, expiresAt } = createMcpToken(deps, ALICE.id, { name: "t", expiresInDays: 2 }, now);
    expect(expiresAt).toBe(now + 2 * DAY_MS);
    expect(authenticateMcp(deps, bearer(token), expiresAt! - 1)).toEqual({ user: ALICE });
    expect(authenticateMcp(deps, bearer(token), expiresAt!)).toBeNull();
    // Expired tokens stay listed, so the user sees why a client stopped working.
    expect(listMcpTokens(deps, ALICE.id)).toHaveLength(1);
    const forever = createMcpToken(deps, ALICE.id, { name: "t" }, now);
    expect(authenticateMcp(deps, bearer(forever.token), now + 10_000 * DAY_MS)).toEqual({ user: ALICE });
  });

  test("revocation ends one token, not the user's others", () => {
    const deps = githubDeps(ALICE);
    const a = createMcpToken(deps, ALICE.id, { name: "a" });
    const b = createMcpToken(deps, ALICE.id, { name: "b" });
    expect(revokeMcpToken(deps, ALICE.id, a.id)).toBe(true);
    expect(revokeMcpToken(deps, ALICE.id, a.id)).toBe(false);
    expect(authenticateMcp(deps, bearer(a.token))).toBeNull();
    expect(authenticateMcp(deps, bearer(b.token))).toEqual({ user: ALICE });
  });

  test("lastUsedAt is written on first use, then at most once per interval, and never by a refused request", () => {
    const deps = githubDeps(ALICE);
    const now = 1_000_000;
    const { token } = createMcpToken(deps, ALICE.id, { name: "t", expiresInDays: 1 }, now);
    const lastUsed = () => listMcpTokens(deps, ALICE.id)[0]!.lastUsedAt;
    expect(lastUsed()).toBeNull();
    authenticateMcp(deps, bearer(token), now);
    expect(lastUsed()).toBe(now);
    authenticateMcp(deps, bearer(token), now + LAST_USED_INTERVAL_MS - 1);
    expect(lastUsed()).toBe(now);
    authenticateMcp(deps, bearer(token), now + LAST_USED_INTERVAL_MS);
    expect(lastUsed()).toBe(now + LAST_USED_INTERVAL_MS);
    authenticateMcp(deps, bearer(token), now + DAY_MS);
    expect(lastUsed()).toBe(now + LAST_USED_INTERVAL_MS);
  });

  test("GitHub mode: a login removed from allowedLogins, a missing user row and the password user are refused", () => {
    const deps = githubDeps(ALICE, BOB);
    const { token } = createMcpToken(deps, ALICE.id, { name: "t" });
    const { auth } = deps.config;
    if (auth.mode !== "github") throw new Error("expected GitHub mode");
    auth.allowedLogins = ["bob"];
    expect(authenticateMcp(deps, bearer(token))).toBeNull();
    auth.allowedLogins = ["alice", "bob"];
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: ALICE });
    deps.db.delete(schema.users).where(eq(schema.users.id, ALICE.id)).run();
    expect(authenticateMcp(deps, bearer(token))).toBeNull();

    // Left over from password mode, with a username that is also an allowed GitHub login.
    upsertUser(deps, { id: PASSWORD_USER_ID, login: "alice" });
    expect(authenticateMcp(deps, bearer(createMcpToken(deps, PASSWORD_USER_ID, { name: "p" }).token))).toBeNull();
  });

  test("password mode: only the password user under the configured username", () => {
    const deps = passwordDeps();
    upsertUser(deps, ADMIN);
    const { token } = createMcpToken(deps, ADMIN.id, { name: "t" });
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: ADMIN });
    expect(authenticateMcp(deps, undefined)).toBeNull();
    upsertUser(deps, ALICE);
    expect(authenticateMcp(deps, bearer(createMcpToken(deps, ALICE.id, { name: "g" }).token))).toBeNull();

    const { auth } = deps.config;
    if (auth.mode !== "password") throw new Error("expected password mode");
    // Another login under the same username keeps the token.
    upsertUser(deps, ADMIN);
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: ADMIN });

    auth.username = "root";
    expect(authenticateMcp(deps, bearer(token))).toBeNull();
    // The login under the new username reuses the user id; the old token must not come back with it.
    const root = { id: PASSWORD_USER_ID, login: "root" };
    upsertUser(deps, root);
    expect(authenticateMcp(deps, bearer(token))).toBeNull();
    expect(listMcpTokens(deps, PASSWORD_USER_ID)).toEqual([]);
    expect(listMcpTokens(deps, ALICE.id)).toHaveLength(1);
    expect(authenticateMcp(deps, bearer(createMcpToken(deps, root.id, { name: "new" }).token))).toEqual({ user: root });
  });

  test("password mode: a token of an earlier username stays refused when the user row was dropped in between", () => {
    const deps = passwordDeps("root");
    upsertUser(deps, ADMIN);
    const { token } = createMcpToken(deps, ADMIN.id, { name: "t" });
    // A GitHub login of the same name replaces the password user's row (GitHub mode in between).
    upsertUser(deps, { id: "3003", login: "admin" });
    upsertUser(deps, { id: PASSWORD_USER_ID, login: "root" });
    expect(authenticateMcp(deps, bearer(token))).toBeNull();
  });

  test("GitHub mode: a renamed user whose new login is allowed keeps the tokens", () => {
    const deps = githubDeps(ALICE);
    const { token } = createMcpToken(deps, ALICE.id, { name: "t" });
    const renamed = { id: ALICE.id, login: "bob" };
    upsertUser(deps, renamed);
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: renamed });
  });

  test("mode none lets everyone in without a user; tokens made there open no other mode", () => {
    const none = testDeps();
    for (const header of [undefined, "Bearer nope"]) expect(authenticateMcp(none, header)).toEqual({ user: null });
    for (const deps of [githubDeps(ALICE), passwordDeps()]) {
      expect(authenticateMcp(deps, bearer(createMcpToken(deps, null, { name: "ownerless" }).token))).toBeNull();
    }
  });
});

describe("/api/mcp-tokens", () => {
  test("returns the plaintext once, and never the hash", async () => {
    const deps = githubDeps(ALICE);
    const alice = client(deps, ALICE);
    const res = await alice.create({ name: "  laptop ", expiresInDays: 30 });
    expect(res.status).toBe(201);
    const { token, ...row } = (await res.json()) as CreateMcpTokenResponse;
    expect(row).toEqual({ id: expect.any(String), name: "laptop", createdAt: expect.any(Number), lastUsedAt: null, expiresAt: row.createdAt + 30 * DAY_MS });
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: ALICE });
    const listed = (await (await alice.list()).json()) as McpTokenRow[];
    expect(listed).toEqual([{ ...row, lastUsedAt: expect.any(Number) }]);
  });

  test("rejects invalid bodies without creating a token", async () => {
    const deps = githubDeps(ALICE);
    const alice = client(deps, ALICE);
    for (const body of [
      "{not json",
      {},
      { name: "  " },
      { name: "x".repeat(101) },
      { name: "t", expiresInDays: 0 },
      { name: "t", expiresInDays: 1.5 },
      { name: "t", expiresInDays: 1e9 },
      { name: "t", expiresInDays: "30" },
    ]) {
      expect((await alice.create(body)).status).toBe(400);
    }
    expect(await (await alice.list()).json()).toEqual([]);
  });

  test("users see and revoke only their own tokens; anonymous callers get 401", async () => {
    const deps = githubDeps(ALICE, BOB);
    const alice = client(deps, ALICE);
    const bob = client(deps, BOB);
    const created = (await (await alice.create({ name: "alice's" })).json()) as CreateMcpTokenResponse;
    expect(await (await bob.list()).json()).toEqual([]);
    const foreign = await bob.revoke(created.id);
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: "Token not found" });
    expect(authenticateMcp(deps, bearer(created.token))).toEqual({ user: ALICE });

    const anon = client(deps, null);
    expect((await anon.list()).status).toBe(401);
    expect((await anon.create({ name: "x" })).status).toBe(401);
    expect((await anon.revoke(created.id)).status).toBe(401);

    expect((await alice.revoke(created.id)).status).toBe(204);
    expect((await alice.revoke(created.id)).status).toBe(404);
    expect(authenticateMcp(deps, bearer(created.token))).toBeNull();
  });

  test("password mode: a cookie of a username that was changed and changed back gets 401 until the next login", async () => {
    const deps = passwordDeps("root");
    upsertUser(deps, ADMIN);
    upsertUser(deps, { id: PASSWORD_USER_ID, login: "root" });
    const { auth } = deps.config;
    if (auth.mode !== "password") throw new Error("expected password mode");
    auth.username = "admin";
    const admin = client(deps, ADMIN);
    // A token created now would not work: the user row still says "root".
    expect((await admin.create({ name: "t" })).status).toBe(401);
    upsertUser(deps, ADMIN);
    const res = await admin.create({ name: "t" });
    expect(res.status).toBe(201);
    const { token } = (await res.json()) as CreateMcpTokenResponse;
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: ADMIN });
  });

  test("GitHub mode: a renamed user keeps older sessions, with working tokens, while both logins are allowed", async () => {
    const deps = githubDeps(ALICE);
    const renamed = { id: ALICE.id, login: "bob" };
    upsertUser(deps, renamed);
    const oldSession = client(deps, ALICE);
    const res = await oldSession.create({ name: "t" });
    expect(res.status).toBe(201);
    const { token } = (await res.json()) as CreateMcpTokenResponse;
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user: renamed });

    const { auth } = deps.config;
    if (auth.mode !== "github") throw new Error("expected GitHub mode");
    auth.allowedLogins = ["alice"];
    expect((await oldSession.create({ name: "t" })).status).toBe(401);
    expect(authenticateMcp(deps, bearer(token))).toBeNull();
  });

  test("mode none: tokens have no owner; it neither shows nor revokes tokens of users", async () => {
    const deps = testDeps();
    const owned = createMcpToken(deps, ALICE.id, { name: "from GitHub mode" });
    const anyone = client(deps, null);
    const res = await anyone.create({ name: "t" });
    expect(res.status).toBe(201);
    const { token: _, ...row } = (await res.json()) as CreateMcpTokenResponse;
    expect(await (await anyone.list()).json()).toEqual([row]);
    expect((await anyone.revoke(owned.id)).status).toBe(404);
    expect((await anyone.revoke(row.id)).status).toBe(204);
    expect(listMcpTokens(deps, ALICE.id)).toHaveLength(1);
  });
});

test("a valid MCP token opens neither /api/* nor any WebSocket", async () => {
  for (const [deps, user] of [
    [githubDeps(ALICE), ALICE],
    [passwordDeps(), ADMIN],
  ] as const) {
    upsertUser(deps, user);
    const { token, id } = createMcpToken(deps, user.id, { name: "t" });
    expect(authenticateMcp(deps, bearer(token))).toEqual({ user });
    const runId = addRun(deps);
    const taskId = addTask(deps);
    const app = createApp(deps);
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: app.fetch, websocket });
    try {
      for (const headers of [{ Authorization: bearer(token) }, { Cookie: `${SESSION_COOKIE}=${token}` }] as Record<string, string>[]) {
        for (const path of ["flows", "runs", "tasks", "runners", "mcp-tokens"]) {
          expect((await app.request(`/api/${path}`, { headers })).status).toBe(401);
        }
        expect((await app.request(`/api/mcp-tokens/${id}`, { method: "DELETE", headers })).status).toBe(401);
        expect(await (await app.request("/api/me", { headers })).json()).toMatchObject({ user: null });

        for (const path of [`/api/runs/${runId}/stream`, `/api/tasks/${taskId}/stream`, "/runner/ws"]) {
          const { promise, resolve } = Promise.withResolvers<string>();
          const ws = new WebSocket(`ws://127.0.0.1:${server.port}${path}`, { headers } as unknown as string[]);
          ws.onmessage = () => resolve("message");
          ws.onclose = (e) => resolve(String(e.code));
          expect(await promise).toBe("4401");
        }
      }
    } finally {
      server.stop(true);
    }
  }
});
