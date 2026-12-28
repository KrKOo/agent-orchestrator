// Gitea copies of GitHub repositories (`TaskRepo.copy`): real git between local bare repositories, a fake Gitea API.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { copyKey, type ManagerToolCall, type TaskCopy, type TaskRepo, type TaskRow, TaskSettings } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAX_PARALLEL_COPIES } from "../src/copies";
import { schema } from "../src/db";
import type { AppDeps } from "../src/deps";
import { copyRepoName } from "../src/gitea/workspace";
import { dispatchManagerTool, ManagerToolError } from "../src/manager-tools";
import { managerContext, TaskError } from "../src/tasks";
import { addRun, addTask, flowDef, testDeps } from "./helpers";
import { ALICE, MATRIX, ROOM } from "./matrix-helpers";

const TOKEN = "gitea-secret";
const MODEL = "anthropic/claude-sonnet-4-5";
const APP = "acme/app";
const COPY_APP: TaskRepo = { host: "github", github: APP, copy: true };
const PLAIN: TaskRepo = { host: "github", github: "acme/plain" };

let root: string;
const all: AppDeps[] = [];
const path = process.env.PATH;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "orch-copies-"));
  mkdirSync(join(root, "tmp"));
});
afterEach(async () => {
  process.env.PATH = path;
  for (const deps of all.splice(0)) await deps.copies.stop();
  rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
  const env = { PATH: path!, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" };
  const id = ["-c", "user.name=t", "-c", "user.email=t@t"];
  const out = Bun.spawnSync(["git", ...id, ...args], { cwd, env, stderr: "pipe" });
  if (!out.success) throw new Error(`git ${args.join(" ")}: ${out.stderr}`);
  return out.stdout.toString().trim();
}

/** `<name>` → sha of every ref of the bare repository at `dir`. */
const refs = (dir: string) =>
  Object.fromEntries(git(dir, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter(Boolean).map((l) => l.split(" ")));

const upstreamDir = (name: string) => join(root, "github", `${name}.git`);

/** A "GitHub" repository with branches `main` and `dev`, tag `v1` and a pull request ref. */
function addUpstream(name = APP, branch = "main"): void {
  const dir = upstreamDir(name);
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "--quiet", "--bare", `--initial-branch=${branch}`);
  const tree = git(dir, "write-tree");
  const commit = (message: string) => git(dir, "commit-tree", tree, "-m", message);
  const head = commit("one");
  git(dir, "update-ref", `refs/heads/${branch}`, head);
  git(dir, "update-ref", "refs/heads/dev", commit("two"));
  git(dir, "update-ref", "refs/tags/v1", head);
  git(dir, "update-ref", "refs/pull/1/head", commit("pr"));
}

/** The branches and tags of `upstreamDir(name)`: what a copy must consist of. */
const expectedRefs = (name = APP) => Object.fromEntries(Object.entries(refs(upstreamDir(name))).filter(([ref]) => !ref.startsWith("refs/pull/")));

/** Gitea's repository API over bare repositories in `root/gitea`. */
function fakeGitea() {
  const created: Record<string, unknown>[] = [];
  const state = { private: true, /** Creation waits for it. */ gate: Promise.resolve() as Promise<unknown>, creating: 0 };
  const dirOf = (name: string) => join(root, "gitea/orch", `${name}.git`);
  const create = (name: string, branch: string) => {
    mkdirSync(dirOf(name), { recursive: true });
    git(dirOf(name), "init", "--quiet", "--bare", `--initial-branch=${branch}`);
  };
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input)).pathname;
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    const name: string = body?.name ?? url.split("/").at(-1)!;
    const repo = () => Response.json({ private: state.private, default_branch: git(dirOf(name), "symbolic-ref", "--short", "HEAD"), html_url: `https://git.test/orch/${name}` });
    if (url === "/api/v1/orgs/orch/repos") {
      state.creating++;
      await state.gate;
      created.push(body);
      if (existsSync(dirOf(name))) return Response.json({ message: "taken" }, { status: 409 });
      create(name, body.default_branch);
      return repo();
    }
    return url === `/api/v1/repos/orch/${name}` && existsSync(dirOf(name)) ? repo() : Response.json({ message: "Not Found" }, { status: 404 });
  };
  return { fetch: fn as typeof fetch, created, state, dirOf, create };
}

