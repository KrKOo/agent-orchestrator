import { describe, expect, test } from "bun:test";
import type { FlowDefinition, RunDetail, RunnerRpcCall } from "@orch/protocol";
import { createApp } from "../src/app";
import type { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { PatCredentials } from "../src/github/credentials";
import { GiteaApi, GiteaError } from "../src/gitea/api";
import { handleRunnerRpc } from "../src/ws/runner";
import { addRun, addTask, flowDef, testDeps } from "./helpers";

const TOKEN = "gitea-secret";
const URL_BASE = "https://git.test/prefix";
const GITEA = { url: `${URL_BASE}/`, org: "orch", token: TOKEN };

interface Recorded {
  method: string;
  url: string;
  auth: string | null;
  body: unknown;
}

const REPO = { private: true, default_branch: "trunk", html_url: `${URL_BASE}/orch/app` };

function fakeGitea(respond?: (method: string, url: string) => Response): { fetch: typeof fetch; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url, auth: new Headers(init?.headers).get("authorization"), body: init?.body ? JSON.parse(String(init.body)) : null });
    if (respond) return respond(method, url);
    if (url.endsWith("/pulls")) return Response.json({ html_url: `${URL_BASE}/orch/app/pulls/3`, number: 3 }, { status: 201 });
    return Response.json(REPO);
  };
  return { fetch: fn as typeof fetch, calls };
}

async function failure(p: Promise<unknown>): Promise<GiteaError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof GiteaError) return err;
    throw err;
  }
  throw new Error("expected a GiteaError");
}

describe("GET /api/gitea", () => {
  test("returns the URL and organization, never the token; null when none is configured", async () => {
    const res = await createApp(testDeps({ config: { gitea: GITEA } })).request("/api/gitea");
    const body = await res.text();
    expect(JSON.parse(body)).toEqual({ url: URL_BASE, org: "orch" });
    expect(body).not.toContain(TOKEN);

    const none = await createApp(testDeps()).request("/api/gitea");
    expect(none.status).toBe(200);
    expect(await none.json()).toBeNull();
  });

  test("needs a session", async () => {
    const deps = testDeps({
      credentials: { configured: false, tokenFor: async () => "x" },
      config: {
        publicUrl: "https://orch.example.com",
        auth: { mode: "github", allowedLogins: ["alice"], sessionSecret: "s".repeat(40) },
        github: { kind: "app", appId: 1, privateKeyPath: "/nonexistent.pem", clientId: "c", clientSecret: "s", webhookSecret: "w" },
        gitea: GITEA,
      },
    });
    const res = await createApp(deps).request("/api/gitea");
    expect(res.status).toBe(401);
    expect(await res.text()).not.toContain(URL_BASE);
  });
});

test("GET /api/runs/:id carries the run's last push", async () => {
  const deps = testDeps();
  const pushedHead = { branch: "orch/01abc", sha: "a".repeat(40) };
  const app = createApp(deps);
  const pushed = (await (await app.request(`/api/runs/${addRun(deps, { pushedHead })}`)).json()) as RunDetail;
  expect(pushed.run.pushedHead).toEqual(pushedHead);
  const unpushed = (await (await app.request(`/api/runs/${addRun(deps)}`)).json()) as RunDetail;
  expect(unpushed.run.pushedHead).toBeNull();
});

