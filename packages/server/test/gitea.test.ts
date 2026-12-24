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

describe("GiteaApi task calls", () => {
  const SHA = "a".repeat(40);
  const BASE_SHA = "b".repeat(40);
  const OLD_SHA = "c".repeat(40);
  const R = "/repos/orch/app";
  const web = (path: string) => `${URL_BASE}/orch/app/${path}`;

  /** Answers `METHOD /path` (without the page query) from `routes`; lists get their items on page 1 only. */
  function setup(routes: Record<string, unknown>) {
    const gitea = fakeGitea((method, url) => {
      const { pathname, searchParams } = new URL(url);
      const key = `${method} ${pathname.replace("/prefix/api/v1", "")}`;
      if (!(key in routes)) return Response.json({ message: "not found" }, { status: 404 });
      const route = routes[key];
      const value: unknown = typeof route === "function" ? route(Number(searchParams.get("page") ?? 1)) : route;
      return value instanceof Response ? value : Response.json(value);
    });
    const paths = () => gitea.calls.map((c) => `${c.method} ${c.url.replace(`${URL_BASE}/api/v1`, "")}`);
    return { api: new GiteaApi(URL_BASE, TOKEN, gitea.fetch, 0), calls: gitea.calls, paths };
  }

  const pull = (over: Record<string, unknown> = {}) => ({
    number: 7,
    html_url: web("pulls/7"),
    title: "feat: x",
    state: "open",
    merged: false,
    draft: false,
    mergeable: true,
    merge_base: BASE_SHA,
    merge_commit_sha: null,
    head: { label: "orch/x", ref: "orch/x", sha: SHA, repo: { full_name: "orch/app" } },
    base: { label: "main", ref: "main", sha: BASE_SHA },
    ...over,
  });
  const branch = (over: Record<string, unknown> = {}) => ({
    name: "main",
    commit: { id: BASE_SHA },
    protected: false,
    required_approvals: 0,
    enable_status_check: false,
    status_check_contexts: [],
    user_can_merge: true,
    effective_branch_protection_name: "",
    ...over,
  });
  const rule = (over: Record<string, unknown> = {}) => ({
    block_on_outdated_branch: false,
    block_on_rejected_reviews: false,
    block_on_official_review_requests: false,
    ignore_stale_approvals: false,
    require_signed_commits: false,
    protected_file_patterns: "",
    ...over,
  });
  const onePage = (items: unknown[]) => (page: number) => (page === 1 ? items : []);
  const statusList = (...states: [context: string, status: string][]) => {
    const items = states.map(([context, status], id) => ({ id, context, status }));
    return (page: number) => ({ statuses: page === 1 && items.length > 0 ? items : null });
  };
  const status = (routes: Record<string, unknown>) => {
    const gitea = setup({
      [`GET ${R}/pulls/7`]: pull(),
      [`GET ${R}/commits/${SHA}/status`]: statusList(),
      [`GET ${R}/branches/main`]: branch(),
      ...routes,
    });
    return gitea.api.getPullStatus("orch/app", 7);
  };

  test("getIssue returns the issue with its comments", async () => {
    const { api } = setup({
      [`GET ${R}/issues/5`]: { number: 5, html_url: web("issues/5"), title: "Bug", body: null },
      [`GET ${R}/issues/5/comments`]: [
        { id: 1, user: { login: "alice" }, body: "me too", created_at: "2026-01-02T03:04:05Z" },
        { id: 2, user: null, body: "gone", created_at: "2026-01-03T03:04:05Z" },
      ],
    });
    expect(await api.getIssue({ repo: "orch/app", number: 5 })).toEqual({
      url: web("issues/5"),
      repo: "orch/app",
      number: 5,
      title: "Bug",
      body: "",
      comments: [
        { author: "alice", body: "me too", createdAt: "2026-01-02T03:04:05Z" },
        { author: null, body: "gone", createdAt: "2026-01-03T03:04:05Z" },
      ],
    });
    expect(await failure(api.getIssue({ repo: "orch/app", number: 6 }))).toMatchObject({ code: "not_found" });
  });

  test("createIssue and createIssueComment post and return the browser URL", async () => {
    const { api, calls } = setup({
      [`POST ${R}/issues`]: { number: 5, html_url: web("issues/5") },
      [`POST ${R}/issues/5/comments`]: { id: 9, html_url: web("issues/5#issuecomment-9") },
    });
    expect(await api.createIssue("orch/app", { title: "Bug", body: "b" })).toEqual({ url: web("issues/5"), number: 5 });
    expect(await api.createIssueComment("orch/app", 5, "hi")).toEqual({ url: web("issues/5#issuecomment-9") });
    expect(calls.map((c) => c.body)).toEqual([{ title: "Bug", body: "b" }, { body: "hi" }]);
  });

  test("isPullRequest tells pull requests from issues; a missing one throws", async () => {
    const { api } = setup({
      [`GET ${R}/issues/5`]: { number: 5, pull_request: null },
      [`GET ${R}/issues/6`]: { number: 6 },
      [`GET ${R}/issues/7`]: { number: 7, pull_request: { merged: false } },
    });
    expect(await api.isPullRequest("orch/app", 5)).toBe(false);
    expect(await api.isPullRequest("orch/app", 6)).toBe(false);
    expect(await api.isPullRequest("orch/app", 7)).toBe(true);
    expect(await failure(api.isPullRequest("orch/app", 8))).toMatchObject({ code: "not_found" });
  });

  test("getDefaultBranch and getBranchSha; a missing branch is null, other failures throw", async () => {
    const { api, paths } = setup({
      [`GET ${R}`]: REPO,
      [`GET ${R}/branches/orch/task-x%231`]: branch({ commit: { id: SHA } }),
      [`GET ${R}/branches/locked`]: () => Response.json({ message: "no" }, { status: 403 }),
    });
    expect(await api.getDefaultBranch("orch/app")).toBe("trunk");
    // Slashes stay separators, everything else is encoded.
    expect(await api.getBranchSha("orch/app", "orch/task-x#1")).toBe(SHA);
    expect(await api.getBranchSha("orch/app", "nope")).toBeNull();
    expect(await failure(api.getBranchSha("orch/app", "locked"))).toMatchObject({ status: 403 });
    const sent = paths().length;
    for (const name of ["../../other/branches/main", "a//b", "."]) await failure(api.getBranchSha("orch/app", name));
    expect(paths()).toHaveLength(sent);
  });

  const create = (api: GiteaApi) => api.createBranch("orch/app", "orch/task-x", SHA);
  test("createBranch branches from the sha and tolerates only an existing branch", async () => {
    const created = setup({ [`POST ${R}/branches`]: branch() });
    await create(created.api);
    expect(created.calls[0]!.body).toEqual({ new_branch_name: "orch/task-x", old_ref_name: SHA });

    const conflict = () => Response.json({ message: "exists" }, { status: 409 });
    await create(setup({ [`POST ${R}/branches`]: conflict, [`GET ${R}/branches/orch/task-x`]: branch() }).api);
    // A 409 about a tag, or about a branch named `orch`.
    expect(await failure(create(setup({ [`POST ${R}/branches`]: conflict }).api))).toMatchObject({ status: 409 });
  });

  test("getPullStatus returns GitHub's shape", async () => {
    expect(await status({ [`GET ${R}/commits/${SHA}/status`]: statusList(["ci", "success"], ["opt", "skipped"]) })).toEqual({
      url: web("pulls/7"),
      number: 7,
      state: "open",
      merged: false,
      draft: false,
      mergeable: true,
      mergeableState: "clean",
      outdated: false,
      head: { ref: "orch/x", sha: SHA, repo: "orch/app" },
      base: { ref: "main", sha: BASE_SHA },
      checks: { state: "success", failing: [], pending: [] },
    });
  });

  test("getPullStatus aggregates commit statuses; failing or unknown ones are never clean", async () => {
    const cases: [ReturnType<typeof statusList>, object, string][] = [
      [statusList(), { state: "none", failing: [], pending: [] }, "clean"],
      [statusList(["a", "success"], ["b", "pending"]), { state: "pending", failing: [], pending: ["b"] }, "unstable"],
      [statusList(["a", "failure"], ["b", "pending"], ["c", "error"]), { state: "failure", failing: ["a", "c"], pending: [] }, "unstable"],
      [statusList(["a", "brand-new"]), { state: "pending", failing: [], pending: ["a"] }, "unstable"],
    ];
    for (const [list, checks, mergeableState] of cases) {
      expect(await status({ [`GET ${R}/commits/${SHA}/status`]: list })).toMatchObject({ checks, mergeableState, mergeable: true });
    }
  });

  test("a failing status on a later page counts, also when the instance's pages are smaller than asked for", async () => {
    const list = (page: number) => ({
      statuses: page <= 3 ? [{ id: page, context: `c${page}`, status: page === 3 ? "failure" : "success" }] : null,
    });
    expect((await status({ [`GET ${R}/commits/${SHA}/status`]: list })).checks).toEqual({ state: "failure", failing: ["c3"], pending: [] });
    const endless = (page: number) => ({ statuses: [{ id: page, context: `c${page}`, status: "success" }] });
    await failure(status({ [`GET ${R}/commits/${SHA}/status`]: endless }));
  });

  test("not mergeable: dirty for a conflict, unknown when none is possible, draft for a draft", async () => {
    const mergeability = async (over: Record<string, unknown>) => {
      const { mergeable, mergeableState } = await status({ [`GET ${R}/pulls/7`]: pull(over) });
      return [mergeable, mergeableState];
    };
    expect(await mergeability({ mergeable: false, merge_base: OLD_SHA })).toEqual([false, "dirty"]);
    expect(await mergeability({ mergeable: false })).toEqual([null, "unknown"]);
    expect(await mergeability({ mergeable: false, merge_base: "" })).toEqual([null, "unknown"]);
    expect(await mergeability({ merge_base: "" })).toEqual([null, "unknown"]);
    expect(await mergeability({ mergeable: false, draft: true })).toEqual([null, "draft"]);
    expect(await mergeability({ mergeable: false, draft: undefined, title: "WIP: x" })).toEqual([null, "draft"]);
    expect(await mergeability({ state: "closed" })).toEqual([null, "unknown"]);
  });

  test("a conflict check that finishes meanwhile is not reported as a conflict", async () => {
    let reads = 0;
    const checking = () => pull(++reads < 2 ? { mergeable: false, merge_base: OLD_SHA } : {});
    expect(await status({ [`GET ${R}/pulls/7`]: checking })).toMatchObject({ mergeable: true, mergeableState: "clean" });
    expect(reads).toBe(2);
  });

  test("a merged PR whose branch was deleted keeps the branch name", async () => {
    const head = { label: "orch/x", ref: "refs/pull/7/head", sha: "", repo: { full_name: "orch/app" } };
    const merged = await status({ [`GET ${R}/pulls/7`]: pull({ state: "closed", merged: true, head }) });
    expect(merged).toMatchObject({ state: "closed", merged: true, mergeable: null, head: { ref: "orch/x" }, checks: { state: "none" } });
    const open = await status({ [`GET ${R}/pulls/7`]: pull({ head: { ...head, repo: null } }) });
    expect(open).toMatchObject({ mergeableState: "unknown", head: { ref: "refs/pull/7/head", repo: null } });
  });

  test("the base branch's protection decides between blocked, behind, unknown and clean", async () => {
    const guarded = (over: Record<string, unknown> = {}) =>
      branch({ protected: true, effective_branch_protection_name: "release/*", ...over });
    const review = (state: string, over: Record<string, unknown> = {}) => ({ id: 1, state, official: true, dismissed: false, stale: false, ...over });
    const cases: [string, string, Record<string, unknown>, Record<string, unknown>?, unknown[]?, [string, string][]?][] = [
      ["no merge permission", "blocked", branch({ user_can_merge: false })],
      ["nothing required", "clean", guarded(), rule()],
      ["rule not readable", "unknown", guarded({ effective_branch_protection_name: "" })],
      ["rule read refused", "unknown", guarded()],
      ["signatures", "unknown", guarded(), rule({ require_signed_commits: true })],
      ["protected files", "unknown", guarded(), rule({ protected_file_patterns: "*.lock" })],
      ["approval missing", "blocked", guarded({ required_approvals: 1 }), rule(), [review("APPROVED", { official: false })]],
      ["approval stale", "blocked", guarded({ required_approvals: 1 }), rule({ ignore_stale_approvals: true }), [review("APPROVED", { stale: true })]],
      ["approved", "clean", guarded({ required_approvals: 1 }), rule(), [review("APPROVED")]],
      ["rejected", "blocked", guarded(), rule({ block_on_rejected_reviews: true }), [review("REQUEST_CHANGES")]],
      ["review requested", "blocked", guarded(), rule({ block_on_official_review_requests: true }), [review("REQUEST_REVIEW")]],
      ["check never reported", "blocked", guarded({ enable_status_check: true, status_check_contexts: ["ci/*"] }), rule(), [], [["lint", "success"]]],
      ["check warns", "blocked", guarded({ enable_status_check: true, status_check_contexts: ["ci/*"] }), rule(), [], [["ci/a", "warning"]]],
      ["check passed", "clean", guarded({ enable_status_check: true, status_check_contexts: ["ci/*"] }), rule(), [], [["ci/a/b (pull_request)", "success"]]],
      ["checks required, none reported", "blocked", guarded({ enable_status_check: true }), rule()],
      ["checks required, one passed", "clean", guarded({ enable_status_check: true }), rule(), [], [["lint", "success"]]],
      ["`!` is literal", "blocked", guarded({ enable_status_check: true, status_check_contexts: ["!ci"] }), rule(), [], [["lint", "success"]]],
      ["optional check failed", "unstable", guarded({ enable_status_check: true, status_check_contexts: ["ci"] }), rule(), [], [["ci", "success"], ["x", "failure"]]],
    ];
    for (const [label, expected, base, protection, reviews = [], statuses = []] of cases) {
      const out = await status({
        [`GET ${R}/branches/main`]: base,
        [`GET ${R}/branch_protections/release%2F*`]: protection ?? (() => Response.json({}, { status: 403 })),
        [`GET ${R}/pulls/7/reviews`]: onePage(reviews),
        [`GET ${R}/commits/${SHA}/status`]: statusList(...statuses),
      });
      expect(out.mergeableState, label).toBe(expected);
      expect(out.mergeable, label).toBe(expected === "unknown" ? null : true);
    }

    const outdated = (over: Record<string, unknown>) =>
      status({
        [`GET ${R}/pulls/7`]: pull({ merge_base: OLD_SHA }),
        [`GET ${R}/branches/main`]: guarded(),
        [`GET ${R}/branch_protections/release%2F*`]: rule(over),
      });
    expect((await outdated({ block_on_outdated_branch: true })).mergeableState).toBe("behind");
    // As on GitHub, an outdated branch only matters when the base requires an up-to-date one.
    expect((await outdated({})).mergeableState).toBe("clean");
  });

  test("an open PR that lacks commits of its base is outdated, also when the protection rule cannot be read", async () => {
    const read = (over: Record<string, unknown>) =>
      status({
        [`GET ${R}/pulls/7`]: pull(over),
        [`GET ${R}/branches/main`]: branch({ protected: true, effective_branch_protection_name: "main" }),
        [`GET ${R}/branch_protections/main`]: () => Response.json({}, { status: 403 }),
      });
    expect(await read({ merge_base: OLD_SHA })).toMatchObject({ mergeableState: "unknown", outdated: true });
    expect(await read({})).toMatchObject({ mergeableState: "unknown", outdated: false });
    expect(await read({ merge_base: "" })).toMatchObject({ mergeableState: "unknown", outdated: false });
    expect(await read({ merge_base: OLD_SHA, state: "closed" })).toMatchObject({ outdated: false });
  });

  test("mergePullRequest squashes the expected head and returns the merge commit", async () => {
    const { api, calls } = setup({
      [`POST ${R}/pulls/7/merge`]: () => new Response(null, { status: 200 }),
      [`GET ${R}/pulls/7`]: pull({ state: "closed", merged: true, merge_commit_sha: OLD_SHA }),
    });
    expect(await api.mergePullRequest("orch/app", 7, { method: "squash", sha: SHA, commitTitle: "T" })).toEqual({ sha: OLD_SHA });
    expect(calls[0]!.body).toEqual({ Do: "squash", head_commit_id: SHA, MergeTitleField: "T" });
    await api.mergePullRequest("orch/app", 7, { method: "squash" });
    expect(calls[2]!.body).toEqual({ Do: "squash" });
  });

  test("a refused merge keeps its 405 or 409; an unreadable merge commit is neither", async () => {
    for (const code of [405, 409]) {
      const { api, calls } = setup({ [`POST ${R}/pulls/7/merge`]: () => Response.json({ message: "head out of date" }, { status: code }) });
      const err = await failure(api.mergePullRequest("orch/app", 7, { method: "squash", sha: SHA }));
      expect(err).toMatchObject({ status: code, code: null });
      expect(calls).toHaveLength(1);
    }
    const { api } = setup({ [`POST ${R}/pulls/7/merge`]: () => new Response(null, { status: 200 }) });
    const err = await failure(api.mergePullRequest("orch/app", 7, { method: "squash" }));
    expect(err.status).toBe(0);
    expect(err.message).toStartWith("Gitea merged orch/app#7");
  });

  test("findOpenPull matches head, base and repository across pages", async () => {
    const item = (number: number, head: string, base: string, repo: string | null) => ({
      id: number,
      number,
      html_url: web(`pulls/${number}`),
      head: { ref: head, repo: repo === null ? null : { full_name: repo } },
      base: { ref: base },
    });
    const pages = [
      [item(1, "orch/x", "main", "fork/app"), item(2, "orch/x", "other", "orch/app")],
      [item(3, "orch/y", "main", "orch/app"), item(4, "orch/x", "main", null), item(5, "orch/x", "main", "Orch/App")],
    ];
    const { api, paths } = setup({ [`GET ${R}/pulls`]: (page: number) => pages[page - 1] ?? [] });
    expect(await api.findOpenPull("orch/app", "orch/x", "main")).toEqual({ number: 5, url: web("pulls/5") });
    expect(paths()).toEqual([1, 2].map((page) => `GET ${R}/pulls?state=open&page=${page}&limit=50`));
    expect(await api.findOpenPull("orch/app", "orch/z", "main")).toBeNull();
  });
});

