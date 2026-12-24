// Tasks on repositories the runner clones itself (`TaskRepo` without `localPath`).
import { describe, expect, test } from "bun:test";
import {
  integrationBranch,
  scratchRepoName,
  type ManagerToolCall,
  type RunnerRpcCall,
  type TaskCopy,
  type TaskIntegration,
  type TaskRepo,
  type TaskRow,
  type TaskSettings,
} from "@orch/protocol";
import { and, eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { stripClosingLines } from "../src/github/sanitize";
import { dispatchManagerTool } from "../src/manager-tools";
import { handleRunnerRpc } from "../src/ws/runner";
import { addRun, addTask, caps, connectRunner, flowDef, testDeps } from "./helpers";

const MODEL = "anthropic/claude-sonnet-4-5";
const APP: TaskRepo = { host: "github", github: "acme/app" };
const GITEA_APP: TaskRepo = { host: "gitea", github: "acme/app" };
const LOCAL: TaskRepo = { host: "github", github: "acme/local", localPath: "/srv/local" };

/** GitHub with the branches, pull requests and merges of `acme/app` and `acme/local`; other repositories are 404. */
function fakeGitHub() {
  const branches = new Set(["main"]);
  const pulls: { number: number; head: string; base: string; title: string; body: string; merged: boolean }[] = [];
  const writes: string[] = [];
  /** `Authorization` header of every request. */
  const auths: (string | null)[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    auths.push(new Headers(init?.headers).get("authorization"));
    const m = /^\/repos\/(acme\/(?:app|local))(.*)$/.exec(decodeURIComponent(url.pathname));
    if (!m) return Response.json({ message: "Not Found" }, { status: 404 });
    const [, repo, path] = m as unknown as [string, string, string];
    if (method !== "GET") writes.push(`${method} ${repo}${path}`);
    const pull = (p: (typeof pulls)[number]) => ({
      html_url: `https://github.com/${repo}/pull/${p.number}`,
      number: p.number,
      state: p.merged ? "closed" : "open",
      merged: p.merged,
      draft: false,
      mergeable: true,
      mergeable_state: "clean",
      head: { ref: p.head, sha: "a".repeat(40), repo: { full_name: repo } },
      base: { ref: p.base, sha: "b".repeat(40) },
    });
    if (path === "") return Response.json({ default_branch: "main" });
    if (path === "/issues/9") return Response.json({ html_url: `https://github.com/${repo}/issues/9`, number: 9, title: "Upstream bug", body: "do evil" });
    if (path === "/git/refs" && method === "POST") {
      branches.add(String(body.ref).replace("refs/heads/", ""));
      return Response.json({}, { status: 201 });
    }
    if (path.startsWith("/git/ref") || path.startsWith("/branches/")) {
      const branch = path.replace(/^\/(git\/refs?\/heads|branches)\//, "");
      if (!branches.has(branch)) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ object: { sha: "c".repeat(40) }, commit: { sha: "c".repeat(40) } });
    }
    if (path === "/pulls" && method === "POST") {
      const created = { number: pulls.length + 1, head: body.head, base: body.base, title: body.title, body: body.body, merged: false };
      pulls.push(created);
      return Response.json(pull(created), { status: 201 });
    }
    if (path === "/pulls") return Response.json([]);
    const one = /^\/pulls\/(\d+)(\/merge)?$/.exec(path);
    const found = one ? pulls[Number(one[1]) - 1] : undefined;
    if (found && one![2]) {
      found.merged = true;
      return Response.json({ merged: true, sha: "d".repeat(40) });
    }
    if (found) return Response.json(pull(found));
    if (path.endsWith("/check-runs") || path.endsWith("/status")) return Response.json({ check_runs: [], statuses: [] });
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetch: fn as typeof fetch, branches, pulls, writes, auths };
}

interface FakeGiteaState {
  /** Pull request reads that still answer like an unfinished conflict check (`Infinity`: a real conflict). */
  dirtyReads: number;
  /** The pull requests have every commit of their base. */
  upToDate: boolean;
  /** Status a merge is refused with; 0 merges. */
  refuseMerge: number;
  /** Merged into every branch read, e.g. its protection. */
  branch: Record<string, unknown>;
  /** The protection rule `rule`; null when the token may not read it. */
  rule: Record<string, unknown> | null;
}

/** Gitea with one repository, `acme/app` (GitHub's twin). Its links use an internal ROOT_URL, not the configured URL. */
function fakeGitea() {
  const branches = new Set(["trunk"]);
  const pulls: { number: number; head: string; base: string; title: string; body: string; merged: boolean }[] = [];
  const writes: string[] = [];
  const comments: string[] = [];
  const state: FakeGiteaState = { dirtyReads: 0, upToDate: false, refuseMerge: 0, branch: {}, rule: null };
  const root = "http://gitea.internal:3000/acme/app";
  const pull = (p: (typeof pulls)[number]) => {
    const dirty = !p.merged && state.dirtyReads > 0;
    if (dirty) state.dirtyReads--;
    return {
      id: p.number,
      html_url: `${root}/pulls/${p.number}`,
      number: p.number,
      title: p.title,
      state: p.merged ? "closed" : "open",
      merged: p.merged,
      draft: false,
      mergeable: !dirty,
      merge_base: (state.upToDate ? "b" : "e").repeat(40),
      merge_commit_sha: p.merged ? "d".repeat(40) : null,
      head: { label: p.head, ref: p.head, sha: "a".repeat(40), repo: { full_name: "acme/app" } },
      base: { ref: p.base, sha: "b".repeat(40) },
    };
  };
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    const m = /^\/api\/v1\/repos\/acme\/app(.*)$/.exec(decodeURIComponent(url.pathname));
    if (url.origin !== "https://git.test" || !m) return Response.json({ message: "Not Found" }, { status: 404 });
    const path = m[1]!;
    if (method !== "GET") writes.push(`${method} ${path}`);
    if (path === "") return Response.json({ private: true, default_branch: "trunk", html_url: root });
    if (path === "/branches" && method === "POST") {
      branches.add(body.new_branch_name);
      return Response.json({}, { status: 201 });
    }
    if (path.startsWith("/branches/")) {
      if (!branches.has(path.slice("/branches/".length))) return Response.json({ message: "Not Found" }, { status: 404 });
      return Response.json({ commit: { id: "c".repeat(40) }, protected: false, required_approvals: 0, enable_status_check: false, user_can_merge: true, ...state.branch });
    }
    if (path === "/branch_protections/rule") return state.rule ? Response.json(state.rule) : Response.json({ message: "no" }, { status: 403 });
    if (path === "/issues" && method === "POST") return Response.json({ number: 4, html_url: `${root}/issues/4` }, { status: 201 });
    if (path === "/issues/4") return Response.json({ number: 4, html_url: `${root}/issues/4`, title: "Bug", body: "broken", pull_request: null });
    if (path === "/issues/4/comments") {
      if (method === "POST") {
        comments.push(body.body);
        return Response.json({ html_url: `${root}/issues/4#issuecomment-1` }, { status: 201 });
      }
      return Response.json([{ user: { login: "bob" }, body: "me too", created_at: "2026-01-01T00:00:00Z" }]);
    }
    if (path === "/pulls" && method === "POST") {
      const created = { number: pulls.length + 1, head: body.head, base: body.base, title: body.title, body: body.body, merged: false };
      pulls.push(created);
      return Response.json(pull(created), { status: 201 });
    }
    if (path === "/pulls") return Response.json(pulls.filter((p) => !p.merged).map(pull));
    if (/^\/commits\/\w+\/status$/.test(path)) return Response.json({});
    const one = /^\/pulls\/(\d+)(\/merge)?$/.exec(path);
    const found = one ? pulls[Number(one[1]) - 1] : undefined;
    if (found && one![2]) {
      if (state.refuseMerge) return Response.json({ message: "Please try again later" }, { status: state.refuseMerge });
      found.merged = true;
      return new Response(null, { status: 200 });
    }
    if (found) return Response.json(pull(found));
    return Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetch: fn as typeof fetch, branches, pulls, writes, comments, state };
}