describe("GiteaApi", () => {
  const pr = { repo: "orch/app", head: "orch/abc", base: "main", title: "feat: x", body: "b", draft: false };

  test("getRepo and createOrgRepo call the v1 API under the URL's path prefix", async () => {
    const gitea = fakeGitea();
    const api = new GiteaApi(URL_BASE, TOKEN, gitea.fetch);
    const repo = { private: true, defaultBranch: "trunk", url: REPO.html_url };
    expect(await api.getRepo("orch/app")).toEqual(repo);
    expect(await api.createOrgRepo("orch", { name: "app", private: true, autoInit: true, defaultBranch: "trunk" })).toEqual(repo);
    expect(gitea.calls).toEqual([
      { method: "GET", url: `${URL_BASE}/api/v1/repos/orch/app`, auth: `token ${TOKEN}`, body: null },
      {
        method: "POST",
        url: `${URL_BASE}/api/v1/orgs/orch/repos`,
        auth: `token ${TOKEN}`,
        body: { name: "app", private: true, auto_init: true, default_branch: "trunk" },
      },
    ]);
  });

  test("createPullRequest resolves a null base and marks drafts once", async () => {
    const gitea = fakeGitea();
    const api = new GiteaApi(URL_BASE, TOKEN, gitea.fetch);
    expect(await api.createPullRequest({ ...pr, base: null, draft: true })).toEqual({ url: `${URL_BASE}/orch/app/pulls/3`, number: 3 });
    expect(gitea.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${URL_BASE}/api/v1/repos/orch/app`,
      `POST ${URL_BASE}/api/v1/repos/orch/app/pulls`,
    ]);
    expect(gitea.calls[1]!.body).toEqual({ head: "orch/abc", base: "trunk", title: "WIP: feat: x", body: "b" });

    await api.createPullRequest({ ...pr, title: "wip: feat: x", draft: true });
    await api.createPullRequest(pr);
    // A given base needs no lookup.
    expect(gitea.calls.slice(2).map((c) => c.body)).toEqual([
      { head: "orch/abc", base: "main", title: "wip: feat: x", body: "b" },
      { head: "orch/abc", base: "main", title: "feat: x", body: "b" },
    ]);
  });

  test("path segments are encoded, and dot segments never leave as a request", async () => {
    const gitea = fakeGitea();
    const api = new GiteaApi(URL_BASE, TOKEN, gitea.fetch);
    await api.getRepo("orch/a?b#c");
    expect(gitea.calls[0]!.url).toBe(`${URL_BASE}/api/v1/repos/orch/a%3Fb%23c`);
    for (const repo of ["orch/..", "./app", "orch", "a/b/c"]) await failure(api.getRepo(repo));
    expect(gitea.calls).toHaveLength(1);
  });

  test("404 and 409 have codes, other failures do not", async () => {
    const at = (status: number) => new GiteaApi(URL_BASE, TOKEN, fakeGitea(() => Response.json({ message: "nope" }, { status })).fetch);
    expect(await failure(at(404).getRepo("orch/app"))).toMatchObject({ status: 404, code: "not_found" });
    const opts = { name: "app", private: true, autoInit: true, defaultBranch: "main" };
    expect(await failure(at(409).createOrgRepo("orch", opts))).toMatchObject({ status: 409, code: "already_exists" });
    const denied = await failure(at(403).getRepo("orch/app"));
    expect(denied).toMatchObject({ status: 403, code: null });
    expect(denied.message).toBe("Gitea GET /repos/orch/app → 403: nope");
  });

  test("unexpected bodies are errors, and no error carries the token", async () => {
    const responses: (() => Response)[] = [
      () => new Response("<html>sign in</html>"),
      () => Response.json({ private: true }),
      () => Response.json({ message: `bad token ${TOKEN}` }, { status: 401 }),
      () => new Response(`${"x".repeat(495)}${TOKEN}`, { status: 502 }),
      () => {
        throw new Error(`connect failed with ${TOKEN}`);
      },
    ];
    for (const respond of responses) {
      const err = await failure(new GiteaApi(URL_BASE, TOKEN, fakeGitea(respond).fetch).getRepo("orch/app"));
      expect(err.message).toStartWith("Gitea GET /repos/orch/app");
      // Also not a prefix of it cut off by the length limit.
      expect(err.message).not.toContain(TOKEN.slice(0, 5));
      expect(err.message.length).toBeLessThan(600);
    }
  });

  test("a redirect (renamed repository) is refused, not followed", async () => {
    const paths: string[] = [];
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname } = new URL(req.url);
        paths.push(pathname);
        return pathname.endsWith("/orch/app") ? Response.redirect("/api/v1/repos/other/app", 301) : Response.json(REPO);
      },
    });
    try {
      const err = await failure(new GiteaApi(`http://127.0.0.1:${server.port}`, TOKEN).getRepo("orch/app"));
      expect(err.code).toBeNull();
      expect(paths).toEqual(["/api/v1/repos/orch/app"]);
    } finally {
      await server.stop(true);
    }
  });
});

const def = (workspace: Record<string, unknown> = {}): FlowDefinition =>
  flowDef({
    workspace: { kind: "github_repo", host: "gitea", repo: "orch/app", ...workspace },
    steps: [{ id: "p", name: "P", kind: "prompt", prompt: "x" }],
  });