const def = (workspace: Record<string, unknown> = {}): FlowDefinition =>
  flowDef({
    workspace: { kind: "github_repo", host: "gitea", repo: "orch/app", ...workspace },
    steps: [{ id: "p", name: "P", kind: "prompt", prompt: "x" }],
  });

describe("GiteaApi.getPullDiff", () => {
  const PATCH = Buffer.concat([Buffer.from("diff --git a/x b/x\nGIT binary patch\n"), Buffer.from([0xff, 0x00, 0xfe, 0xe9, 0x0d, 0x0a])]);
  const at = (respond: () => Response) => {
    const gitea = fakeGitea(respond);
    return { api: new GiteaApi(URL_BASE, TOKEN, gitea.fetch), calls: gitea.calls };
  };
  /** `PATCH` in chunks, so without a `Content-Length`. */
  const chunked = () =>
    new Response(
      new ReadableStream({
        start(c) {
          for (const byte of PATCH) c.enqueue(new Uint8Array([byte]));
          c.close();
        },
      }),
    );

  /** Runs `fn` with a client of a server that answers over a real connection. */
  async function served(respond: (req: Request) => Response | Promise<Response>, fn: (api: GiteaApi) => Promise<void>): Promise<void> {
    const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: respond });
    try {
      await fn(new GiteaApi(`http://127.0.0.1:${server.port}`, TOKEN));
    } finally {
      await server.stop(true);
    }
  }

  test("returns the exact bytes of the binary diff", async () => {
    for (const respond of [() => new Response(PATCH), chunked]) {
      const { api, calls } = at(respond);
      expect((await api.getPullDiff("orch/app", 7)).equals(PATCH)).toBe(true);
      expect(calls).toEqual([{ method: "GET", url: `${URL_BASE}/api/v1/repos/orch/app/pulls/7.diff?binary=true`, auth: `token ${TOKEN}`, body: null }]);
    }
    expect(await at(() => new Response("")).api.getPullDiff("orch/app", 7)).toHaveLength(0);
  });

  test("the size limit holds with and without Content-Length", async () => {
    for (const respond of [() => new Response(PATCH, { headers: { "Content-Length": String(PATCH.length) } }), chunked]) {
      expect((await failure(at(respond).api.getPullDiff("orch/app", 7, { maxBytes: PATCH.length - 1 }))).message).toContain("larger than");
      expect(await at(respond).api.getPullDiff("orch/app", 7, { maxBytes: PATCH.length })).toHaveLength(PATCH.length);
    }
  });

  test("anything but a complete patch is an error, and no error carries the token", async () => {
    const responses: (() => Response)[] = [
      () => new Response("<html>sign in</html>\n"),
      () => new Response("diff --git a/x b/x\n+cut o"),
      () => Response.json({ message: `bad token ${TOKEN}` }, { status: 401 }),
      () => new Response(`${"x".repeat(495)}${TOKEN}`, { status: 502 }),
      () => {
        throw new Error(`connect failed with ${TOKEN}`);
      },
    ];
    for (const respond of responses) {
      const err = await failure(at(respond).api.getPullDiff("orch/app", 7));
      expect(err.message).toStartWith("Gitea GET /repos/orch/app/pulls/7.diff");
      expect(err.message).not.toContain(TOKEN.slice(0, 5));
      expect(err.code).toBeNull();
    }
    expect(await failure(at(() => Response.json({ message: "gone" }, { status: 404 })).api.getPullDiff("orch/app", 7))).toMatchObject({ code: "not_found" });
  });

  test("the deadline covers the wait for the response and its body", async () => {
    const stalledBody = () => new Response(new ReadableStream({ start: (c) => c.enqueue(PATCH) }));
    for (const respond of [() => new Promise<Response>(() => {}), stalledBody]) {
      await served(respond, async (api) => {
        expect(await failure(api.getPullDiff("orch/app", 7, { timeoutMs: 100 }))).toMatchObject({ code: "timeout", status: 0 });
      });
    }
  });

  test("a connection dropped mid-body is an error, also right after a newline", async () => {
    for (const head of [`Content-Length: ${PATCH.length + 50}\r\n\r\n`, `Transfer-Encoding: chunked\r\n\r\n${PATCH.length.toString(16)}\r\n`]) {
      const server = Bun.listen({
        port: 0,
        hostname: "127.0.0.1",
        socket: {
          data(socket) {
            socket.write(Buffer.concat([Buffer.from(`HTTP/1.1 200 OK\r\n${head}`), PATCH]));
            socket.end();
          },
        },
      });
      try {
        const err = await failure(new GiteaApi(`http://127.0.0.1:${server.port}`, TOKEN).getPullDiff("orch/app", 7));
        expect(err).toMatchObject({ code: null, message: expect.stringContaining("failed") });
      } finally {
        server.stop(true);
      }
    }
  });

  test("a redirect is refused, not followed", async () => {
    const paths: string[] = [];
    const respond = (req: Request) => {
      paths.push(new URL(req.url).pathname);
      return paths.length === 1 ? Response.redirect("/elsewhere", 302) : new Response(PATCH);
    };
    await served(respond, async (api) => {
      await failure(api.getPullDiff("orch/app", 7));
      expect(paths).toEqual(["/api/v1/repos/orch/app/pulls/7.diff"]);
    });
  });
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

  describe("createPullRequest when creation fails", () => {
    const R = `${URL_BASE}/api/v1/repos/orch/app`;
    /** Gitea's own links, built from a ROOT_URL other than the configured URL. */
    const pull = (number: number, headRepo: string, base = "trunk") => ({
      id: number,
      number,
      html_url: `http://gitea.internal:3000/orch/app/pulls/${number}`,
      head: { ref: "orch/abc", repo: { full_name: headRepo } },
      base: { ref: base },
    });
    /** Creation answers `status`, the lookup `lookup()`. */
    async function create(base: string | null, status: number, lookup: () => Response) {
      const gitea = fakeGitea((method, url) => {
        if (method === "POST") return Response.json({ message: "creation refused" }, { status });
        return url === R ? Response.json(REPO) : lookup();
      });
      const deps = testDeps({ config: { gitea: GITEA }, giteaFetch: gitea.fetch });
      const call = prCall(addRun(deps, { ...held, definition: def() }));
      if (call.method !== "gitea.createPullRequest") throw new Error("unexpected call");
      const result = await handleRunnerRpc(deps, "r1", { ...call, params: { ...call.params, base } });
      return { result, calls: gitea.calls.map((c) => `${c.method} ${c.url}`) };
    }
    const refused = (status: number) => ({ ok: false, error: `Gitea POST /repos/orch/app/pulls → ${status}: creation refused` });
    const LOOKUP = `GET ${R}/pulls?state=open&page=1&limit=50`;

    test("a duplicate returns the open pull request on the configured URL, also for a null base", async () => {
      for (const base of ["trunk", null]) {
        const { result, calls } = await create(base, 409, () =>
          Response.json([pull(8, "bob/app"), pull(6, "orch/app", "other"), pull(7, "orch/app")]),
        );
        expect(result).toEqual({ t: "rpc.result", rpcId: "c", ok: true, result: { url: `${URL_BASE}/orch/app/pulls/7`, number: 7 } });
        expect(calls).toEqual([...(base === null ? [`GET ${R}`] : []), `POST ${R}/pulls`, LOOKUP]);
      }
    });

    test("a 409 without an open pull request of its own, or with a failed lookup, keeps the creation error", async () => {
      const lookups = [
        () => Response.json([]),
        () => Response.json([pull(8, "bob/app")]),
        () => Response.json({ message: "lookup broke" }, { status: 500 }),
      ];
      for (const lookup of lookups) {
        const { result, calls } = await create("trunk", 409, lookup);
        expect(result).toMatchObject(refused(409));
        expect(calls).toContain(LOOKUP);
      }
    });

    test("another creation error fails without a lookup", async () => {
      for (const status of [403, 422, 500]) {
        const { result, calls } = await create("trunk", status, () => Response.json([pull(7, "orch/app")]));
        expect(result).toMatchObject(refused(status));
        expect(calls).toEqual([`POST ${R}/pulls`]);
      }
    });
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