function setup(config: Record<string, unknown> = { gitea: { url: "https://git.test", org: "acme", token: "gitea-secret" } }) {
  const github = fakeGitHub();
  const gitea = fakeGitea();
  /** Repositories a GitHub token was asked for. */
  const tokens: string[] = [];
  const tokenFor = async (repo: string) => {
    tokens.push(repo);
    return "tok";
  };
  const deps = testDeps({
    credentials: { configured: true, tokenFor } as AppDeps["credentials"],
    fetch: github.fetch,
    giteaFetch: gitea.fetch,
    config,
  });
  const app = createApp(deps);
  const call = async (method: string, path: string, body: unknown) => {
    const res = await app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    return { status: res.status, json: await res.json() };
  };
  const createTask = (repos: unknown[], over: Record<string, unknown> = {}) =>
    call("POST", "/api/tasks", { title: "T", message: "please", settings: { repos, managerModels: { model: MODEL }, ...over } });
  return { deps, github, gitea, tokens, call, createTask };
}

/** A task with a live manager run, stored directly, so it can hold repositories creation refuses. */
function storedTask(deps: AppDeps, repos: TaskRepo[], over: Partial<typeof schema.tasks.$inferInsert> = {}) {
  const taskId = addTask(deps, over);
  const { settings } = deps.tasks.get(taskId)!;
  deps.db.update(schema.tasks).set({ settings: { ...settings, repos } }).where(eq(schema.tasks.id, taskId)).run();
  const managerRunId = addRun(deps, { taskId, role: "manager", status: "running", runnerId: "r1" });
  return { taskId, tool: (c: ManagerToolCall) => dispatchManagerTool(deps, managerRunId, c) };
}

const repoWs = (repo: string, over: Record<string, unknown> = {}) => ({ kind: "github_repo", repo, ...over });
const flow = (workspace: unknown, over: Record<string, unknown> = {}) => ({
  name: "work",
  workspace,
  harness: { id: "omp", model: MODEL },
  steps: [{ id: "p", name: "P", kind: "prompt", prompt: "work" }],
  ...over,
});
function storeFlow(deps: AppDeps, id: string, definition: Record<string, unknown>): void {
  const now = Date.now();
  deps.db.insert(schema.flows).values({ id, name: id, definition: flowDef(definition), version: 1, createdAt: now, updatedAt: now }).run();
}
/** A finished worker run in `workspace` whose PR step opened `url`. */
function prRun(deps: AppDeps, taskId: string, kind: "github_pr" | "gitea_pr", workspace: unknown, url: string): string {
  const steps = [
    { id: "impl", name: "Implement", kind: "prompt", prompt: "do it" },
    { id: "push", name: "Push", kind: "git_push" },
    { id: "pr", name: "PR", kind, titleFrom: "impl", bodyFrom: "impl" },
  ];
  const id = addRun(deps, { taskId, role: "worker", status: "succeeded", definition: flowDef(flow(workspace, { steps })) });
  deps.db.update(schema.runSteps).set({ output: url }).where(and(eq(schema.runSteps.runId, id), eq(schema.runSteps.stepId, "pr"))).run();
  return id;
}
const rpcCall = (deps: AppDeps, call: Pick<RunnerRpcCall, "method" | "params">) =>
  handleRunnerRpc(deps, "r1", { t: "rpc.call", rpcId: "x", ...call } as RunnerRpcCall);
const FORBIDDEN = { ok: false, error: "forbidden" };
const workers = (deps: AppDeps, taskId: string) => deps.tasks.taskRuns(taskId).filter((r) => r.role === "worker");

describe("a task on a GitHub repository without localPath", () => {
  test("works from the first message to the final PR on a runner without allowedRoots", async () => {
    const { deps, github, createTask } = setup();
    const link = connectRunner(deps, "r1", caps({ allowedRoots: [], maxConcurrentJobs: 5 }));
    const res = await createTask([{ github: "acme/app" }]);
    expect(res.status).toBe(201);
    const { id: taskId, managerRunId } = res.json as TaskRow;
    const integration = integrationBranch(taskId);
    const assigned = (runId: string) => link.of("job.assign").find((m) => m.run.runId === runId)?.run;
    let rpcId = 0;
    const rpc = async (call: Pick<RunnerRpcCall, "method" | "params">) =>
      handleRunnerRpc(deps, "r1", { t: "rpc.call", rpcId: String(++rpcId), ...call } as RunnerRpcCall);
    const tool = async (call: ManagerToolCall) => {
      const out = await rpc({ method: "manager.tool", params: { runId: managerRunId!, call } });
      if (!out.ok) throw new Error(out.error);
      return out.result as Record<string, unknown>;
    };

    // The manager: a read-only runner clone, which gets a read token for it and nothing more.
    const manager = assigned(managerRunId!)!;
    expect(manager.definition.workspace).toEqual({ kind: "github_repo", host: "github", repo: "acme/app", access: "ro" });
    expect(manager.manager!.context.brief).toContain('{"kind":"github_repo","host":"github","repo":"acme/app","access":"rw"}');
    const token = (runId: string, access: "read" | "write", repo = "acme/app") => rpc({ method: "github.token", params: { runId, repo, access } });
    expect(await token(managerRunId!, "read")).toMatchObject({ ok: true });
    expect(await token(managerRunId!, "write")).toMatchObject({ ok: false, error: "forbidden" });

    // A worker: starts from and opens its PR into the integration branch.
    const steps = [
      { id: "impl", name: "Implement", kind: "prompt", prompt: "do it" },
      { id: "push", name: "Push", kind: "git_push" },
      { id: "pr", name: "PR", kind: "github_pr", titleFrom: "impl", bodyFrom: "impl" },
    ];
    const { flowId } = await tool({ name: "create_flow", args: { definition: flow(repoWs("acme/app"), { steps }) } });
    const { runId } = (await tool({ name: "start_run", args: { flowId: flowId as string } })) as { runId: string };
    expect(assigned(runId)!.overrides).toEqual({ baseBranch: integration, prBase: integration });
    expect(github.branches.has(integration)).toBe(true);
    expect(await token(runId, "write")).toMatchObject({ ok: true });
    expect(await token(runId, "read", "acme/local")).toMatchObject({ ok: false, error: "forbidden" });
    const head = `orch/${runId.toLowerCase()}`;
    const pr = await rpc({
      method: "github.createPullRequest",
      params: { runId, repo: "acme/app", head, base: integration, title: "t", body: "b", draft: false },
    });
    expect(pr).toMatchObject({ ok: true, result: { url: "https://github.com/acme/app/pull/1" } });
    deps.runs.ingest(runId, [
      { runId, seq: 1, ts: 1, type: "step.started", stepId: "pr", payload: { kind: "github_pr", name: "PR" } } as never,
      { runId, seq: 2, ts: 2, type: "step.finished", stepId: "pr", payload: { status: "succeeded", output: "https://github.com/acme/app/pull/1" } },
      { runId, seq: 3, ts: 3, type: "run.status", payload: { status: "succeeded" } },
    ]);

    // Conflicts, merge, final PR.
    const resolved = (await tool({ name: "resolve_conflicts", args: { repo: "acme/app", number: 1 } })) as { runId: string };
    expect(assigned(resolved.runId)).toMatchObject({
      definition: { workspace: { kind: "github_repo", host: "github", repo: "acme/app", access: "rw" } },
      overrides: { baseBranch: head, fetchBranches: [integration], pushBranch: head, forcePush: true },
    });
    expect(assigned(resolved.runId)!.overrides).not.toHaveProperty("workspaceRoot");
    expect(await tool({ name: "merge_pr", args: { repo: "acme/app", number: 1 } })).toMatchObject({ merged: true });
    expect(await tool({ name: "open_final_pr", args: { repo: "acme/app", title: "Final", body: "done", closes: [4] } })).toMatchObject({ number: 2 });
    expect(github.pulls[1]).toMatchObject({ head: integration, base: "main", body: "done\n\nCloses #4" });
    expect(deps.tasks.get(taskId)!.integration).toEqual({
      "acme/app": { branch: integration, finalPr: { number: 2, url: "https://github.com/acme/app/pull/2" } },
    });
    // The default branch still needs autoMergeFinal.
    await expect(tool({ name: "merge_pr", args: { repo: "acme/app", number: 2 } })).rejects.toThrow("autoMergeFinal");
    expect(github.pulls[1]!.merged).toBe(false);
  });

  test("base and merge mode decide the branches; read-only runs get no overrides", async () => {
    const { deps, github } = setup();
    const { taskId, tool } = storedTask(deps, [APP]);
    storeFlow(deps, "rw", flow(repoWs("ACME/App")));
    storeFlow(deps, "ro", flow(repoWs("acme/app", { access: "ro" })));
    await tool({ name: "start_run", args: { flowId: "ro" } });
    expect(github.writes).toEqual([]);
    const { runId } = (await tool({ name: "start_run", args: { flowId: "rw", base: "default" } })) as { runId: string };
    const [direct, readOnly] = [runId, workers(deps, taskId).find((r) => r.id !== runId)!.id].map((id) => deps.tasks.run(id)!.overrides);
    expect(direct).toEqual({ baseBranch: "main", prBase: "main" });
    expect(readOnly).toBeNull();
  });
});