function setup(over: { timeoutMs?: number; config?: Record<string, unknown> } = {}) {
  const gitea = fakeGitea();
  const deps = testDeps({
    giteaFetch: gitea.fetch,
    config: { gitea: { url: "https://git.test", org: "orch", token: TOKEN }, ...over.config },
    copies: {
      upstreamUrl: `file://${root}/github`,
      giteaUrl: `file://${root}/gitea`,
      protocols: "file",
      tmpDir: join(root, "tmp"),
      ...(over.timeoutMs !== undefined ? { timeoutMs: over.timeoutMs } : {}),
    },
  });
  all.push(deps);
  const settings = (repos: TaskRepo[]) => TaskSettings.parse({ repos, managerModels: { model: MODEL } });
  const create = (...repos: TaskRepo[]) => deps.tasks.create({ title: "T", message: "please", settings: settings(repos) }, null);
  const patch = (id: string, ...repos: TaskRepo[]) => deps.tasks.update(id, { settings: settings(repos) })!;
  const copyOf = (id: string, upstream = APP): TaskCopy | undefined => deps.tasks.get(id)!.copies[copyKey(upstream)];
  const texts = (id: string, role: string) => deps.tasks.messages(id).filter((m) => m.role === role).map((m) => m.text);
  return { deps, gitea, create, patch, copyOf, texts };
}

const tmpEntries = () => readdirSync(join(root, "tmp"));
const managers = (deps: AppDeps, taskId: string) => deps.tasks.taskRuns(taskId).filter((r) => r.role === "manager");

/** Holds repository creation at Gitea; `reached` resolves once `n` copies are there. */
function hold(gitea: ReturnType<typeof fakeGitea>) {
  const { promise, resolve } = Promise.withResolvers<void>();
  gitea.state.gate = promise;
  return {
    open: resolve,
    reached: async (n = 1) => {
      while (gitea.state.creating < n) await Bun.sleep(5);
    },
  };
}

