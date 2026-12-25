import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { eq } from "drizzle-orm";
import { websocket } from "hono/bun";
import { createApp } from "../src/app";
import { createMcpToken, revokeMcpToken } from "../src/auth/mcp-tokens";
import { SESSION_COOKIE, signSession, upsertUser } from "../src/auth/session";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { USER_TOOLS, userToolJsonSchema } from "../src/user-tools";
import { addTask, testDeps } from "./helpers";

const SESSION_SECRET = "s".repeat(40);
const ALICE = { id: "1001", login: "alice" };
const BOB = { id: "2002", login: "bob" };
const DAY_MS = 24 * 60 * 60_000;
const ORIGIN = "https://orch.example.com";
const SETTINGS = { repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }], managerModels: { model: "m" } };

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** GitHub auth with the users Alice and Bob. */
function githubDeps(): AppDeps {
  const deps = testDeps({
    config: {
      publicUrl: ORIGIN,
      auth: { mode: "github", allowedLogins: ["alice", "bob"], sessionSecret: SESSION_SECRET },
      github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "cid", clientSecret: "cs", webhookSecret: "wh" },
    },
    credentials: { configured: false, tokenFor: async () => "x" },
  });
  upsertUser(deps, ALICE);
  upsertUser(deps, BOB);
  return deps;
}

const openDeps = () => testDeps({ config: { publicUrl: ORIGIN } });
const tokenOf = (deps: AppDeps, user: { id: string }) => createMcpToken(deps, user.id, { name: "test" }).token;

/** The app on a loopback port; returns the endpoint. */
function listen(deps: AppDeps): URL {
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: createApp(deps).fetch, websocket });
  cleanups.push(() => server.stop(true));
  return new URL(`http://127.0.0.1:${server.port}/mcp`);
}

async function connect(url: URL, token?: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(url, token === undefined ? {} : { requestInit: { headers: { Authorization: `Bearer ${token}` } } }),
  );
  cleanups.push(() => client.close());
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown> = {}) {
  const out = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const [content] = out.content;
  if (content?.type !== "text") throw new Error("no text content");
  return { isError: out.isError, text: content.text };
}

const LIST_TOOLS = { jsonrpc: "2.0", id: 1, method: "tools/list" };

/** One raw request, without a listener. */
function post(deps: AppDeps, headers: Record<string, string> = {}, body: unknown = LIST_TOOLS, path = "/mcp", env?: object) {
  return createApp(deps).request(
    path,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
  );
}
const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

async function expectUnauthorized(res: Response): Promise<void> {
  expect(res.status).toBe(401);
  expect(res.headers.get("www-authenticate")).toBe("Bearer");
  expect(await res.json()).toEqual({ error: "unauthorized" });
}