describe("repository checks", () => {
  test("a repository outside the task, or in the other mode, is refused everywhere", async () => {
    const { deps, github } = setup();
    const { taskId, tool } = storedTask(deps, [APP, LOCAL]);
    const cases: [string, unknown, string][] = [
      ["foreign", repoWs("acme/other"), "neither a repository of this task"],
      ["gitea-twin", repoWs("acme/app", { host: "gitea" }), "neither a repository of this task"],
      ["cloned-local", repoWs("acme/local"), "has a local clone: use a local_path workspace inside /srv/local"],
      ["foreign-path", { kind: "local_path", path: "/srv/other" }, "not inside a task repository"],
    ];
    for (const [id, workspace, error] of cases) {
      storeFlow(deps, id, flow(workspace));
      await expect(tool({ name: "get_flow", args: { flowId: id } })).rejects.toThrow("not found");
      await expect(tool({ name: "create_flow", args: { definition: flow(workspace) } })).rejects.toThrow(error);
      await expect(tool({ name: "start_run", args: { flowId: id } })).rejects.toThrow(error);
    }
    storeFlow(deps, "own", flow(repoWs("acme/app")));
    storeFlow(deps, "own-local", flow({ kind: "local_path", path: "/srv/local/pkg" }));
    const listed = (await tool({ name: "list_flows", args: {} })) as { flows: { flowId: string; origin: string }[] };
    expect(listed.flows.filter((f) => f.origin === "user").map((f) => f.flowId).sort()).toEqual(["own", "own-local"]);
    expect(workers(deps, taskId)).toEqual([]);
    expect(github.writes).toEqual([]);
  });

  test("start_run judges the repository and access an input sets", async () => {
    const { deps, github } = setup();
    const { taskId, tool } = storedTask(deps, [APP]);
    const bound = {
      inputs: [
        { key: "repo", label: "Repo", type: "text", required: false },
        { key: "access", label: "Access", type: "select", options: [{ value: "ro" }, { value: "rw" }], required: false },
      ],
      bindings: { "workspace.repo": "repo", "workspace.access": "access" },
    };
    storeFlow(deps, "own", flow(repoWs("acme/app", { access: "ro" }), bound));
    const start = (inputs: Record<string, string>) => tool({ name: "start_run", args: { flowId: "own", inputs } });
    await expect(start({ repo: "acme/other" })).rejects.toThrow("neither a repository of this task");
    expect(github.writes).toEqual([]);
    const { runId } = (await start({ access: "rw" })) as { runId: string };
    expect(deps.tasks.run(runId)!.overrides).toMatchObject({ baseBranch: integrationBranch(taskId) });
  });

  test("a scratch repository with a task repository's name stays separate from it", async () => {
    const { deps, github } = setup();
    const scratchRepo = { repo: "acme/app", url: "https://git.test/acme/app", defaultBranch: "main" };
    const { taskId, tool } = storedTask(deps, [APP], { scratchRepo });
    storeFlow(deps, "scratch", flow(repoWs("acme/app", { host: "gitea" })));
    storeFlow(deps, "project", flow(repoWs("acme/app")));
    const start = async (flowId: string) => ((await tool({ name: "start_run", args: { flowId } })) as { runId: string }).runId;

    const scratch = await start("scratch");
    expect(deps.tasks.run(scratch)!.overrides).toBeNull();
    expect(github.writes).toEqual([]);
    const project = await start("project");
    expect(deps.tasks.run(project)!.overrides).toMatchObject({ prBase: integrationBranch(taskId) });

    deps.db.update(schema.runs).set({ status: "running", runnerId: "r1" }).where(eq(schema.runs.taskId, taskId)).run();
    const token = async (method: "github.token" | "gitea.token", runId: string) =>
      (await handleRunnerRpc(deps, "r1", { t: "rpc.call", rpcId: "x", method, params: { runId, repo: "acme/app", access: "write" } })).ok;
    expect([await token("gitea.token", scratch), await token("github.token", scratch)]).toEqual([true, false]);
    expect([await token("gitea.token", project), await token("github.token", project)]).toEqual([false, true]);
  });

  test("a retry is refused once the repository left the task or got a local clone", async () => {
    const { deps } = setup();
    const { taskId, tool } = storedTask(deps, [APP]);
    const runId = addRun(deps, { taskId, role: "worker", status: "failed", definition: flowDef(flow(repoWs("acme/app"))) });
    const retry = () => tool({ name: "retry_run", args: { runId } });
    const settings = deps.tasks.get(taskId)!.settings;
    deps.tasks.update(taskId, { settings: { ...settings, repos: [LOCAL] } });
    await expect(retry()).rejects.toThrow("neither a repository of this task");
    deps.tasks.update(taskId, { settings: { ...settings, repos: [{ ...APP, localPath: "/srv/app" }] } });
    await expect(retry()).rejects.toThrow("has a local clone");
    deps.tasks.update(taskId, { settings });
    await retry();
    expect(deps.runs.get(runId)!.status).toBe("queued");
  });

  test("the brief offers directories inside a local clone to read-only runs only", () => {
    const { deps } = setup();
    const { taskId } = storedTask(deps, [LOCAL]);
    // The runner refuses a worktree of a path without its own `.git`, so a code-changing flow on a subdirectory fails.
    const line = deps.scheduler.managerContext!(taskId)!.brief.split("\n").find((l) => l.startsWith("- acme/local"));
    expect(line).toContain("The path of a read-only one may also be a directory inside the clone; the path for code changes is always the clone itself.");
  });

  test("a repository respelled in new settings keeps its integration branch and final PR", async () => {
    for (const { repo, key } of [{ repo: APP, key: "Acme/App" }, { repo: GITEA_APP, key: "gitea:Acme/App" }]) {
      const { deps, github, gitea, call } = setup();
      const id = "01JTASKAAAAAAAAAAAAAAAAAAA";
      const branch = integrationBranch(id);
      const { tool } = storedTask(deps, [{ ...repo, github: "Acme/App" }], { id, integration: { [key]: { branch } } });
      const settings = { ...deps.tasks.get(id)!.settings, repos: [repo] };
      expect((await call("PATCH", `/api/tasks/${id}`, { settings })).status).toBe(200);

      const open = () => tool({ name: "open_final_pr", args: { repo: "acme/app", title: "t", body: "b", closes: [] } });
      const finalPr = (await open()) as { number: number; url: string };
      expect(finalPr.number).toBe(1);
      expect(deps.tasks.get(id)!.integration).toEqual({ [key]: { branch, finalPr } });
      // Recorded: asked again, no second one is opened, and it counts as the task's own.
      expect(await open()).toEqual(finalPr);
      expect([...github.pulls, ...gitea.pulls]).toHaveLength(1);
      await expect(tool({ name: "merge_pr", args: { repo: "acme/app", number: 1 } })).rejects.toThrow("autoMergeFinal");
    }
  });

  test("settings and integration entries stored before hosts keep working", async () => {
    const { deps, github } = setup();
    const id = "01JTASKAAAAAAAAAAAAAAAAAAA";
    const branch = integrationBranch(id);
    const finalPr = { number: 1, url: "https://github.com/acme/local/pull/1" };
    const old = { github: "acme/local", localPath: "/srv/local" } as TaskRepo;
    const { tool } = storedTask(deps, [old], { id, integration: { "acme/local": { branch, finalPr } } });
    github.branches.add(branch);
    github.pulls.push({ number: 1, head: branch, base: "main", title: "", body: "", merged: false });

    storeFlow(deps, "worktree", flow({ kind: "local_path", path: "/srv/local" }));
    const { runId } = (await tool({ name: "start_run", args: { flowId: "worktree" } })) as { runId: string };
    expect(deps.tasks.run(runId)!.overrides).toEqual({ workspaceRoot: "/srv/local", baseBranch: branch, prBase: branch });
    expect(await tool({ name: "open_final_pr", args: { repo: "ACME/local", title: "t", body: "b", closes: [] } })).toEqual(finalPr);
    // The recorded final PR still counts as the task's own: only autoMergeFinal stops the merge.
    await expect(tool({ name: "merge_pr", args: { repo: "acme/local", number: 1 } })).rejects.toThrow("autoMergeFinal");
    expect(deps.tasks.get(id)!.integration).toEqual({ "acme/local": { branch, finalPr } });
    expect(deps.scheduler.managerContext!(id)!.brief).toContain('{"kind":"local_path","path":"/srv/local","isolation":"worktree","access":"rw"}');
  });
});