describe("copying an upstream", () => {
  test("branches and tags go to a private repository, then the waiting manager starts on it", async () => {
    addUpstream();
    const { deps, gitea, create, copyOf } = setup();
    const task = create(COPY_APP);
    const name = copyRepoName(task.id, APP);
    expect(name).toMatch(new RegExp(`^copy-${task.id.toLowerCase()}-acme-app-[0-9a-f]{10}$`));
    expect(task.settings.repos).toEqual([{ host: "gitea", github: `orch/${name}`, upstream: APP }]);
    expect(task).toMatchObject({ managerRunId: null, copies: { [APP]: { status: "copying", repo: `orch/${name}` } } });
    // More messages change nothing about the wait.
    deps.tasks.postMessage(task.id, { text: "hurry" });
    expect(managers(deps, task.id)).toEqual([]);

    await deps.copies.idle();
    const baseSha = refs(upstreamDir(APP))["refs/heads/main"]!;
    expect(copyOf(task.id)).toMatchObject({ status: "ready", defaultBranch: "main", baseSha });
    expect(gitea.created).toEqual([{ name, private: true, auto_init: false, default_branch: "main" }]);
    expect(refs(gitea.dirOf(name))).toEqual(expectedRefs());
    expect(tmpEntries()).toEqual([]);
    expect(managers(deps, task.id)).toMatchObject([{ definition: { workspace: { kind: "github_repo", host: "gitea", repo: `orch/${name}`, access: "ro" } } }]);
    expect(deps.tasks.inbox(task.id).map((m) => m.text)).toEqual(["please", "hurry"]);

    const { brief } = managerContext(deps.db, deps.tasks.get(task.id)!, true);
    expect(brief).toContain(`private copy of the GitHub repository ${APP}. The upstream is off limits`);
    expect(brief).toContain(baseSha);
  });

  test("a repository left by an earlier attempt is brought to the upstream's state", async () => {
    addUpstream();
    const { deps, gitea, create, copyOf } = setup();
    const gate = hold(gitea);
    const task = create(COPY_APP);
    await gate.reached();
    const dir = gitea.dirOf(copyRepoName(task.id, APP));
    gitea.create(copyRepoName(task.id, APP), "main");
    const stale = git(dir, "commit-tree", git(dir, "write-tree"), "-m", "stale");
    for (const ref of ["refs/heads/main", "refs/heads/deleted", "refs/tags/deleted"]) git(dir, "update-ref", ref, stale);
    gate.open();
    await deps.copies.idle();
    expect(copyOf(task.id)?.status).toBe("ready");
    expect(refs(dir)).toEqual(expectedRefs());
  });

  test("an existing repository that is public, or has another default branch, is not written to", async () => {
    addUpstream();
    for (const [isPrivate, branch, error] of [
      [false, "main", "is not private"],
      [true, "trunk", 'has the default branch "trunk"'],
    ] as const) {
      const { deps, gitea, create, copyOf } = setup();
      const gate = hold(gitea);
      const task = create(COPY_APP);
      await gate.reached();
      gitea.state.private = isPrivate;
      gitea.create(copyRepoName(task.id, APP), branch);
      gate.open();
      await deps.copies.idle();
      expect(copyOf(task.id)).toMatchObject({ status: "failed", error: expect.stringContaining(error) });
      expect(refs(gitea.dirOf(copyRepoName(task.id, APP)))).toEqual({});
    }
  });

  test("an upstream that cannot be copied fails before anything is created", async () => {
    mkdirSync(upstreamDir("acme/empty"), { recursive: true });
    git(upstreamDir("acme/empty"), "init", "--quiet", "--bare", "--initial-branch=main");
    addUpstream("acme/unsafe", "_main");
    const { deps, gitea, create, copyOf } = setup();
    for (const [name, error] of [
      ["acme/missing", "does not exist or is private"],
      ["acme/empty", "is it empty?"],
      ["acme/unsafe", '"_main"'],
    ] as const) {
      const task = create({ ...COPY_APP, github: name });
      await deps.copies.idle();
      expect(copyOf(task.id, name)).toMatchObject({ status: "failed", error: expect.stringContaining(error) });
    }
    expect(gitea.created).toEqual([]);
    expect(tmpEntries()).toEqual([]);
  });

  test("the deadline ends a hanging git and cleans up", async () => {
    const bin = join(root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), "#!/bin/sh\nsleep 60 & wait\n");
    chmodSync(join(bin, "git"), 0o755);
    process.env.PATH = `${bin}:${path}`;
    const { deps, create, copyOf } = setup({ timeoutMs: 100 });
    const task = create(COPY_APP);
    await deps.copies.idle();
    expect(copyOf(task.id)).toMatchObject({ status: "failed", error: expect.stringContaining("took longer than") });
    expect(tmpEntries()).toEqual([]);
  });

  test("only two copies run at once", async () => {
    const names = ["acme/a", "acme/b", "acme/c", "acme/d"];
    for (const name of names) addUpstream(name);
    const { deps, gitea, create, copyOf } = setup();
    const gate = hold(gitea);
    const task = create(...names.map((github) => ({ ...COPY_APP, github })));
    await gate.reached(MAX_PARALLEL_COPIES);
    await Bun.sleep(100);
    expect(gitea.state.creating).toBe(MAX_PARALLEL_COPIES);
    gate.open();
    await deps.copies.idle();
    expect(names.map((name) => copyOf(task.id, name)?.status)).toEqual(names.map(() => "ready"));
  });
});