describe("gitea runner RPCs", () => {
  type Host = "github" | "gitea";
  const tokenCall = (runId: string, repo = "orch/app", access: "read" | "write" = "write", host: Host = "gitea") =>
    ({ t: "rpc.call", rpcId: "c", method: `${host}.token`, params: { runId, repo, access } }) as RunnerRpcCall;
  const prCall = (runId: string, repo = "orch/app", host: Host = "gitea") =>
    ({
      t: "rpc.call",
      rpcId: "c",
      method: `${host}.createPullRequest`,
      params: { runId, repo, head: "orch/abc", base: null, title: "t", body: "b", draft: false },
    }) as RunnerRpcCall;
  const held = { status: "running", runnerId: "r1" } as const;
  const forbidden = { t: "rpc.result", rpcId: "c", ok: false, error: "forbidden" } as const;

  function setup() {
    const gitea = fakeGitea();
    const github = fakeGitea();
    const deps = testDeps({
      config: { gitea: GITEA },
      giteaFetch: gitea.fetch,
      credentials: new PatCredentials("ghp_secret"),
      fetch: github.fetch,
    });
    return { deps, gitea, github };
  }

  test("a held owner run gets the token with the URL, and opens pull requests, in its own repository", async () => {
    const { deps, gitea } = setup();
    const runId = addRun(deps, { ...held, definition: def({ repo: "Orch/App" }) });
    const token = { t: "rpc.result", rpcId: "c", ok: true, result: { token: TOKEN, url: URL_BASE } } as const;
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId, "orch/app", "read"))).toEqual(token);
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId, "ORCH/APP"))).toEqual(token);
    expect(await handleRunnerRpc(deps, "r1", prCall(runId))).toMatchObject({ ok: true, result: { url: `${URL_BASE}/orch/app/pulls/3`, number: 3 } });
    expect(gitea.calls.at(-1)!.body).toMatchObject({ base: "trunk" });
  });

  test("everything outside that scope is forbidden", async () => {
    const { deps, gitea } = setup();
    const own = addRun(deps, { ...held, definition: def() });
    const cases: [string, string, string][] = [
      ["another runner", "r2", own],
      ["finished run", "r1", addRun(deps, { ...held, status: "cancelled", definition: def() })],
      ["untrusted run", "r1", addRun(deps, { ...held, trust: "untrusted", definition: def() })],
      ["task run", "r1", addRun(deps, { ...held, taskId: addTask(deps), definition: def() })],
      ["local_path run", "r1", addRun(deps, held)],
      ["github workspace", "r1", addRun(deps, { ...held, definition: def({ host: "github" }) })],
    ];
    for (const [label, runner, runId] of cases) {
      expect(await handleRunnerRpc(deps, runner, tokenCall(runId, "orch/app", "read")), label).toEqual(forbidden);
      expect(await handleRunnerRpc(deps, runner, prCall(runId)), label).toEqual(forbidden);
    }
    expect(await handleRunnerRpc(deps, "r1", tokenCall(own, "orch/other", "read"))).toEqual(forbidden);
    expect(await handleRunnerRpc(deps, "r1", prCall(own, "orch/other"))).toEqual(forbidden);
    // The configured organization changed after the run was created.
    const foreign = addRun(deps, { ...held, definition: def({ repo: "acme/app" }) });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(foreign, "acme/app", "read"))).toEqual(forbidden);
    expect(await handleRunnerRpc(deps, "r1", prCall(foreign, "acme/app"))).toEqual(forbidden);
    expect(gitea.calls).toEqual([]);
  });

  test("a task's child run gets the token and pull requests for its own task's scratch repository only", async () => {
    const { deps, gitea } = setup();
    const scratch = (name: string) => ({ repo: `orch/${name}`, url: `${URL_BASE}/orch/${name}`, defaultBranch: "main" });
    const taskId = addTask(deps, { scratchRepo: scratch("scratch-a") });
    addTask(deps, { scratchRepo: scratch("scratch-b") });
    const child = (repo: string, over: Partial<typeof schema.runs.$inferInsert> = {}) =>
      addRun(deps, { ...held, taskId, definition: def({ repo }), ...over });

    const own = child("orch/Scratch-A");
    expect(await handleRunnerRpc(deps, "r1", tokenCall(own, "orch/scratch-a"))).toMatchObject({ ok: true, result: { token: TOKEN } });
    expect(await handleRunnerRpc(deps, "r1", prCall(own, "orch/scratch-a"))).toMatchObject({ ok: true });
    const readOnly = child("orch/scratch-a", { definition: def({ repo: "orch/scratch-a", access: "ro" }) });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(readOnly, "orch/scratch-a", "read"))).toMatchObject({ ok: true });

    gitea.calls.length = 0;
    const refused: [string, string, string][] = [
      ["asks for another task's scratch", own, "orch/scratch-b"],
      ["workspace is another task's scratch", child("orch/scratch-b"), "orch/scratch-b"],
      ["workspace is another org repository", child("orch/app"), "orch/app"],
      ["read-only", readOnly, "orch/scratch-a"],
      ["untrusted", child("orch/scratch-a", { trust: "untrusted" }), "orch/scratch-a"],
      ["ended", child("orch/scratch-a", { status: "failed" }), "orch/scratch-a"],
    ];
    for (const [label, runId, repo] of refused) {
      expect(await handleRunnerRpc(deps, "r1", tokenCall(runId, repo)), label).toEqual(forbidden);
      expect(await handleRunnerRpc(deps, "r1", prCall(runId, repo)), label).toEqual(forbidden);
    }
    expect(gitea.calls).toEqual([]);
  });

  test("read-only access gets a read token only", async () => {
    const { deps, gitea } = setup();
    const runId = addRun(deps, { ...held, definition: def({ access: "ro" }) });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId, "orch/app", "read"))).toMatchObject({ ok: true });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId))).toEqual(forbidden);
    expect(await handleRunnerRpc(deps, "r1", prCall(runId))).toEqual(forbidden);
    expect(gitea.calls).toEqual([]);
  });

  test("a Gitea run gets nothing for the GitHub repository of the same name", async () => {
    const { deps, github } = setup();
    const runId = addRun(deps, { ...held, definition: def() });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId, "orch/app", "read", "github"))).toEqual(forbidden);
    expect(await handleRunnerRpc(deps, "r1", prCall(runId, "orch/app", "github"))).toEqual(forbidden);
    expect(github.calls).toEqual([]);
  });

  test("a stored definition without host stays a GitHub one", async () => {
    const { deps } = setup();
    const current = def({ host: "github" });
    if (current.workspace.kind !== "github_repo") throw new Error("unexpected workspace");
    const { host: _, ...workspace } = current.workspace;
    // Rows written before `host` existed are read back unparsed, so the type promises more than they hold.
    const definition = { ...current, workspace } as FlowDefinition;
    const runId = addRun(deps, { ...held, definition });
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId))).toEqual(forbidden);
    expect(await handleRunnerRpc(deps, "r1", tokenCall(runId, "orch/app", "write", "github"))).toMatchObject({ ok: true, result: { token: "ghp_secret" } });
  });

  test("an unconfigured server says so instead of forbidden", async () => {
    const deps = testDeps();
    const runId = addRun(deps, { ...held, definition: def() });
    for (const call of [tokenCall(runId), prCall(runId)]) {
      expect(await handleRunnerRpc(deps, "r1", call)).toMatchObject({ ok: false, error: expect.stringContaining("Gitea is not configured") });
    }
  });
});