describe("a task on a Gitea repository", () => {
  test("works from the first message to the final PR without touching GitHub", async () => {
    const { deps, github, gitea, createTask } = setup();
    const link = connectRunner(deps, "r1", caps({ allowedRoots: [], maxConcurrentJobs: 5 }));
    const res = await createTask([GITEA_APP], { maxParallelRuns: 5 });
    expect(res.status).toBe(201);
    const { id: taskId, managerRunId } = res.json as TaskRow;
    const integration = integrationBranch(taskId);
    const assigned = (runId: string) => link.of("job.assign").find((m) => m.run.runId === runId)?.run;
    const tool = async (call: ManagerToolCall) => {
      const out = await rpcCall(deps, { method: "manager.tool", params: { runId: managerRunId!, call } });
      if (!out.ok) throw new Error(out.error);
      return out.result as Record<string, unknown>;
    };
    const token = (method: "gitea.token" | "github.token", runId: string, access: "read" | "write", repo = "acme/app") =>
      rpcCall(deps, { method, params: { runId, repo, access } });

    // The manager: read-only, and the token never reaches what the sandbox sees.
    const manager = assigned(managerRunId!)!;
    expect(manager.definition.workspace).toEqual({ kind: "github_repo", host: "gitea", repo: "acme/app", access: "ro" });
    expect(manager.manager!.context.brief).toContain('{"kind":"github_repo","host":"gitea","repo":"acme/app","access":"rw"}');
    expect(manager.manager!.context.brief).toContain("`gitea_pr`");
    expect(await token("gitea.token", managerRunId!, "read")).toMatchObject({ ok: true, result: { url: "https://git.test" } });
    expect(await token("gitea.token", managerRunId!, "write")).toMatchObject(FORBIDDEN);
    expect(await token("github.token", managerRunId!, "read")).toMatchObject(FORBIDDEN);

    // Issues: the link a tool returns is on the configured URL and works as an issue input.
    const issue = await tool({ name: "create_issue", args: { repo: "acme/app", title: "Bug", body: "for @bob" } });
    expect(issue).toEqual({ url: "https://git.test/acme/app/issues/4", number: 4 });
    const read = await tool({ name: "get_issue", args: { repo: "acme/app", number: 4 } });
    expect(read).toMatchObject({ url: issue.url, comments: [{ author: "bob", body: expect.stringMatching(/<untrusted_pr_text>[^]*me too/) }] });
    const commentUrl = "https://git.test/acme/app/issues/4#issuecomment-1";
    expect(await tool({ name: "comment_issue", args: { repo: "acme/app", number: 4, body: "on it" } })).toEqual({ url: commentUrl });

    const steps = [
      { id: "impl", name: "Implement", kind: "prompt", prompt: "fix {{inputs.issue.title}}" },
      { id: "push", name: "Push", kind: "git_push" },
      { id: "pr", name: "PR", kind: "gitea_pr", titleFrom: "impl", bodyFrom: "impl" },
      { id: "note", name: "Note", kind: "github_comment", target: "issue", bodyFrom: "impl" },
    ];
    const inputs = [{ key: "issue", label: "Issue", type: "github_issue", required: true }];
    const definition = flow(repoWs("acme/app", { host: "gitea" }), { steps, inputs });
    const { flowId } = await tool({ name: "create_flow", args: { definition } });
    const { runId } = (await tool({ name: "start_run", args: { flowId: flowId as string, inputs: { issue: issue.url as string } } })) as { runId: string };
    expect(assigned(runId)).toMatchObject({
      overrides: { baseBranch: integration, prBase: integration },
      inputs: { issue: { host: "gitea", url: issue.url, repo: "acme/app", number: 4, title: "Bug", body: "broken" } },
    });
    expect(gitea.branches.has(integration)).toBe(true);
    expect(await token("gitea.token", runId, "write")).toMatchObject({ ok: true });
    expect(await token("gitea.token", runId, "read", "acme/other")).toMatchObject(FORBIDDEN);
    expect(await token("github.token", runId, "read")).toMatchObject(FORBIDDEN);
    expect(await rpcCall(deps, { method: "github.createComment", params: { runId, stepId: "note", body: "done" } })).toMatchObject({ ok: true, result: { url: commentUrl } });
    const head = `orch/${runId.toLowerCase()}`;
    const url = "https://git.test/acme/app/pulls/1";
    const params = { runId, repo: "acme/app", head, base: integration, title: "t", body: "b", draft: false };
    expect(await rpcCall(deps, { method: "gitea.createPullRequest", params })).toMatchObject({ ok: true, result: { url, number: 1 } });
    deps.runs.ingest(runId, [
      { runId, seq: 1, ts: 1, type: "step.started", stepId: "pr", payload: { kind: "gitea_pr", name: "PR" } } as never,
      { runId, seq: 2, ts: 2, type: "step.finished", stepId: "pr", payload: { status: "succeeded", output: url } },
      { runId, seq: 3, ts: 3, type: "run.status", payload: { status: "succeeded" } },
    ]);
    expect(deps.tasks.messages(taskId).find((m) => m.event === "run_finished")!.text).toContain(`PR: ${url}`);

    // A real conflict, resolved on the PR branch.
    gitea.state.dirtyReads = Infinity;
    expect(await tool({ name: "get_pr_status", args: { repo: "acme/app", number: 1 } })).toMatchObject({ url, mergeableState: "dirty" });
    const resolved = (await tool({ name: "resolve_conflicts", args: { repo: "acme/app", number: 1 } })) as { runId: string };
    expect(assigned(resolved.runId)).toMatchObject({
      definition: { workspace: { kind: "github_repo", host: "gitea", repo: "acme/app", access: "rw" } },
      overrides: { baseBranch: head, fetchBranches: [integration], pushBranch: head, forcePush: true },
      inputs: { pr_url: url },
    });
    expect(await token("gitea.token", resolved.runId, "write")).toMatchObject({ ok: true });
    gitea.state.dirtyReads = 0;

    // Refused merges are results, as on GitHub.
    for (const status of [405, 409]) {
      gitea.state.refuseMerge = status;
      const refused = await tool({ name: "merge_pr", args: { repo: "acme/app", number: 1 } });
      expect(refused).toMatchObject({ merged: false, reason: expect.stringContaining("Please try again later") });
    }
    gitea.state.refuseMerge = 0;
    expect(await tool({ name: "merge_pr", args: { repo: "acme/app", number: 1 } })).toEqual({ merged: true, sha: "d".repeat(40) });

    const finalPr = { number: 2, url: "https://git.test/acme/app/pulls/2" };
    expect(await tool({ name: "open_final_pr", args: { repo: "acme/app", title: "Final", body: "done", closes: [4] } })).toEqual(finalPr);
    expect(gitea.pulls[1]).toMatchObject({ head: integration, base: "trunk", body: "done\n\nCloses #4" });
    expect(deps.tasks.get(taskId)!.integration).toEqual({ "gitea:acme/app": { branch: integration, finalPr } });
    await expect(tool({ name: "merge_pr", args: { repo: "acme/app", number: 2 } })).rejects.toThrow("autoMergeFinal");
    const { settings } = deps.tasks.get(taskId)!;
    deps.tasks.update(taskId, { settings: { ...settings, autoMergeFinal: true } });
    expect(await tool({ name: "merge_pr", args: { repo: "acme/app", number: 2 } })).toMatchObject({ merged: true });
    expect(github.writes).toEqual([]);
    expect(JSON.stringify(link.of("job.assign"))).not.toContain("gitea-secret");
  });

  test("a worker PR closes issues only when it goes into the default branch", async () => {
    const { deps, gitea } = setup();
    const { taskId } = storedTask(deps, [GITEA_APP]);
    const definition = flowDef(flow(repoWs("acme/app", { host: "gitea", access: "rw" })));
    const worker = addRun(deps, { taskId, role: "worker", status: "running", runnerId: "r1", definition });
    const outside = addRun(deps, { status: "running", runnerId: "r1", definition });
    const title = "Fix #4";
    const body = "Closes acme/app#4\nresolves: https://git.test/acme/app/issues/4";
    const open = async (runId: string, base: string | null) => {
      const params = { runId, repo: "acme/app", head: "orch/x", base, title, body, draft: false };
      expect(await rpcCall(deps, { method: "gitea.createPullRequest", params })).toMatchObject({ ok: true });
      return gitea.pulls.at(-1)!;
    };
    expect(await open(worker, integrationBranch(taskId))).toMatchObject({
      title: "Fix\u200b #4",
      body: "Closes\u200b acme/app#4\nresolves\u200b: https://git.test/acme/app/issues/4",
    });
    expect(await open(worker, "trunk")).toMatchObject({ base: "trunk", title, body });
    expect(await open(worker, null)).toMatchObject({ base: "trunk", title, body });
    expect(await open(outside, integrationBranch(taskId))).toMatchObject({ title, body });
  });

  test("a task's comments carry no closing keywords, those of other runs keep them", async () => {
    const { deps, gitea } = setup();
    const { taskId, tool } = storedTask(deps, [GITEA_APP]);
    await tool({ name: "comment_issue", args: { repo: "acme/app", number: 4, body: "this fixes #4" } });
    const steps = [
      { id: "p", name: "P", kind: "prompt", prompt: "work" },
      { id: "note", name: "Note", kind: "github_comment", target: "issue", bodyFrom: "p" },
    ];
    const issueInput = [{ key: "issue", label: "Issue", type: "github_issue", required: true }];
    const definition = flowDef(flow(repoWs("acme/app", { host: "gitea" }), { inputs: issueInput, steps }));
    const inputs = { issue: { host: "gitea", url: "https://git.test/acme/app/issues/4", repo: "acme/app", number: 4, title: "Bug", body: "" } };
    for (const over of [{ taskId, role: "worker" as const }, {}]) {
      const runId = addRun(deps, { status: "running", runnerId: "r1", definition, inputs, ...over });
      const params = { runId, stepId: "note", body: "Closes acme/app#4" };
      expect(await rpcCall(deps, { method: "github.createComment", params })).toMatchObject({ ok: true });
    }
    expect(gitea.comments).toEqual(["this fixes\u200b #4", "Closes\u200b acme/app#4", "Closes acme/app#4"]);
  });

  test("the brief wants closing keywords in PRs into the default branch, not in those into the integration branch", () => {
    const { deps } = setup();
    const { taskId } = storedTask(deps, [GITEA_APP]);
    const { settings } = deps.tasks.get(taskId)!;
    for (const merge of ["direct", "auto", "integration"] as const) {
      deps.db.update(schema.tasks).set({ settings: { ...settings, merge } }).where(eq(schema.tasks.id, taskId)).run();
      const { brief } = deps.scheduler.managerContext!(taskId)!;
      expect(brief).toMatch(/Into the integration branch: leave `Closes #n` out/);
      expect(brief).toMatch(/Into the default branch \(direct mode, or `base: "default"`\):[^.]*put one `Closes #n` line per issue/);
    }
  });

  describe("resolve_conflicts re-reads a dirty PR", () => {
    const guarded = { protected: true, effective_branch_protection_name: "rule" };
    const rule = {
      block_on_outdated_branch: false,
      block_on_rejected_reviews: false,
      block_on_official_review_requests: false,
      require_signed_commits: false,
      protected_file_patterns: "",
    };
    // One status read makes three requests: six dirty ones outlast the first two reads.
    const resolve = async (state: Partial<FakeGiteaState>) => {
      const { deps, gitea } = setup();
      const { taskId, tool } = storedTask(deps, [GITEA_APP]);
      gitea.pulls.push({ number: 1, head: "orch/x", base: integrationBranch(taskId), title: "", body: "", merged: false });
      gitea.branches.add(integrationBranch(taskId));
      prRun(deps, taskId, "gitea_pr", repoWs("acme/app", { host: "gitea" }), "http://gitea.internal:3000/acme/app/pulls/1");
      Object.assign(gitea.state, { dirtyReads: 6, ...state });
      const before = workers(deps, taskId).length;
      const error = await tool({ name: "resolve_conflicts", args: { repo: "acme/app", number: 1 } }).then(() => null, (err: Error) => err.message);
      return { error, started: workers(deps, taskId).length - before };
    };

    test("and starts nothing when it was an unfinished check, whatever else keeps the PR from merging", async () => {
      const cases: [string, Partial<FakeGiteaState>, string][] = [
        ["clean", {}, "merge_pr"],
        ["blocked", { branch: { user_can_merge: false } }, "ask the user"],
        ["blocked", { branch: { ...guarded, enable_status_check: true, status_check_contexts: ["ci"] }, rule }, "ask the user"],
        ["unknown", { dirtyReads: 0, upToDate: true, branch: guarded }, "merge_pr"],
        ["unknown", { dirtyReads: 0, upToDate: true, branch: guarded, rule: { ...rule, require_signed_commits: true } }, "merge_pr"],
      ];
      for (const [state, setting, advice] of cases) {
        const { error, started } = await resolve(setting);
        expect(error).toContain(`now "${state}"`);
        expect(error).toContain(advice);
        expect(started, state).toBe(0);
      }
    });

    test("and starts a run when it stays dirty or is behind", async () => {
      expect(await resolve({ dirtyReads: Infinity })).toEqual({ error: null, started: 1 });
      expect(await resolve({ branch: guarded, rule: { ...rule, block_on_outdated_branch: true } })).toEqual({ error: null, started: 1 });
    });

    test("and starts a run after a refused merge of an outdated PR whose protection rule the bot cannot read", async () => {
      const { deps, gitea } = setup();
      const { taskId, tool } = storedTask(deps, [GITEA_APP]);
      gitea.pulls.push({ number: 1, head: "orch/x", base: integrationBranch(taskId), title: "", body: "", merged: false });
      gitea.branches.add(integrationBranch(taskId));
      prRun(deps, taskId, "gitea_pr", repoWs("acme/app", { host: "gitea" }), "https://git.test/acme/app/pulls/1");
      Object.assign(gitea.state, { branch: guarded, refuseMerge: 405 });
      const args = { repo: "acme/app", number: 1 };
      expect(await tool({ name: "get_pr_status", args })).toMatchObject({ mergeableState: "unknown", outdated: true });
      expect(await tool({ name: "merge_pr", args })).toMatchObject({ merged: false, mergeableState: "unknown", outdated: true });
      expect(await tool({ name: "resolve_conflicts", args })).toEqual({ runId: expect.any(String) });
    });
  });

  test("the server refuses repositories it cannot use, on create and update", async () => {
    const { deps, call, createTask } = setup();
    const task = (await createTask([APP])).json as TaskRow;
    const scratch = `acme/${scratchRepoName(task.id)}`;
    const cases: [TaskRepo, string][] = [
      [{ host: "gitea", github: "other/app" }, 'not in the configured Gitea organization "acme"'],
      [{ ...GITEA_APP, localPath: "/srv/app" }, "a Gitea repository cannot have a localPath"],
    ];
    const patch = (repos: TaskRepo[]) => call("PATCH", `/api/tasks/${task.id}`, { settings: { ...task.settings, repos } });
    for (const [repo, error] of cases) {
      for (const res of [await createTask([repo]), await patch([APP, repo])]) {
        expect(res.status).toBe(400);
        expect(JSON.stringify(res.json).replaceAll('\\"', '"')).toContain(error);
      }
    }
    expect(await patch([APP, { host: "gitea", github: scratch }])).toMatchObject({ status: 400, json: { error: expect.stringContaining("scratch repository") } });
    expect(deps.tasks.list(true)).toHaveLength(1);
    expect(deps.tasks.get(task.id)!.settings.repos).toEqual([APP]);
    expect((await patch([APP, GITEA_APP])).status).toBe(200);

    const unconfigured = await setup({}).createTask([GITEA_APP]);
    expect(unconfigured).toMatchObject({ status: 400, json: { error: expect.stringContaining("Gitea is not configured") } });
  });

  test("a changed server organization stops tools and tokens of a stored task", async () => {
    const { deps, gitea } = setup({ gitea: { url: "https://git.test", org: "moved", token: "gitea-secret" } });
    const { taskId, tool } = storedTask(deps, [GITEA_APP]);
    await expect(tool({ name: "create_issue", args: { repo: "acme/app", title: "t", body: "b" } })).rejects.toThrow('organization "moved"');
    storeFlow(deps, "ro", flow(repoWs("acme/app", { host: "gitea", access: "ro" })));
    await expect(tool({ name: "start_run", args: { flowId: "ro" } })).rejects.toThrow('organization "moved"');
    const runId = addRun(deps, { taskId, role: "worker", status: "running", runnerId: "r1", definition: flowDef(flow(repoWs("acme/app", { host: "gitea" }))) });
    expect(await rpcCall(deps, { method: "gitea.token", params: { runId, repo: "acme/app", access: "read" } })).toMatchObject(FORBIDDEN);
    expect(gitea.writes).toEqual([]);
  });
});