describe("task settings with copies", () => {
  test("names are short, lowercase and distinct per upstream and task", () => {
    const id = "01MAM5DMC1GYR9W1CCA57F4FEH";
    const long = copyRepoName(id, `${"o".repeat(39)}/${"R-".repeat(50)}`);
    expect(long).toMatch(/^[a-z0-9-]+$/);
    expect(long.length).toBeLessThanOrEqual(93);
    expect(copyRepoName(id, "Acme/App")).toBe(copyRepoName(id, "acme/app"));
    expect(copyRepoName(id, "acme/a.b")).not.toBe(copyRepoName(id, "acme/a-b"));
    expect(copyRepoName(id, APP)).not.toBe(copyRepoName(`${id.slice(0, -1)}J`, APP));
  });

  test("copies need Gitea, and only the task's own copy is accepted in its stored form", async () => {
    addUpstream();
    const { deps, create, patch } = setup();
    expect(() => setup({ config: { gitea: null } }).create(COPY_APP)).toThrow("Gitea is not configured");
    const other = create(COPY_APP);
    const foreign = other.settings.repos[0]!;
    expect(() => create(foreign)).toThrow(TaskError);
    const task = create(PLAIN);
    expect(() => patch(task.id, PLAIN, foreign)).toThrow("is not this task's copy of acme/app");
    const { upstream: _, ...bare } = foreign;
    expect(() => patch(other.id, bare)).toThrow("is this task's copy of acme/app");
    expect(deps.tasks.get(task.id)!.copies).toEqual({});
    await deps.copies.idle();
  });

  test("sending the stored form back changes nothing; a removed copy is forgotten unless it is ready", async () => {
    addUpstream();
    const { deps, gitea, create, patch, copyOf } = setup();
    const task = create(PLAIN, COPY_APP);
    const { attempt } = copyOf(task.id)!;
    const stored = task.settings.repos;
    expect(patch(task.id, ...stored).settings.repos).toEqual(stored);
    await deps.copies.idle();
    expect(copyOf(task.id)).toMatchObject({ status: "ready", attempt });
    // It is there already: added again in either form, it is ready at once.
    patch(task.id, PLAIN);
    expect(copyOf(task.id)?.status).toBe("ready");
    expect(patch(task.id, PLAIN, { ...COPY_APP, github: "Acme/App" }).copies[APP]).toMatchObject({ status: "ready", attempt });
    await deps.copies.idle();
    expect(gitea.created).toHaveLength(1);

    patch(task.id, PLAIN, { ...COPY_APP, github: "acme/missing" });
    await deps.copies.idle();
    expect(copyOf(task.id, "acme/missing")?.status).toBe("failed");
    patch(task.id, PLAIN);
    expect(copyOf(task.id, "acme/missing")).toBeUndefined();
  });

  test("another task's copy can be listed as a plain repository only once it is ready", async () => {
    const { deps, create, patch, copyOf } = setup();
    const owner = create(PLAIN, COPY_APP);
    const other = create(PLAIN);
    const plain: TaskRepo = { host: "gitea", github: owner.settings.repos[1]!.github };
    const expectRefused = () => {
      expect(() => create(plain)).toThrow("is another task's copy and not complete");
      expect(() => patch(other.id, PLAIN, { ...plain, github: plain.github.toUpperCase() })).toThrow("is another task's copy and not complete");
    };
    expectRefused();
    await deps.copies.idle();
    expect(copyOf(owner.id)?.status).toBe("failed");
    expectRefused();
    // Added again, it is pushed to.
    patch(owner.id, PLAIN);
    expectRefused();

    addUpstream();
    patch(owner.id, PLAIN, COPY_APP);
    await deps.copies.idle();
    expect(copyOf(owner.id)?.status).toBe("ready");
    expect(patch(other.id, PLAIN, plain).settings.repos[1]).toEqual(plain);
    expect(create(plain).copies).toEqual({});
  });

  test("a finished copy survives a change of the Gitea organization and back", async () => {
    addUpstream();
    const { deps, gitea, create, patch, copyOf } = setup();
    const task = create(PLAIN, COPY_APP);
    await deps.copies.idle();
    const first = copyOf(task.id)!;
    const dir = gitea.dirOf(copyRepoName(task.id, APP));
    git(dir, "update-ref", "refs/heads/orch/work", refs(dir)["refs/heads/dev"]);
    const work = refs(dir);

    const config = deps.config.gitea!;
    config.org = "moved";
    patch(task.id, PLAIN, COPY_APP);
    const second = copyOf(task.id)!;
    expect(second).toMatchObject({ status: "copying", repo: expect.stringMatching(/^moved\//) });
    deps.tasks.finishCopy(task.id, second, { status: "ready", defaultBranch: "main", baseSha: "b".repeat(40) });
    // Also when the upstream leaves the task in between.
    patch(task.id, PLAIN);

    config.org = "orch";
    patch(task.id, PLAIN, COPY_APP);
    await deps.copies.idle();
    expect(copyOf(task.id)).toEqual(first);
    expect(refs(dir)).toEqual(work);
    expect(gitea.created).toHaveLength(1);

    config.org = "moved";
    patch(task.id, PLAIN, COPY_APP);
    expect(copyOf(task.id)).toMatchObject({ status: "ready", attempt: second.attempt });
  });

  test("tasks from Matrix share their settings but each get their own copy", async () => {
    addUpstream();
    const taskSettings = { repos: [{ github: APP, copy: true }], managerModels: { model: MODEL } };
    const { deps } = setup({ config: { matrix: { ...MATRIX, taskSettings } } });
    for (const [i, roomId] of [ROOM, "!other:ex.org"].entries()) {
      await deps.matrix!.handleMessage({ roomId, eventId: `$${i}`, sender: ALICE, body: "Do it", msgtype: "m.text" });
    }
    const tasks = deps.tasks.list(false);
    expect(tasks.map((t) => t.settings.repos[0]!.github).sort()).toEqual(tasks.map((t) => `orch/${copyRepoName(t.id, APP)}`).sort());
    expect(tasks).toHaveLength(2);
    expect(deps.config.matrix!.taskSettings!.repos).toEqual([COPY_APP]);
    await deps.copies.idle();
    deps.matrix!.stop();
  });
});

describe("lifecycle of a copy", () => {
  test("a failed first repository asks the user; a message or reopening retries it, new settings do not", async () => {
    const { deps, create, patch, copyOf, texts } = setup();
    const task = create(COPY_APP);
    await deps.copies.idle();
    expect(deps.tasks.get(task.id)!.status).toBe("needs_input");
    expect(texts(task.id, "manager")).toEqual([expect.stringContaining("Copying acme/app to Gitea failed: GitHub repository acme/app does not exist")]);
    const { attempt } = copyOf(task.id)!;
    patch(task.id, ...task.settings.repos);
    expect(copyOf(task.id)).toMatchObject({ status: "failed", attempt });

    deps.tasks.postMessage(task.id, { text: "again" });
    expect(copyOf(task.id)?.status).toBe("copying");
    await deps.copies.idle();
    expect(copyOf(task.id)?.status).toBe("failed");
    expect(managers(deps, task.id)).toEqual([]);

    addUpstream();
    deps.tasks.update(task.id, { status: "done" });
    deps.tasks.update(task.id, { status: "active" });
    await deps.copies.idle();
    expect(copyOf(task.id)).toMatchObject({ status: "ready" });
    expect(copyOf(task.id)).not.toHaveProperty("error");
    expect(managers(deps, task.id)).toHaveLength(1);
  });

  test("replacing the first repository starts the manager that waited for it", async () => {
    const { deps, create, patch } = setup();
    const task = create(COPY_APP);
    await deps.copies.idle();
    patch(task.id, PLAIN);
    expect(managers(deps, task.id)).toMatchObject([{ definition: { workspace: { repo: PLAIN.github } } }]);
  });

  test("replacing a failed first repository also starts a manager when the last one failed or was cancelled", async () => {
    addUpstream();
    for (const status of ["failed", "cancelled"] as const) {
      for (const replacement of [PLAIN, COPY_APP]) {
        const { deps, create, patch } = setup();
        const task = create(PLAIN);
        deps.db.update(schema.runs).set({ status }).where(eq(schema.runs.id, managers(deps, task.id)[0]!.id)).run();
        patch(task.id, { ...COPY_APP, github: "acme/missing" });
        await deps.copies.idle();
        expect(deps.tasks.get(task.id)!.status).toBe("needs_input");
        expect(managers(deps, task.id)).toHaveLength(1);

        patch(task.id, replacement);
        await deps.copies.idle();
        expect(deps.tasks.get(task.id)!.status).toBe("active");
        const live = managers(deps, task.id).filter((r) => r.status === "queued");
        expect(live).toMatchObject([{ definition: { workspace: { repo: deps.tasks.get(task.id)!.settings.repos[0]!.github } } }]);
      }
    }
  });

  test("new settings on a closed task, or one being closed, start no copy; reopening does", async () => {
    addUpstream();
    for (const status of ["done", "archived"] as const) {
      for (const sameRequest of [false, true]) {
        const { deps, gitea, create, patch, copyOf } = setup();
        const task = create(PLAIN);
        if (sameRequest) {
          deps.tasks.update(task.id, { status, settings: { ...task.settings, repos: [PLAIN, COPY_APP] } });
        } else {
          deps.tasks.update(task.id, { status });
          patch(task.id, PLAIN, COPY_APP);
        }
        await deps.copies.idle();
        expect(copyOf(task.id)?.status).toBe("copying");
        expect(gitea.created).toEqual([]);
        deps.tasks.update(task.id, { status: "active" });
        await deps.copies.idle();
        expect(copyOf(task.id)?.status).toBe("ready");
      }
    }
  });

  test("other repositories do not keep the manager waiting: it gets notes, with errors as untrusted data", async () => {
    addUpstream();
    const { deps, create, texts } = setup();
    const task = create(PLAIN, COPY_APP, { ...COPY_APP, github: "acme/missing" });
    expect(managers(deps, task.id)).toHaveLength(1);
    await deps.copies.idle();
    const notes = texts(task.id, "event");
    expect(notes).toHaveLength(2);
    expect(notes.find((t) => t.startsWith("The copy of acme/app is ready"))).toContain(copyRepoName(task.id, APP));
    expect(notes.find((t) => t.startsWith("Copying acme/missing"))).toMatch(/<untrusted_pr_text>\n.*does not exist.*\n<\/untrusted_pr_text>$/);
    expect(deps.tasks.get(task.id)!.status).toBe("active");
  });

  test("a first repository that becomes ready next to a live manager is a note", async () => {
    addUpstream();
    const { deps, create, patch, texts } = setup();
    const task = create(PLAIN);
    patch(task.id, COPY_APP);
    await deps.copies.idle();
    expect(managers(deps, task.id)).toHaveLength(1);
    expect(texts(task.id, "event")).toEqual([expect.stringContaining("is ready")]);
  });

  test("archived while copying: only the record changes, and reopening starts the manager", async () => {
    addUpstream();
    const { deps, gitea, create, copyOf, texts } = setup();
    const gate = hold(gitea);
    const task = create(COPY_APP);
    await gate.reached();
    deps.tasks.update(task.id, { status: "archived" });
    gate.open();
    await deps.copies.idle();
    expect(copyOf(task.id)?.status).toBe("ready");
    expect(deps.tasks.get(task.id)!.status).toBe("archived");
    expect([managers(deps, task.id), texts(task.id, "event"), texts(task.id, "manager")]).toEqual([[], [], []]);
    deps.tasks.update(task.id, { status: "active" });
    expect(managers(deps, task.id)).toHaveLength(1);
  });

  test("removed while copying: nothing is pushed or recorded; added again meanwhile: it is copied anew", async () => {
    addUpstream();
    for (const again of [false, true]) {
      const { deps, gitea, create, patch, copyOf } = setup();
      const gate = hold(gitea);
      const task = create(PLAIN, COPY_APP);
      const before = copyOf(task.id)!.attempt;
      await gate.reached();
      patch(task.id, PLAIN);
      if (again) patch(task.id, PLAIN, COPY_APP);
      gate.open();
      await deps.copies.idle();
      const dir = gitea.dirOf(copyRepoName(task.id, APP));
      if (again) {
        expect(copyOf(task.id)?.status).toBe("ready");
        expect(copyOf(task.id)?.attempt).not.toBe(before);
        expect(gitea.created).toHaveLength(2);
        expect(refs(dir)).toEqual(expectedRefs());
      } else {
        expect(copyOf(task.id)).toBeUndefined();
        expect(refs(dir)).toEqual({});
      }
      expect(deps.tasks.get(task.id)!.settings.repos).toHaveLength(again ? 2 : 1);
    }
  });

  test("the outcome of an attempt that was replaced during its push is dropped", async () => {
    addUpstream();
    const { deps, create, patch, copyOf } = setup();
    const task = create(PLAIN, COPY_APP);
    const old = copyOf(task.id)!;
    patch(task.id, PLAIN);
    patch(task.id, PLAIN, COPY_APP);
    deps.tasks.finishCopy(task.id, old, { status: "ready", defaultBranch: "old", baseSha: "a".repeat(40) });
    expect(copyOf(task.id)?.status).toBe("copying");
    await deps.copies.idle();
    expect(copyOf(task.id)).toMatchObject({ status: "ready", defaultBranch: "main" });
  });

  test("a restart continues the copies of open tasks and removes this server's leftover temp dirs", async () => {
    addUpstream();
    const first = setup();
    const gate = hold(first.gitea);
    const open = first.create(COPY_APP);
    const done = first.create(COPY_APP);
    await gate.reached(2);
    first.deps.tasks.update(done.id, { status: "done" });
    const leftovers = tmpEntries();
    expect(leftovers).toHaveLength(2);
    const stopped = first.deps.copies.stop();
    gate.open();
    await stopped;
    // An interrupted copy is no failure, and it cleans up after itself.
    expect(first.copyOf(open.id)?.status).toBe("copying");
    expect(tmpEntries()).toEqual([]);

    // What a crash would have left, and another server's.
    for (const name of [leftovers[0]!, "orch-copy-0123456789-abcdef"]) mkdirSync(join(root, "tmp", name));
    const { deps, copyOf } = setup();
    for (const id of [open.id, done.id]) {
      const { settings, copies, status } = first.deps.tasks.get(id)!;
      addTask(deps, { id, settings, copies, status });
    }
    deps.copies.resume();
    await deps.copies.idle();
    expect(copyOf(open.id)?.status).toBe("ready");
    expect(copyOf(done.id)?.status).toBe("copying");
    while (tmpEntries().length > 1) await Bun.sleep(5);
    expect(tmpEntries()).toEqual(["orch-copy-0123456789-abcdef"]);
    // Reopening picks up what the restart left alone.
    deps.tasks.update(done.id, { status: "active" });
    await deps.copies.idle();
    expect(copyOf(done.id)?.status).toBe("ready");
  });
});

describe("import_repo", () => {
  /** A task on `repos` with a live manager run, and the tool called from it. */
  function live(env: ReturnType<typeof setup>, ...repos: TaskRepo[]) {
    const task = env.create(...repos);
    const manager = managers(env.deps, task.id)[0]!;
    env.deps.db.update(schema.runs).set({ status: "running", runnerId: "r1" }).where(eq(schema.runs.id, manager.id)).run();
    const importRepo = (repo: string) => dispatchManagerTool(env.deps, manager.id, { name: "import_repo", args: { repo } });
    return { id: task.id, importRepo, repos: () => env.deps.tasks.get(task.id)!.settings.repos };
  }

  test("returns before the copy is made, whose success is a note; a repeat call in any casing returns its state", async () => {
    addUpstream();
    const env = setup();
    const gate = hold(env.gitea);
    const { id, importRepo, repos } = live(env, PLAIN);
    const copy = { repo: `orch/${copyRepoName(id, APP)}`, host: "gitea", upstream: APP };
    expect(await importRepo(APP)).toEqual({ ...copy, status: "copying" });
    expect(repos()).toEqual([PLAIN, { host: "gitea", github: copy.repo, upstream: APP }]);
    expect(await importRepo("Acme/APP")).toEqual({ ...copy, status: "copying" });
    gate.open();
    await env.deps.copies.idle();
    expect(env.texts(id, "event")).toEqual([expect.stringContaining("The copy of acme/app is ready")]);
    expect(await importRepo("Acme/APP")).toEqual({ ...copy, status: "ready" });
    expect(repos()).toHaveLength(2);
    expect(env.gitea.created).toHaveLength(1);

    // Removed and imported again: the finished copy is used at once.
    env.patch(id, PLAIN);
    expect(await importRepo(APP)).toEqual({ ...copy, status: "ready" });
  });

  test("a failure is a note, and only the user retries it", async () => {
    const env = setup();
    const { id, importRepo } = live(env, PLAIN);
    await importRepo(APP);
    await env.deps.copies.idle();
    expect(env.texts(id, "event")).toEqual([expect.stringMatching(/^Copying acme\/app .*failed/)]);
    const { attempt } = env.copyOf(id)!;
    expect(await importRepo(APP)).toMatchObject({ status: "failed", error: expect.stringMatching(/^<untrusted_pr_text>\n.*does not exist/) });
    expect(env.copyOf(id)).toMatchObject({ status: "failed", attempt });
    env.deps.tasks.postMessage(id, { text: "again" });
    expect(env.copyOf(id)?.status).toBe("copying");
    await env.deps.copies.idle();
  });

  test("refuses a repository of the task, an eleventh one, and a server without Gitea", async () => {
    const env = setup();
    const { id, importRepo, repos } = live(env, PLAIN);
    await expect(importRepo("Acme/Plain")).rejects.toThrow("is a GitHub repository of this task already");
    await expect(importRepo("Acme/Plain")).rejects.toBeInstanceOf(ManagerToolError);
    const ten = Array.from({ length: 10 }, (_, i): TaskRepo => ({ host: "github", github: `acme/r${i}` }));
    env.patch(id, ...ten);
    await expect(importRepo(APP)).rejects.toThrow("at most 10");
    expect(repos()).toEqual(ten);
    // One that is there already is no eleventh one.
    env.patch(id, ...ten.slice(1), COPY_APP);
    expect(await importRepo(APP)).toMatchObject({ upstream: APP });
    await env.deps.copies.idle();

    const plain = setup({ config: { gitea: null } });
    const without = live(plain, PLAIN);
    await expect(without.importRepo(APP)).rejects.toThrow("Gitea is not configured");
    expect(without.repos()).toEqual([PLAIN]);
  });

  test("keeps settings the user changed right before", async () => {
    addUpstream();
    const env = setup();
    const { id, importRepo, repos } = live(env, PLAIN);
    const other: TaskRepo = { host: "github", github: "acme/other" };
    env.deps.tasks.update(id, { settings: { ...env.deps.tasks.get(id)!.settings, repos: [PLAIN, other], maxParallelRuns: 7 } });
    await importRepo(APP);
    expect(repos().map((r) => r.upstream ?? r.github)).toEqual(["acme/plain", "acme/other", APP]);
    expect(env.deps.tasks.get(id)!.settings.maxParallelRuns).toBe(7);
    await env.deps.copies.idle();
  });
});

test("manager tools start no run on a copy that is not ready", async () => {
  addUpstream();
  const { deps, gitea, create } = setup();
  const gate = hold(gitea);
  const task: TaskRow = create(PLAIN, COPY_APP, { ...COPY_APP, github: "acme/missing" });
  const manager = managers(deps, task.id)[0]!;
  deps.db.update(schema.runs).set({ status: "running", runnerId: "r1" }).where(eq(schema.runs.id, manager.id)).run();
  const tool = (call: ManagerToolCall) => dispatchManagerTool(deps, manager.id, call);
  const [, copy, missing] = task.settings.repos as [TaskRepo, TaskRepo, TaskRepo];
  const definition = (repo: string) => flowDef({ workspace: { kind: "github_repo", host: "gitea", repo, access: "ro" }, steps: [{ id: "p", name: "P", kind: "prompt", prompt: "look" }] });
  const now = Date.now();
  for (const [id, repo] of [["copy", copy], ["missing", missing]] as const) {
    deps.db.insert(schema.flows).values({ id, name: id, definition: definition(repo.github), version: 1, createdAt: now, updatedAt: now }).run();
  }
  const child = addRun(deps, { taskId: task.id, role: "worker", status: "failed", definition: definition(copy.github) });
  await gate.reached();
  const calls: ManagerToolCall[] = [
    { name: "start_run", args: { flowId: "copy" } },
    { name: "retry_run", args: { runId: child } },
    { name: "resolve_conflicts", args: { repo: copy.github, number: 1 } },
  ];
  for (const call of calls) await expect(tool(call)).rejects.toThrow("acme/app is still being copied");
  gate.open();
  await deps.copies.idle();
  await expect(tool({ name: "start_run", args: { flowId: "missing" } })).rejects.toThrow(/failed: <untrusted_pr_text>/);
  expect(await tool({ name: "start_run", args: { flowId: "copy" } })).toMatchObject({ runId: expect.any(String) });
});