describe("MCP client", () => {
  test("lists every user tool with its schema and hints", async () => {
    const deps = githubDeps();
    const client = await connect(listen(deps), tokenOf(deps, ALICE));
    expect(client.getServerVersion()?.name).toBe("agent-orchestrator");
    const { tools } = await client.listTools();
    expect(tools).toEqual(
      USER_TOOLS.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: userToolJsonSchema(tool) as { type: "object" },
        annotations: { readOnlyHint: tool.readOnly, destructiveHint: tool.destructive },
      })),
    );
    expect(tools.find((t) => t.name === "update_task")?.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
  });

  test("reads, writes as the token's user, and reports tool errors as results", async () => {
    const deps = githubDeps();
    const existing = addTask(deps, { title: "Existing" });
    const client = await connect(listen(deps), tokenOf(deps, ALICE));

    const listed = await call(client, "list_tasks");
    expect(listed.isError).toBe(false);
    expect(JSON.parse(listed.text).tasks.map((t: { id: string }) => t.id)).toEqual([existing]);

    const created = await call(client, "create_task", { title: "From MCP", message: "do it", settings: SETTINGS });
    expect(created.isError).toBe(false);
    const row = deps.db.select().from(schema.tasks).where(eq(schema.tasks.id, JSON.parse(created.text).id)).get()!;
    expect([row.title, row.createdBy]).toEqual(["From MCP", ALICE.id]);

    expect(await call(client, "get_task", { taskId: "nope" })).toEqual({ isError: true, text: "Task not found" });
    // Strict arguments: the registry validates, not a schema rebuilt by the SDK.
    const unknown = await call(client, "list_tasks", { nope: 1 });
    expect(unknown.isError).toBe(true);
    expect(unknown.text).toContain("nope");
    expect(await call(client, "no_such_tool")).toEqual({ isError: true, text: 'Unknown tool "no_such_tool"' });
  });

  test("auth mode none needs no token and acts as nobody", async () => {
    const deps = openDeps();
    const client = await connect(listen(deps));
    const created = await call(client, "create_task", { title: "Open", message: "do it", settings: SETTINGS });
    expect(created.isError).toBe(false);
    expect(deps.db.select().from(schema.tasks).get()!.createdBy).toBeNull();
  });

  test("concurrent requests of two users with the same request ids stay apart", async () => {
    const deps = githubDeps();
    const url = listen(deps);
    const users = [ALICE, BOB];
    const clients = await Promise.all(users.map((user) => connect(url, tokenOf(deps, user))));
    const titles = Array.from({ length: 5 }, (_, i) => i);
    await Promise.all(
      clients.flatMap((client, u) =>
        titles.map(async (i) => {
          const title = `${users[u]!.login} ${i}`;
          const { text } = await call(client, "create_task", { title, message: "do it", settings: SETTINGS });
          expect(JSON.parse(text).title).toBe(title);
        }),
      ),
    );
    const rows = deps.db.select().from(schema.tasks).all();
    expect(rows).toHaveLength(10);
    for (const row of rows) expect(row.createdBy).toBe(row.title.startsWith("alice") ? ALICE.id : BOB.id);
  });
});