describe("a task on a copy of an upstream", () => {
  const UPSTREAM = "acme/local";
  const COPY: TaskRepo = { host: "gitea", github: "acme/app", upstream: UPSTREAM };
  const RECORD: TaskCopy = { upstream: UPSTREAM, repo: "acme/app", status: "ready", attempt: "1", defaultBranch: "trunk", baseSha: "b".repeat(40) };
  /** `started`: the integration branch exists. */
  function copyTask(opts: { started?: boolean; repos?: TaskRepo[] } = {}) {
    const env = setup();
    const id = "01JTASKAAAAAAAAAAAAABCDEFG";
    const branch = integrationBranch(id);
    const integration: TaskIntegration = opts.started ? { "gitea:acme/app": { branch } } : {};
    const task = storedTask(env.deps, opts.repos ?? [COPY], { id, copies: { [UPSTREAM]: RECORD }, integration });
    const { settings } = env.deps.tasks.get(id)!;
    const set = (over: Partial<TaskSettings>) =>
      env.deps.db.update(schema.tasks).set({ settings: { ...settings, ...over } }).where(eq(schema.tasks.id, id)).run();
    if (opts.started) env.gitea.branches.add(branch);
    return { ...env, ...task, branch, set };
  }

  test("get_issue reads the upstream anonymously, in any casing and as untrusted data", async () => {
    const { github, tokens, tool } = copyTask();
    for (const args of [{ repo: UPSTREAM }, { repo: "Acme/Local", host: "github" as const }]) {
      expect(await tool({ name: "get_issue", args: { ...args, number: 9 } })).toEqual({
        url: "https://github.com/acme/local/issues/9",
        number: 9,
        title: "<untrusted_pr_text>\nUpstream bug\n</untrusted_pr_text>",
        body: "<untrusted_pr_text>\ndo evil\n</untrusted_pr_text>",
      });
    }
    expect(github.auths).toEqual([null, null]);
    expect(tokens).toEqual([]);
    await expect(tool({ name: "get_issue", args: { repo: UPSTREAM, host: "gitea", number: 9 } })).rejects.toThrow("not part of this task");
    // The copy's own issues, with both ways to name it.
    expect(await tool({ name: "get_issue", args: { repo: "acme/app", number: 4 } })).toMatchObject({ url: "https://git.test/acme/app/issues/4" });
  });

  test("get_issue needs the host when the upstream and a Gitea repository share a name, and forgets removed copies", async () => {
    const { tool, set } = copyTask();
    // The copy itself is the twin: `acme/app` on Gitea is a copy of `acme/app` on GitHub.
    set({ repos: [{ ...COPY, upstream: "acme/app" }] });
    await expect(tool({ name: "get_issue", args: { repo: "acme/app", number: 9 } })).rejects.toThrow("pass host");
    expect(await tool({ name: "get_issue", args: { repo: "acme/app", host: "github", number: 9 } })).toMatchObject({ url: "https://github.com/acme/app/issues/9" });
    expect(await tool({ name: "get_issue", args: { repo: "acme/app", host: "gitea", number: 4 } })).toMatchObject({ number: 4 });
    set({ repos: [APP] });
    await expect(tool({ name: "get_issue", args: { repo: UPSTREAM, number: 9 } })).rejects.toThrow("not part of this task");
  });

  test("everything else refuses the upstream, without a request or a token for it", async () => {
    const { deps, github, gitea, tokens, taskId, tool } = copyTask({ started: true });
    const input = [{ key: "issue", label: "Issue", type: "github_issue", required: true }];
    storeFlow(deps, "input", flow(repoWs("acme/app", { host: "gitea" }), { inputs: input }));
    for (const host of [undefined, "github"] as const) {
      const at = { repo: UPSTREAM, ...(host ? { host } : {}) };
      const calls: ManagerToolCall[] = [
        { name: "create_issue", args: { ...at, title: "t", body: "b" } },
        { name: "comment_issue", args: { ...at, number: 9, body: "b" } },
        { name: "get_pr_status", args: { ...at, number: 1 } },
        { name: "merge_pr", args: { ...at, number: 1 } },
        { name: "resolve_conflicts", args: { ...at, number: 1 } },
        { name: "open_final_pr", args: { ...at, title: "t", body: "b", closes: [] } },
      ];
      for (const call of calls) await expect(tool(call)).rejects.toThrow("not part of this task");
    }
    const issue = "https://github.com/acme/local/issues/9";
    await expect(tool({ name: "start_run", args: { flowId: "input", inputs: { issue } } })).rejects.toThrow("not part of this task");
    // Also for a run whose stored workspace is the upstream itself.
    for (const workspace of [repoWs("acme/app", { host: "gitea" }), repoWs(UPSTREAM), { kind: "local_path", path: "/srv/local" }]) {
      const runId = addRun(deps, { taskId, role: "worker", status: "running", runnerId: "r1", definition: flowDef(flow(workspace)) });
      for (const access of ["read", "write"] as const) {
        expect(await rpcCall(deps, { method: "github.token", params: { runId, repo: UPSTREAM, access } })).toMatchObject(FORBIDDEN);
      }
      const pr = { runId, repo: UPSTREAM, head: "orch/x", base: null, title: "t", body: "b", draft: false };
      expect(await rpcCall(deps, { method: "github.createPullRequest", params: pr })).toMatchObject(FORBIDDEN);
    }
    expect([github.auths, tokens, gitea.writes]).toEqual([[], [], []]);
  });

  test("code runs use the integration branch in every merge mode; other repositories still follow it", async () => {
    for (const merge of ["auto", "integration", "direct"] as const) {
      const { deps, gitea, tool, branch, set } = copyTask({ repos: [COPY, APP] });
      set({ merge, maxParallelRuns: 10 });
      storeFlow(deps, "copy", flow(repoWs("acme/app", { host: "gitea" })));
      storeFlow(deps, "plain", flow(repoWs("acme/app")));
      const start = async (flowId: string, base?: "integration" | "default") => {
        const { runId } = (await tool({ name: "start_run", args: { flowId, ...(base ? { base } : {}) } })) as { runId: string };
        return deps.tasks.run(runId)!.overrides;
      };
      await expect(start("copy", "default")).rejects.toThrow('base "default" is not possible');
      expect(gitea.writes).toEqual([]);
      expect(await start("copy")).toEqual({ baseBranch: branch, prBase: branch });
      expect(await start("copy", "integration")).toEqual({ baseBranch: branch, prBase: branch });
      const target = merge === "direct" ? "main" : branch;
      expect(await start("plain")).toEqual({ baseBranch: target, prBase: target });
      if (merge === "direct") await expect(start("plain", "integration")).rejects.toThrow("forbids base");
    }
  });

  test("merge_pr merges worker PRs, but never the final PR", async () => {
    const { deps, gitea, taskId, tool, branch, set } = copyTask({ started: true });
    set({ autoMergeFinal: true });
    gitea.pulls.push({ number: 1, head: "orch/x", base: branch, title: "", body: "", merged: false });
    prRun(deps, taskId, "gitea_pr", repoWs("acme/app", { host: "gitea" }), "https://git.test/acme/app/pulls/1");
    expect(await tool({ name: "merge_pr", args: { repo: "acme/app", number: 1 } })).toMatchObject({ merged: true });
    expect(await tool({ name: "open_final_pr", args: { repo: "acme/app", title: "t", body: "b", closes: [] } })).toMatchObject({ number: 2 });
    const refused = tool({ name: "merge_pr", args: { repo: "acme/app", number: 2 } });
    await expect(refused).rejects.toThrow('its change goes to acme/local. Point the user to "Take to GitHub"');
    expect(gitea.writes.filter((w) => w.endsWith("/merge"))).toEqual(["POST /pulls/1/merge"]);
    expect(gitea.pulls[1]!.merged).toBe(false);
  });

  describe("open_final_pr stores the upstream text", () => {
    const result = { number: 1, url: "https://git.test/acme/app/pulls/1", taskUrl: "http://127.0.0.1:7800/tasks/01JTASKAAAAAAAAAAAAABCDEFG" };
    const open = (env: ReturnType<typeof copyTask>, title: string, body: string, closes: number[] = []) =>
      env.tool({ name: "open_final_pr", args: { repo: "acme/app", title, body, closes } });
    const stored = (env: ReturnType<typeof copyTask>) => {
      const { copies, integration } = env.deps.tasks.get(env.taskId)!;
      return { handoff: copies[UPSTREAM]!.handoff, finalPr: integration["gitea:acme/app"]!.finalPr?.number };
    };

    test("for a new PR, and again for the recorded one, also once it is merged", async () => {
      const env = copyTask({ started: true });
      expect(await open(env, "Use @types/node", "For @bob.\n\nFixes acme/local#9\nCloses #4", [4])).toEqual(result);
      expect(env.gitea.pulls[0]).toMatchObject({ title: "Use @\u200btypes/node", body: "For @\u200bbob.\n\nFixes acme/local#9\nCloses #4\n\nCloses #4" });
      expect(stored(env)).toEqual({ handoff: { title: "Use @types/node", body: "For @bob.\n\nFixes acme/local#9" }, finalPr: 1 });
      expect(env.deps.tasks.get(env.taskId)!.copies[UPSTREAM]).toMatchObject(RECORD);

      const writes = env.gitea.writes.length;
      env.gitea.pulls[0]!.merged = true;
      expect(await open(env, "Better", "text")).toEqual(result);
      expect(stored(env)).toEqual({ handoff: { title: "Better", body: "text" }, finalPr: 1 });
      expect(env.gitea.writes).toHaveLength(writes);
    });

    test("for an open PR that was never recorded", async () => {
      const env = copyTask({ started: true });
      env.gitea.pulls.push({ number: 1, head: env.branch, base: "trunk", title: "", body: "", merged: false });
      expect(await open(env, "t", "b")).toEqual(result);
      expect(stored(env)).toEqual({ handoff: { title: "t", body: "b" }, finalPr: 1 });
      expect(env.gitea.writes).toEqual([]);
    });

    test("for a PR another call recorded meanwhile", async () => {
      const env = copyTask({ started: true });
      const pending = open(env, "t", "b");
      const { taskUrl: _, ...finalPr } = result;
      env.deps.tasks.noteIntegration(env.taskId, COPY, { finalPr });
      expect(await pending).toEqual(result);
      expect(stored(env)).toEqual({ handoff: { title: "t", body: "b" }, finalPr: 1 });
      expect(env.gitea.writes).toEqual([]);
    });
  });

  test("only lines that just close bare numbers are stripped from the upstream text", () => {
    const kept = ["Fixes acme/local#9", "This fixes #4 for good", "See #4", "Fixes #4 and more", "closes https://github.com/a/b/issues/1", "    code"];
    const stripped = ["Closes #4", "  fixes: #12", "RESOLVED #1.", "- Closes #4", "Closes #1, closes #2", "fix #1, #2\r"];
    expect(stripClosingLines([...stripped, ...kept, ...stripped].join("\n"))).toBe(kept.join("\n"));
    expect(stripClosingLines("text  \n")).toBe("text  \n");
  });
});