describe("starting and retrying runs on Gitea", () => {
  function client(deps: AppDeps) {
    const app = createApp(deps);
    return async (path: string, body: unknown) => {
      const res = await app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
      return { status: res.status, json: (await res.json()) as { id: string; error?: string } };
    };
  }

  test("a flow can be saved without Gitea configured, but not started", async () => {
    const deps = testDeps();
    const call = client(deps);
    const flow = await call("/api/flows", def());
    expect(flow.status).toBe(201);
    const run = await call(`/api/flows/${flow.json.id}/runs`, { inputs: {} });
    expect(run).toMatchObject({ status: 400, json: { error: expect.stringContaining("Gitea is not configured") } });
  });

  test("the organization check sees the repository an input sets", async () => {
    const deps = testDeps({ config: { gitea: GITEA } });
    const call = client(deps);
    const flow = await call("/api/flows", {
      ...def({ repo: "orch/app" }),
      inputs: [{ key: "repo", label: "Repo", type: "text", required: false }],
      bindings: { "workspace.repo": "repo" },
    });
    const start = (repo: string) => call(`/api/flows/${flow.json.id}/runs`, { inputs: { repo } });
    expect(await start("acme/app")).toMatchObject({ status: 400, json: { error: expect.stringContaining('organization "orch"') } });
    expect((await start("ORCH/other")).status).toBe(201);
    expect((await start("")).status).toBe(201);
  });

  test("retry checks the current config and leaves the run as it was", async () => {
    for (const [config, status] of [
      [{}, 400],
      [{ gitea: { ...GITEA, org: "elsewhere" } }, 400],
      [{ gitea: GITEA }, 200],
    ] as const) {
      const deps = testDeps({ config });
      const runId = addRun(deps, { status: "failed", definition: def() });
      expect((await client(deps)(`/api/runs/${runId}/retry`, {})).status).toBe(status);
      expect(deps.runs.get(runId)!.status).toBe(status === 200 ? "queued" : "failed");
    }
  });
});
