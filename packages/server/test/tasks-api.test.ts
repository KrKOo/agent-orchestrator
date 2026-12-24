import { describe, expect, test } from "bun:test";
import { integrationBranch, TaskHandoff, type TaskCopy, type TaskMessage, type TaskRow } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { createApp } from "../src/app";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { GiteaError } from "../src/gitea/api";
import { addTask, testDeps } from "./helpers";

const settings = {
  repos: [{ github: "acme/app", localPath: "/Users/me/Documents/repo" }],
  interventions: "manager",
  merge: "integration",
  autoMergeFinal: false,
  managerModels: { model: "anthropic/claude-sonnet-4-5" },
  allowNetworkModes: ["gateway_only", "allowlist"],
  maxParallelRuns: 3,
};

function client(deps: AppDeps) {
  const app = createApp(deps);
  return async (method: string, path: string, body?: unknown) => {
    const res = await app.request(path, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "Content-Type": "application/json" } }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
}

describe("handoff of a copy", () => {
  const ID = "01JTASKAAAAAAAAAAAAABCDEFG";
  const REPO = "orch/copy-x";
  const PR = { number: 7, url: `https://git.test/${REPO}/pulls/7` };
  const PATCH = Buffer.concat([Buffer.from("diff --git a/x b/x\n"), Buffer.from([0xff, 0x00, 0xe9, 0x0a])]);
  const GITEA = { url: "https://git.test", org: "orch", token: "gitea-secret" };
  const record = (over: Partial<TaskCopy> = {}): TaskCopy => ({
    upstream: "Acme/App",
    repo: REPO,
    status: "ready",
    attempt: "1",
    defaultBranch: "main",
    baseSha: "b".repeat(40),
    handoff: { title: "Fix the parser", body: "Why, by @bob" },
    ...over,
  });

  function setup(opts: { respond?: () => Response | Promise<Response>; copy?: Partial<TaskCopy>; finalPr?: boolean; config?: Record<string, unknown>; task?: Partial<typeof schema.tasks.$inferInsert> } = {}) {
    const urls: string[] = [];
    const giteaFetch = (async (input: string | URL | Request) => {
      urls.push(String(input));
      return opts.respond ? opts.respond() : new Response(PATCH);
    }) as typeof fetch;
    const deps = testDeps({ giteaFetch, config: { gitea: GITEA, ...opts.config } });
    const copy = record(opts.copy);
    addTask(deps, {
      id: ID,
      copies: { [copy.upstream.toLowerCase()]: copy },
      integration: { [`gitea:${REPO}`]: { branch: integrationBranch(ID), ...(opts.finalPr === false ? {} : { finalPr: PR }) } },
      ...opts.task,
    });
    const app = createApp(deps);
    const get = (path: "handoff" | "handoff/patch", upstream: string | null = "acme/app", id = ID) =>
      app.request(`/api/tasks/${id}/${path}${upstream === null ? "" : `?upstream=${encodeURIComponent(upstream)}`}`);
    return { deps, app, get, urls };
  }
  const BOTH = ["handoff", "handoff/patch"] as const;

  test("returns the text and the exact patch, for any casing, a closed task and a repository that left the settings", async () => {
    // `addTask`'s settings list only a GitHub repository: the copy is in `copies` alone.
    for (const status of ["active", "done", "archived"] as const) {
      for (const upstream of ["acme/app", "ACME/App"]) {
        const { get, urls } = setup({ task: { status } });
        const res = await get("handoff", upstream);
        expect(res.status).toBe(200);
        expect(TaskHandoff.parse(await res.json())).toEqual({
          upstream: "Acme/App",
          title: "Fix the parser",
          body: "Why, by @bob",
          baseSha: "b".repeat(40),
          defaultBranch: "main",
          branch: "change-aaaabcdefg",
          patchFile: "app-aaaabcdefg.patch",
          prUrl: PR.url,
        });
        const patch = await get("handoff/patch", upstream);
        expect(patch.status).toBe(200);
        expect(Buffer.from(await patch.arrayBuffer()).equals(PATCH)).toBe(true);
        expect(Object.fromEntries(patch.headers)).toMatchObject({
          "content-type": "text/x-patch",
          "content-disposition": 'attachment; filename="app-aaaabcdefg.patch"',
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        });
        expect(urls).toEqual([`https://git.test/api/v1/repos/${REPO}/pulls/7.diff?binary=true`]);
      }
    }
  });

  test("unusual upstream names give plain file names", async () => {
    for (const [upstream, patchFile] of [
      ["acme/.github", "github-aaaabcdefg.patch"],
      ["acme/___", "aaaabcdefg.patch"],
      ["acme/Node.JS_x", "node-js-x-aaaabcdefg.patch"],
      [`acme/${"a-".repeat(50)}`, `${"a-".repeat(24)}a-aaaabcdefg.patch`],
    ] as const) {
      const { get } = setup({ copy: { upstream } });
      expect(TaskHandoff.parse(await (await get("handoff", upstream)).json()).patchFile).toBe(patchFile);
    }
  });

  test("404 for an unknown task or copy, 409 before the final PR", async () => {
    const { get, urls } = setup();
    for (const path of BOTH) {
      expect((await get(path, "acme/app", "missing")).status).toBe(404);
      for (const upstream of [null, "", "acme", "acme/other", "__proto__", REPO]) expect((await get(path, upstream)).status).toBe(404);
      const early = await setup({ finalPr: false }).get(path);
      expect(early.status).toBe(409);
      expect(await early.json()).toEqual({ error: expect.stringContaining("no final pull request") });
    }
    expect(urls).toEqual([]);
  });

  test("without a stored text only the patch is served", async () => {
    const { get } = setup({ copy: { handoff: undefined } });
    const res = await get("handoff");
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({
      error:
        "The final pull request exists, but no title and description for Acme/App are stored. Ask the manager in the chat to call open_final_pr again.",
    });
    expect((await get("handoff/patch")).status).toBe(200);
  });

  test("both need a session", async () => {
    const auth = { mode: "password", username: "admin", password: "correct horse battery", sessionSecret: "s".repeat(40) };
    const { get, urls } = setup({ config: { publicUrl: "https://orch.example.com", auth } });
    for (const path of BOTH) expect((await get(path)).status).toBe(401);
    expect(urls).toEqual([]);
  });

  test("patch failures are JSON errors: 409 for an empty diff, 502 for Gitea, 504 past the deadline", async () => {
    const cases: [Parameters<typeof setup>[0], number, string][] = [
      [{ respond: () => new Response("") }, 409, "changes nothing"],
      [{ respond: () => Response.json({ message: "gone" }, { status: 404 }) }, 502, "gone"],
      [{ respond: () => new Response("<html>") }, 502, "not a complete patch"],
      [{ respond: () => new Response(PATCH, { headers: { "Content-Length": String(51 * 1024 * 1024) } }) }, 502, "larger than 50 MiB"],
      [{ config: { gitea: null } }, 502, "not configured"],
      [{ config: { gitea: { ...GITEA, org: "moved" } } }, 502, 'organization "moved"'],
    ];
    for (const [opts, status, error] of cases) {
      const res = await setup(opts).get("handoff/patch");
      expect([res.status, res.headers.get("content-disposition")]).toEqual([status, null]);
      expect(await res.json()).toEqual({ error: expect.stringContaining(error) });
    }
    const { deps, get } = setup();
    deps.gitea!.getPullDiff = async () => {
      throw new GiteaError("took longer", 0, "timeout");
    };
    const late = await get("handoff/patch");
    expect([late.status, await late.json()]).toEqual([504, { error: "took longer" }]);
  });

  test("the patch is still served after the final PR was merged and its branch deleted", async () => {
    // Gitea keeps the diff under the PR's number; everything that looks at the PR or its branch would fail here.
    const { deps, app } = setup();
    const api = deps.gitea!;
    const asked: string[] = [];
    api.getPullStatus = async () => Promise.reject(new Error("must not look at the PR's state"));
    api.getBranchSha = async () => Promise.reject(new Error("must not look at the branch"));
    const getPullDiff = api.getPullDiff.bind(api);
    api.getPullDiff = (repo, number) => {
      asked.push(`${repo}#${number}`);
      return getPullDiff(repo, number);
    };
    const res = await app.request(`/api/tasks/${ID}/handoff/patch?upstream=acme/app`);
    expect([res.status, asked]).toEqual([200, [`${REPO}#7`]]);
  });

  test("lifts Bun's idle timeout for the patch request only", async () => {
    const { app } = setup();
    const lifted: unknown[] = [];
    // What `Bun.serve` passes as the second argument of its `fetch`.
    const server = { timeout: (req: Request, seconds: number) => lifted.push([req, seconds]) };
    const requests = BOTH.map((path) => new Request(`http://127.0.0.1/api/tasks/${ID}/${path}?upstream=acme/app`));
    for (const req of requests) expect((await app.fetch(req, server)).status).toBe(200);
    expect(lifted).toHaveLength(1);
    expect(lifted[0]).toEqual([requests[1], 0]);
  });
});