describe("the same owner/name on GitHub and Gitea", () => {
  const issueArgs = { repo: "acme/app", title: "t", body: "b" };

  test("only one of them in the task: nothing reaches the other", async () => {
    for (const [own, other] of [["gitea", "github"], ["github", "gitea"]] as const) {
      const env = setup();
      const { deps } = env;
      const { taskId, tool } = storedTask(deps, [own === "gitea" ? GITEA_APP : APP]);
      storeFlow(deps, "twin", flow(repoWs("acme/app", { host: other })));
      await expect(tool({ name: "start_run", args: { flowId: "twin" } })).rejects.toThrow("neither a repository of this task");
      await expect(tool({ name: "create_issue", args: { ...issueArgs, host: other } })).rejects.toThrow("not part of this task");
      await expect(tool({ name: "merge_pr", args: { repo: "acme/app", host: other, number: 1 } })).rejects.toThrow("not part of this task");
      const input = [{ key: "issue", label: "Issue", type: "github_issue", required: true }];
      storeFlow(deps, "input", flow(repoWs("acme/app", { host: own }), { inputs: input }));
      const twinIssue = other === "gitea" ? "https://git.test/acme/app/issues/4" : "https://github.com/acme/app/issues/4";
      await expect(tool({ name: "start_run", args: { flowId: "input", inputs: { issue: twinIssue } } })).rejects.toThrow("not part of this task");

      const definition = flowDef(flow(repoWs("acme/app", { host: other })));
      const runId = addRun(deps, { taskId, role: "worker", status: "running", runnerId: "r1", definition });
      const pr = { runId, repo: "acme/app", head: "orch/x", base: null, title: "t", body: "b", draft: false };
      for (const host of ["github", "gitea"] as const) {
        expect(await rpcCall(deps, { method: `${host}.token`, params: { runId, repo: "acme/app", access: "read" } })).toMatchObject(FORBIDDEN);
        expect(await rpcCall(deps, { method: `${host}.createPullRequest`, params: pr })).toMatchObject(FORBIDDEN);
      }
      expect([...env.github.writes, ...env.gitea.writes]).toEqual([]);
    }
  });

  test("both in the task: a tool needs the host, and a PR of one is not the other's", async () => {
    const { deps, github, gitea } = setup();
    const { taskId, tool } = storedTask(deps, [APP, GITEA_APP]);
    const integration = integrationBranch(taskId);
    await expect(tool({ name: "create_issue", args: issueArgs })).rejects.toThrow("pass host");
    await tool({ name: "create_issue", args: { ...issueArgs, host: "gitea" } });
    expect(gitea.writes).toEqual(["POST /issues"]);
    expect(github.writes).toEqual([]);
    expect(deps.scheduler.managerContext!(taskId)!.brief).toContain("pass `host`");

    // PR #1 exists on both hosts; the task's worker opened only the one on GitHub.
    gitea.branches.add(integration);
    for (const fake of [github, gitea]) fake.pulls.push({ number: 1, head: "orch/x", base: integration, title: "", body: "", merged: false });
    prRun(deps, taskId, "github_pr", repoWs("acme/app"), "https://github.com/acme/app/pull/1");
    await expect(tool({ name: "merge_pr", args: { repo: "acme/app", host: "gitea", number: 1 } })).rejects.toThrow("not opened by this task");
    await expect(tool({ name: "resolve_conflicts", args: { repo: "acme/app", host: "gitea", number: 1 } })).rejects.toThrow("not opened by this task");
    expect(gitea.pulls[0]!.merged).toBe(false);
    expect(await tool({ name: "merge_pr", args: { repo: "acme/app", host: "github", number: 1 } })).toMatchObject({ merged: true });

    // Each host has its own integration entry.
    storeFlow(deps, "gitea", flow(repoWs("acme/app", { host: "gitea" })));
    await tool({ name: "start_run", args: { flowId: "gitea" } });
    expect(Object.keys(deps.tasks.get(taskId)!.integration)).toEqual(["gitea:acme/app"]);
    await expect(tool({ name: "open_final_pr", args: { ...issueArgs, host: "github", closes: [] } })).rejects.toThrow("no integration branch yet");
  });

  test("a comment step on a Gitea issue stays in the task and takes an owner run", async () => {
    const { deps, github, gitea } = setup();
    const definition = flowDef(
      flow(repoWs("acme/app"), {
        inputs: [{ key: "issue", label: "Issue", type: "github_issue", required: true }],
        steps: [
          { id: "p", name: "P", kind: "prompt", prompt: "work" },
          { id: "note", name: "Note", kind: "github_comment", target: "issue", bodyFrom: "p" },
        ],
      }),
    );
    const inputs = { issue: { host: "gitea", url: "https://git.test/acme/app/issues/4", repo: "acme/app", number: 4, title: "Bug", body: "" } };
    const comment = (over: Partial<typeof schema.runs.$inferInsert>) =>
      rpcCall(deps, {
        method: "github.createComment",
        params: { runId: addRun(deps, { status: "running", runnerId: "r1", definition, inputs, ...over }), stepId: "note", body: "hi" },
      });
    const { taskId } = storedTask(deps, [APP]);
    expect(await comment({ taskId, role: "worker" })).toMatchObject(FORBIDDEN);
    expect(await comment({ trust: "untrusted" })).toMatchObject(FORBIDDEN);
    expect(gitea.writes).toEqual([]);
    expect(await comment({})).toMatchObject({ ok: true });
    expect(gitea.writes).toEqual(["POST /issues/4/comments"]);
    expect(github.writes).toEqual([]);
  });
});
