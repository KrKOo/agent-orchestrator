// Tasks on repositories the runner clones itself (`TaskRepo` without `localPath`).
import { describe, expect, test } from "bun:test";
import { integrationBranch, type ManagerToolCall, type RunnerRpcCall, type TaskRepo, type TaskRow } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { dispatchManagerTool } from "../src/manager-tools";
import { handleRunnerRpc } from "../src/ws/runner";
import { addRun, addTask, caps, connectRunner, flowDef, testDeps } from "./helpers";

const MODEL = "anthropic/claude-sonnet-4-5";
const APP: TaskRepo = { host: "github", github: "acme/app" };
const LOCAL: TaskRepo = { host: "github", github: "acme/local", localPath: "/srv/local" };

/** GitHub with the branches, pull requests and merges of `acme/app` and `acme/local`; other repositories are 404. */
function fakeGitHub() {
  const branches = new Set(["main"]);
  const pulls: { number: number; head: string; base: string; title: string; body: string; merged: boolean }[] = [];
  const writes: string[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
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
  return { fetch: fn as typeof fetch, branches, pulls, writes };
}

function setup() {
  const github = fakeGitHub();
  const deps = testDeps({
    credentials: { configured: true, tokenFor: async () => "tok" } as AppDeps["credentials"],
    fetch: github.fetch,
    config: { gitea: { url: "https://git.test", org: "acme", token: "t" } },
  });
  const app = createApp(deps);
  const call = async (method: string, path: string, body: unknown) => {
    const res = await app.request(path, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
    return { status: res.status, json: await res.json() };
  };
  const createTask = (repos: unknown[], over: Record<string, unknown> = {}) =>
    call("POST", "/api/tasks", { title: "T", message: "please", settings: { repos, managerModels: { model: MODEL }, ...over } });
  return { deps, github, call, createTask };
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
  test("Gitea task repositories are refused on create and update until they are supported", async () => {
    const { deps, call, createTask } = setup();
    const refused = await createTask([{ host: "gitea", github: "acme/app" }]);
    expect(refused).toMatchObject({ status: 400, json: { error: expect.stringContaining("Gitea") } });
    expect(deps.tasks.list(true)).toEqual([]);

    const task = (await createTask([{ github: "acme/app" }])).json as TaskRow;
    const settings = { ...task.settings, repos: [APP, { host: "gitea", github: "acme/lib" }] };
    expect(await call("PATCH", `/api/tasks/${task.id}`, { settings })).toMatchObject({ status: 400, json: { error: expect.stringContaining("acme/lib") } });
    expect(deps.tasks.get(task.id)!.settings.repos).toEqual([APP]);
  });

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
    const listed = (await tool({ name: "list_flows", args: {} })) as { flowId: string }[];
    expect(listed.map((f) => f.flowId).sort()).toEqual(["own", "own-local"]);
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

  test("a Gitea task repository opens nothing on GitHub under the same name", async () => {
    const { deps, github } = setup();
    const { taskId, tool } = storedTask(deps, [{ host: "gitea", github: "acme/app" }]);
    storeFlow(deps, "github", flow(repoWs("acme/app")));
    await expect(tool({ name: "start_run", args: { flowId: "github" } })).rejects.toThrow("neither a repository of this task");
    await expect(tool({ name: "create_issue", args: { repo: "acme/app", title: "t", body: "b" } })).rejects.toThrow("not part of this task");
    await expect(tool({ name: "merge_pr", args: { repo: "acme/app", number: 1 } })).rejects.toThrow("not part of this task");
    const run = addRun(deps, { taskId, role: "worker", status: "running", runnerId: "r1", definition: flowDef(flow(repoWs("acme/app"))) });
    const params = { runId: run, repo: "acme/app", access: "read" } as const;
    expect(await handleRunnerRpc(deps, "r1", { t: "rpc.call", rpcId: "x", method: "github.token", params })).toMatchObject({ ok: false, error: "forbidden" });
    expect(github.writes).toEqual([]);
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