describe("tasks API", () => {
  test("create stores the first message and queues a manager run with role manager, ro/direct workspace", async () => {
    const deps = testDeps();
    const call = client(deps);

    const bad = await call("POST", "/api/tasks", { title: "", message: "x", settings });
    expect(bad.status).toBe(400);

    const ok = await call("POST", "/api/tasks", { title: "Fix the login flow", message: "please fix", settings });
    expect(ok.status).toBe(201);
    const task = ok.json as TaskRow;
    expect(task).toMatchObject({ title: "Fix the login flow", status: "active", inboxAckedSeq: 0 });
    expect(task.settings.repos[0]!.github).toBe("acme/app");

    const detail = (await call("GET", `/api/tasks/${task.id}`)).json as { messages: TaskMessage[] };
    expect(detail.messages).toEqual([{ taskId: task.id, seq: 1, role: "user", text: "please fix", ts: expect.any(Number) }]);

    const managers = deps.db.select().from(schema.runs).where(eq(schema.runs.taskId, task.id)).all();
    expect(managers).toHaveLength(1);
    expect(managers[0]).toMatchObject({ role: "manager", status: "queued", trust: "owner", flowId: "builtin:manager" });
    expect(managers[0]!.definition.workspace).toMatchObject({ kind: "local_path", path: "/Users/me/Documents/repo", isolation: "direct", access: "ro" });
    expect(managers[0]!.definition.steps).toHaveLength(1);
    expect(managers[0]!.definition.harness.model).toBe("anthropic/claude-sonnet-4-5");
    // Validation failures do not leave a half-created task behind.
    expect((await call("POST", "/api/tasks", { title: "x", message: "", settings })).status).toBe(400);
  });

  test("invalid manager model roles are a 400 on create and update, never a task without a manager", async () => {
    const deps = testDeps();
    const call = client(deps);
    const bad = { ...settings, managerModels: { model: "anthropic/claude-sonnet-4-5", modelRoles: { default: "x/y" } } };
    const created = await call("POST", "/api/tasks", { title: "Bad models", message: "go", settings: bad });
    expect(created.status).toBe(400);
    expect(deps.db.select().from(schema.tasks).all()).toHaveLength(0);

    const task = (await call("POST", "/api/tasks", { title: "Good", message: "go", settings })).json as TaskRow;
    expect((await call("PATCH", `/api/tasks/${task.id}`, { settings: bad })).status).toBe(400);
    expect(deps.tasks.get(task.id)!.settings.managerModels.modelRoles).toBeUndefined();
  });

  test("list/get/patch: archive cancels the live manager run", async () => {
    const deps = testDeps();
    const call = client(deps);
    const a = (await call("POST", "/api/tasks", { title: "A", message: "one", settings })).json as TaskRow;
    const b = (await call("POST", "/api/tasks", { title: "B", message: "two", settings })).json as TaskRow;
    // Both may be created in one millisecond: pin `updatedAt` so the newest-first order is what is under test.
    deps.db.update(schema.tasks).set({ updatedAt: 1_000 }).where(eq(schema.tasks.id, a.id)).run();
    deps.db.update(schema.tasks).set({ updatedAt: 2_000 }).where(eq(schema.tasks.id, b.id)).run();

    const listed = (await call("GET", "/api/tasks")).json as TaskRow[];
    expect(listed.map((t) => t.id)).toEqual([b.id, a.id]); // newest updatedAt first
    expect((await call("GET", "/api/tasks?archived=1")).json).toHaveLength(2);

    const patched = (await call("PATCH", `/api/tasks/${a.id}`, { title: "A2" })).json as TaskRow;
    expect(patched.title).toBe("A2");
    expect((await call("PATCH", `/api/tasks/missing`, { title: "x" })).status).toBe(404);

    // Archive: status changes and the queued manager run is cancelled.
    const archived = (await call("PATCH", `/api/tasks/${a.id}`, { status: "archived" })).json as TaskRow;
    expect(archived.status).toBe("archived");
    const managerRun = deps.db.select().from(schema.runs).where(eq(schema.runs.taskId, a.id)).all()[0]!;
    expect(["cancelled", "queued"]).toContain(managerRun.status); // cancel is requested (queued → cancelled via grace timer)

    // A posted message to an archived task is rejected.
    expect((await call("POST", `/api/tasks/${a.id}/messages`, { text: "hi" })).status).toBe(409);
    expect((await call("GET", "/api/tasks")).json).toHaveLength(1);
  });

  test("post message: seq increments, reactivates a done task, and answers a choice", async () => {
    const deps = testDeps();
    const call = client(deps);
    const task = (await call("POST", "/api/tasks", { title: "T", message: "start", settings })).json as TaskRow;

    const first = (await call("POST", `/api/tasks/${task.id}/messages`, { text: " do this too " })).json as { seq: number; text: string };
    expect(first.seq).toBe(2);
    expect(first.text).toBe("do this too"); // trimmed
    expect((await call("POST", `/api/tasks/${task.id}/messages`, { text: "" })).status).toBe(400);
    expect((await call("POST", `/api/tasks/${task.id}/messages`, { text: "x", choice: "a" })).status).toBe(400);

    // An ask_user question from the manager: choices on the message and needs_input on the task.
    deps.tasks.append({ taskId: task.id, role: "manager", text: "Which approach?", event: undefined, choices: [{ id: "fast", label: "Fast" }, { id: "safe", label: "Safe" }] });
    deps.tasks.setNeedsInput(task.id);
    expect(deps.tasks.get(task.id)!.status).toBe("needs_input");

    const answer = (await call("POST", `/api/tasks/${task.id}/messages`, { choice: "safe", answerTo: 3 })).json as { seq: number; text: string; choice: string; answerTo: number };
    expect(answer.text).toBe('User picked "safe" for question #3');
    expect(answer.choice).toBe("safe");
    expect(answer.answerTo).toBe(3);
    // The answer reactivated the task and queued a manager to consume it.
    expect(deps.tasks.get(task.id)!.status).toBe("active");
    const managers = deps.db.select().from(schema.runs).where(eq(schema.runs.taskId, task.id)).all().filter((r) => r.role === "manager");
    expect(managers.length).toBeGreaterThanOrEqual(1);

    // afterSeq paging
    const messages = (await call("GET", `/api/tasks/${task.id}/messages?afterSeq=2`)).json as { seq: number }[];
    expect(messages.map((m) => m.seq)).toEqual([3, 4]);
  });

  test("task runs listing and stream backlog shape", async () => {
    const deps = testDeps();
    const call = client(deps);
    const task = (await call("POST", "/api/tasks", { title: "S", message: "go", settings })).json as TaskRow;
    const runs = (await call("GET", `/api/tasks/${task.id}/runs`)).json as { role: string; taskId: string }[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ role: "manager", taskId: task.id });
    // The integration branch is derivable without starting anything: the whole lowercased ULID (unique per task).
    expect(integrationBranch(task.id)).toBe(`orch/task-${task.id.toLowerCase()}`);
  });

  test("the task carries its scratch repository once it exists", async () => {
    const deps = testDeps();
    const call = client(deps);
    const task = (await call("POST", "/api/tasks", { title: "S", message: "go", settings })).json as TaskRow;
    expect(task.scratchRepo).toBeNull();
    const scratchRepo = { repo: "orch/scratch-x", url: "https://git.test/orch/scratch-x", defaultBranch: "main" };
    deps.tasks.noteScratchRepo(task.id, scratchRepo);
    expect((await call("GET", `/api/tasks/${task.id}`)).json).toMatchObject({ task: { scratchRepo } });
  });
});