describe("authentication", () => {
  test("a valid token works without a session; a missing, wrong, expired or revoked one does not", async () => {
    const deps = githubDeps();
    const token = tokenOf(deps, ALICE);
    const ok = await post(deps, bearer(token));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("mcp-session-id")).toBeNull();
    expect((await ok.json()).result.tools).toHaveLength(USER_TOOLS.length);

    await expectUnauthorized(await post(deps));
    await expectUnauthorized(await post(deps, bearer(`${token}x`)));
    const expired = createMcpToken(deps, ALICE.id, { name: "old", expiresInDays: 1 }, Date.now() - 2 * DAY_MS);
    await expectUnauthorized(await post(deps, bearer(expired.token)));
    const revoked = createMcpToken(deps, ALICE.id, { name: "revoked" });
    expect((await post(deps, bearer(revoked.token))).status).toBe(200);
    expect(revokeMcpToken(deps, ALICE.id, revoked.id)).toBe(true);
    await expectUnauthorized(await post(deps, bearer(revoked.token)));
  });

  test("neither a session cookie nor a token in the URL is enough", async () => {
    const deps = githubDeps();
    const cookie = { Cookie: `${SESSION_COOKIE}=${signSession(SESSION_SECRET, ALICE)}` };
    expect((await createApp(deps).request("/api/tasks", { headers: cookie })).status).toBe(200);
    await expectUnauthorized(await post(deps, cookie));
    await expectUnauthorized(await post(deps, { ...cookie, Origin: ORIGIN }));
    const token = tokenOf(deps, ALICE);
    await expectUnauthorized(await post(deps, {}, LIST_TOOLS, `/mcp?token=${token}&access_token=${token}`));
  });

  test("refuses before reading the body", async () => {
    const deps = githubDeps();
    const request = (headers: Record<string, string>) =>
      new Request("http://localhost/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body: "{" });
    for (const [headers, status] of [[{}, 401], [{ ...bearer(tokenOf(deps, ALICE)), Origin: "https://evil.example" }, 403]] as const) {
      const req = request(headers);
      expect((await createApp(deps).fetch(req)).status).toBe(status);
      expect(req.bodyUsed).toBe(false);
    }
  });
});

describe("origin", () => {
  for (const mode of ["none", "github"] as const) {
    test(`only the server's own or no Origin passes with auth mode ${mode}`, async () => {
      const deps = mode === "none" ? openDeps() : githubDeps();
      const auth: Record<string, string> = mode === "none" ? {} : bearer(tokenOf(deps, ALICE));
      const create = {
        ...LIST_TOOLS,
        method: "tools/call",
        params: { name: "create_task", arguments: { title: "T", message: "do it", settings: SETTINGS } },
      };
      for (const origin of ["https://evil.example", "null", "http://orch.example.com", `${ORIGIN}.evil.example`]) {
        const res = await post(deps, { ...auth, Origin: origin }, create);
        expect([origin, res.status]).toEqual([origin, 403]);
        expect(res.headers.get("access-control-allow-origin")).toBeNull();
      }
      expect(deps.db.select().from(schema.tasks).all()).toEqual([]);

      const own = await post(deps, { ...auth, Origin: ORIGIN }, create);
      expect(own.status).toBe(200);
      expect(own.headers.get("access-control-allow-origin")).toBeNull();
      expect((await post(deps, auth, create)).status).toBe(200);
      expect(deps.db.select().from(schema.tasks).all()).toHaveLength(2);
    });
  }
});

describe("HTTP", () => {
  test("other methods are 405, a CORS preflight included", async () => {
    const deps = githubDeps();
    const token = tokenOf(deps, ALICE);
    for (const method of ["GET", "HEAD", "DELETE", "PUT", "PATCH", "OPTIONS"]) {
      for (const headers of [{}, bearer(token)]) {
        const res = await createApp(deps).request("/mcp", { method, headers: { ...headers, Accept: "text/event-stream" } });
        expect([method, res.status, res.headers.get("allow")]).toEqual([method, 405, "POST"]);
        expect(res.headers.get("content-type")).toContain("application/json");
      }
    }
    const preflight = await createApp(deps).request("/mcp", {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" },
    });
    expect(preflight.status).toBe(403);
    expect(preflight.headers.get("access-control-allow-origin")).toBeNull();
  });

  test("malformed requests get a JSON-RPC error, and nothing of a request is logged", async () => {
    const spies = (["log", "info", "warn", "error"] as const).map((level) => spyOn(console, level).mockImplementation(() => {}));
    cleanups.push(() => spies.forEach((spy) => spy.mockRestore()));
    const deps = githubDeps();
    const auth = bearer(tokenOf(deps, ALICE));
    for (const body of ["{", "", "42", '{"hello": 1}']) {
      const res = await post(deps, auth, body);
      expect([body, res.status]).toEqual([body, 400]);
      expect(await res.json()).toMatchObject({ jsonrpc: "2.0", id: null, error: { code: -32700 } });
    }
    const badCall = await post(deps, auth, { ...LIST_TOOLS, method: "tools/call", params: { name: "get_task", arguments: { taskId: "secret" } } });
    expect((await badCall.json()).result.isError).toBe(true);
    expect((await post(deps, { Authorization: "Bearer orch_mcp_wrong" })).status).toBe(401);
    expect(spies.flatMap((spy) => spy.mock.calls)).toEqual([]);
  });

  test("lifts the idle timeout of authenticated requests only", async () => {
    const deps = githubDeps();
    const lifted: number[] = [];
    const env = { timeout: (_req: Request, seconds: number) => lifted.push(seconds) };
    expect((await post(deps, {}, LIST_TOOLS, "/mcp", env)).status).toBe(401);
    expect(lifted).toEqual([]);
    expect((await post(deps, bearer(tokenOf(deps, ALICE)), LIST_TOOLS, "/mcp", env)).status).toBe(200);
    expect(lifted).toEqual([0]);
  });

  test("stops waiting for a request that is never answered once the client is gone", async () => {
    const deps = openDeps();
    const abort = new AbortController();
    const call = { ...LIST_TOOLS, method: "tools/call", params: { name: "list_tasks", arguments: {} } };
    const cancel = { jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } };
    const req = new Request("http://localhost/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify([call, cancel]),
      signal: abort.signal,
    });
    const res = Promise.resolve(createApp(deps).fetch(req));
    expect(await Promise.race([res.then(() => "answered"), Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
    abort.abort();
    expect((await res).status).toBe(499);
  });
});
