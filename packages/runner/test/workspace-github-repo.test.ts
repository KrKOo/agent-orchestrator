// `github_repo` workspaces (issue #48): a shared read-only bare cache per repository plus an independent run repo
// per run that borrows the cache's objects through alternates.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssignedRun, FlowDefinition, type GitHubTokenParams } from "@orch/protocol";
import { ulid } from "ulid";
import type { KubernetesSandboxConfig, RunnerConfig } from "../src/config";
import { PUSH_BUNDLE_FILE, pushBundle, type PushBundleOptions } from "../src/git";
import { bundleInSandbox } from "../src/job";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import { mountToSubPath } from "../src/sandbox/kubernetes";
import { type Mount, type Sandbox, sinkToWritable } from "../src/sandbox/types";
import {
  forcePushLease,
  orchBranch,
  ownBranchPushLease,
  type PreparedWorkspace,
  prepareWorkspace,
  repoCacheDir,
  resolveWorkspacePath,
  type WorkspaceContext,
} from "../src/workspace";

let root: string;
let config: RunnerConfig;
/** Stand-in for github.com: `<ghRoot>/acme/widget.git` (default branch `main`, plus `dev` and `orch/task-1`). */
let ghRoot: string;
let work: string;
let mainSha: string;
let devSha: string;
let taskSha: string;

function sh(cwd: string, ...argv: string[]): string {
  const res = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

/** Commits a new file on `branch` of the work clone and pushes it to the fake GitHub remote; returns its sha. */
function pushCommit(branch: string, file: string): string {
  if (sh(work, "git", "symbolic-ref", "--short", "HEAD") !== branch) sh(work, "git", "checkout", "-q", branch);
  writeFileSync(join(work, file), `${file}\n`);
  sh(work, "git", "add", ".");
  sh(work, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
  sh(work, "git", "push", "-q", join(ghRoot, "acme", "widget.git"), branch);
  return sh(work, "git", "rev-parse", "HEAD");
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

/** A workspace context whose `rpc` records every call and hands out `read-token`. */
function wctx(runId: string): WorkspaceContext & { calls: GitHubTokenParams[] } {
  const calls: GitHubTokenParams[] = [];
  return {
    calls,
    runDir: join(config.dataDir, "runs", runId),
    rpc: async <T>(_method: string, params: GitHubTokenParams) => {
      calls.push(params);
      return { token: "read-token" } as T;
    },
    gitUrl: `file://${ghRoot}`,
    log: () => {},
  };
}

/** The Gitea counterpart: `gitea.token` reports `url`, while git runs against the same local remote. */
function giteaCtx(runId: string, url = "https://gitea.test"): WorkspaceContext & { methods: string[] } {
  const methods: string[] = [];
  return {
    methods,
    runDir: join(config.dataDir, "runs", runId),
    rpc: async <T>(method: string) => {
      methods.push(method);
      return { token: "gitea-read", url } as T;
    },
    gitUrl: "https://github.invalid",
    giteaGitUrl: `file://${ghRoot}`,
    log: () => {},
  };
}

function repoRun(workspace: Record<string, unknown> = {}, over: Partial<AssignedRun> = {}, steps: unknown[] = []): AssignedRun {
  const definition = FlowDefinition.parse({
    name: "gh",
    workspace: { kind: "github_repo", repo: "acme/widget", ...workspace },
    harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
    steps: [{ kind: "prompt", id: "p", name: "P", prompt: "x" }, ...steps],
  });
  return { runId: ulid(), trust: "owner", definition, inputs: {}, ...over };
}

/** Runs the sandbox side of a push for real, on the host. */
const hostSandbox: Sandbox = {
  exec: (argv, cwd) => {
    const proc = Bun.spawn(argv, { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    return { stdin: sinkToWritable(proc.stdin), stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
  },
  writeFiles: async () => {},
  destroy: async () => true,
};

/** `git_push` of a run's own branch as the job does it: export in the "sandbox", then push from the quarantine. */
async function pushRun(ws: PreparedWorkspace, runDir: string, over: Partial<PushBundleOptions> = {}): Promise<string> {
  const bundleFile = join(runDir, PUSH_BUNDLE_FILE);
  const { cacheObjects, fetched } = ws.pushInSandbox!;
  await bundleInSandbox(hostSandbox, ws.hostPath, bundleFile, fetched.map((f) => f.sha), new AbortController().signal);
  return pushBundle({
    runDir,
    bundleFile,
    repo: ws.repo!,
    branch: ws.branch!,
    token: "write-token",
    baseUrl: `file://${ghRoot}`,
    cacheObjects,
    fetched,
    leaseSha: null,
    log: () => {},
    ...over,
  });
}

/** A commit the agent makes in the sandbox; returns its sha. */
function agentCommit(ws: PreparedWorkspace, file: string): string {
  writeFileSync(join(ws.hostPath, file), `${file}\n`);
  sh(ws.hostPath, "git", "add", "-A");
  sh(ws.hostPath, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
  return sh(ws.hostPath, "git", "rev-parse", "HEAD");
}

const remoteSha = (branch: string, repo = "widget"): string =>
  sh(root, "git", "--git-dir", join(ghRoot, "acme", `${repo}.git`), "rev-parse", `refs/heads/${branch}`);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "wsghrepo-")));
  config = {
    serverUrl: "ws://127.0.0.1:1/runner/ws",
    token: "t",
    runnerId: "test-runner",
    labels: [],
    maxConcurrentJobs: 1,
    maxManagers: 1,
    maxAssistants: 2,
    allowedRoots: [],
    acceptUntrusted: true,
    dataDir: join(root, "data"),
    skillDirs: [],
    commandDirs: [],
    ports: { mcp: 7802, broker: 7803, gateway: 7804 },
    hostBind: "127.0.0.1",
    git: { authorName: "Orch Test", authorEmail: "orch@test" },
    sandbox: { provider: "docker", resources: DEFAULT_SANDBOX_RESOURCES },
  };
  ghRoot = join(root, "gh");
  mkdirSync(join(ghRoot, "acme"), { recursive: true });
  sh(root, "git", "init", "-q", "--bare", "-b", "main", join(ghRoot, "acme", "widget.git"));
  work = join(root, "work");
  mkdirSync(work);
  sh(work, "git", "init", "-q", "-b", "main");
  mainSha = pushCommit("main", "a.txt");
  sh(work, "git", "checkout", "-q", "-b", "dev");
  devSha = pushCommit("dev", "dev.txt");
  sh(work, "git", "checkout", "-q", "-b", "orch/task-1", "main");
  taskSha = pushCommit("orch/task-1", "task.txt");
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("github_repo workspace", () => {
  test("an independent run repo on its own branch at the remote default branch, borrowing the cache's objects", async () => {
    const run = repoRun();
    const ctx = wctx(run.runId);
    const ws = await prepareWorkspace(run, config, ctx);
    const dir = join(config.dataDir, "worktrees", run.runId);
    const cache = join(config.dataDir, "repos", "acme", "widget.git");
    expect(repoCacheDir(config, "Acme/Widget")).toBe(cache);

    expect(ws.branch).toBe(`orch/${run.runId.toLowerCase()}`);
    expect(ws.repo).toEqual({ owner: "acme", name: "widget" });
    expect(ws.gitEnv).toEqual({ GIT_DIR: join(dir, ".git"), GIT_COMMON_DIR: join(dir, ".git"), GIT_WORK_TREE: dir });
    expect(ctx.calls).toEqual([{ runId: run.runId, repo: "acme/widget", access: "read" }]);

    // Its own repo, not a worktree of the cache.
    expect(sh(dir, "git", "rev-parse", "--git-common-dir")).toBe(".git");
    expect(statSync(join(dir, ".git")).isDirectory()).toBe(true);
    expect(existsSync(join(cache, "worktrees"))).toBe(false);
    expect(readFileSync(join(dir, ".git", "objects", "info", "alternates"), "utf8")).toBe(`${join(cache, "objects")}\n`);
    expect(sh(cache, "git", "config", "gc.auto")).toBe("0");
    expect(sh(cache, "git", "config", "maintenance.auto")).toBe("false");
    // No remote configured anywhere: fetches and pushes name the URL.
    expect(sh(cache, "git", "remote")).toBe("");
    expect(sh(dir, "git", "remote")).toBe("");

    expect(sh(dir, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe(ws.branch!);
    expect(sh(dir, "git", "rev-parse", "HEAD")).toBe(mainSha);
    expect(sh(dir, "git", "rev-parse", "refs/orch/remote/main")).toBe(mainSha);
    expect(existsSync(join(dir, "a.txt"))).toBe(true);
  });

  test("baseRef and the baseBranch override pick the start branch", async () => {
    const run = repoRun({ baseRef: "dev" });
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    expect(sh(ws.hostPath, "git", "rev-parse", "HEAD")).toBe(devSha);

    const task = repoRun({ baseRef: "dev" }, { overrides: { baseBranch: "orch/task-1", fetchBranches: ["main"] } });
    const tws = await prepareWorkspace(task, config, wctx(task.runId));
    expect(tws.overrides).toEqual({ baseBranch: "orch/task-1", fetchBranches: ["main"] });
    expect(sh(tws.hostPath, "git", "rev-parse", "HEAD")).toBe(taskSha);
    expect(sh(tws.hostPath, "git", "rev-parse", "refs/orch/remote/main")).toBe(mainSha);
    expect(sh(tws.hostPath, "git", "rev-parse", "refs/orch/remote/orch/task-1")).toBe(taskSha);
  });

  test("forcePush records the push target's remote sha as the lease", async () => {
    const run = repoRun({}, { overrides: { pushBranch: "orch/task-1", forcePush: true } });
    const ctx = wctx(run.runId);
    await prepareWorkspace(run, config, ctx);
    expect(await forcePushLease(ctx.runDir)).toBe(taskSha);
  });

  test("rw mounts: the run repo and its .git writable, hooks/config/alternates and the cache read-only", async () => {
    const run = repoRun({}, {}, [{ kind: "git_snapshot", id: "snap", name: "Snap" }]);
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    const dir = ws.hostPath;
    const gitDir = join(dir, ".git");
    const cache = repoCacheDir(config, "acme/widget");
    const mount = (p: string, readonly: boolean) => ({ hostPath: p, containerPath: p, readonly });
    expect(ws.mounts).toEqual([
      mount(dir, false),
      mount(gitDir, false),
      mount(join(gitDir, "hooks"), true),
      mount(join(gitDir, "config"), true),
      { hostPath: join(config.dataDir, "runs", run.runId, "alternates"), containerPath: join(gitDir, "objects", "info", "alternates"), readonly: true },
      mount(cache, true),
      { hostPath: join(config.dataDir, "runs", run.runId, "context"), containerPath: "/orch/context", readonly: true },
    ]);
  });

  test("ro: the run repo is mounted read-only with a detached HEAD", async () => {
    const run = repoRun({ access: "ro" });
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    const cache = repoCacheDir(config, "acme/widget");
    expect(ws.branch).toBeUndefined();
    expect(ws.mounts).toEqual([
      { hostPath: ws.hostPath, containerPath: ws.hostPath, readonly: true },
      { hostPath: cache, containerPath: cache, readonly: true },
    ]);
    expect(sh(ws.hostPath, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(sh(ws.hostPath, "git", "rev-parse", "HEAD")).toBe(mainSha);
  });

  test("on the kubernetes provider, rw and ro mounts keep their access as subPaths of the data claim", async () => {
    const env = { dataDir: config.dataDir, k8s: { dataClaim: "orch-runner-data" } as KubernetesSandboxConfig };
    const toVolumes = (mounts: Mount[]) => Promise.all(mounts.map((m) => mountToSubPath(m, env, () => {})));

    const rwRun = repoRun({}, {}, [{ kind: "git_snapshot", id: "snap", name: "Snap" }]);
    const rw = await prepareWorkspace(rwRun, config, wctx(rwRun.runId));
    const dir = rw.hostPath;
    const gitDir = join(dir, ".git");
    const sub = `worktrees/${rwRun.runId}`;
    expect(await toVolumes(rw.mounts)).toEqual([
      { name: "data", mountPath: dir, subPath: sub },
      { name: "data", mountPath: gitDir, subPath: `${sub}/.git` },
      { name: "data", mountPath: join(gitDir, "hooks"), subPath: `${sub}/.git/hooks`, readOnly: true },
      { name: "data", mountPath: join(gitDir, "config"), subPath: `${sub}/.git/config`, readOnly: true },
      // A host-only file over the in-tree one: the sandbox cannot repoint the run repo's object store at anything but the cache.
      { name: "data", mountPath: join(gitDir, "objects", "info", "alternates"), subPath: `runs/${rwRun.runId}/alternates`, readOnly: true },
      { name: "data", mountPath: repoCacheDir(config, "acme/widget"), subPath: "repos/acme/widget.git", readOnly: true },
      { name: "data", mountPath: "/orch/context", subPath: `runs/${rwRun.runId}/context`, readOnly: true },
    ]);

    const roRun = repoRun({ access: "ro" });
    const ro = await prepareWorkspace(roRun, config, wctx(roRun.runId));
    expect(await toVolumes(ro.mounts)).toEqual([
      { name: "data", mountPath: ro.hostPath, subPath: `worktrees/${roRun.runId}`, readOnly: true },
      { name: "data", mountPath: repoCacheDir(config, "acme/widget"), subPath: "repos/acme/widget.git", readOnly: true },
    ]);
  });

  // A local_path workspace there would let one run's sandbox poison the cache every later run of the repo mounts.
  test("runner-owned dirs are never local_path workspaces, even under an allowed root", async () => {
    const run = repoRun();
    await prepareWorkspace(run, config, wctx(run.runId));
    const cfg = { ...config, allowedRoots: [root] };
    const cache = repoCacheDir(config, "acme/widget");
    const repos = join(config.dataDir, "repos");
    await expect(resolveWorkspacePath(cache, cfg)).rejects.toThrow(`Workspace path ${cache} is inside the runner-owned ${repos}, which is never a workspace`);

    // A sibling of the owned dirs is a normal workspace.
    const project = join(config.dataDir, "projects", "app");
    mkdirSync(project, { recursive: true });
    expect(await resolveWorkspacePath(project, cfg)).toBe(project);

    // The check runs on the realpath.
    const link = join(config.dataDir, "projects", "cache-link");
    symlinkSync(cache, link);
    await expect(resolveWorkspacePath(link, cfg)).rejects.toThrow(`Workspace path ${cache} is inside the runner-owned ${repos}`);

    // Allowed roots that contain the owned dirs stay usable for other paths, but are not workspaces themselves.
    for (const parent of [config.dataDir, root]) {
      await expect(resolveWorkspacePath(parent, cfg)).rejects.toThrow(`Workspace path ${parent} contains the runner-owned ${repos}`);
    }
  });

  test("the token never lands on disk", async () => {
    const run = repoRun();
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    const cache = repoCacheDir(config, "acme/widget");
    const basic = Buffer.from("x-access-token:read-token").toString("base64");
    for (const file of [...filesUnder(cache), ...filesUnder(ws.hostPath)]) {
      const text = readFileSync(file, "latin1");
      expect(text.includes("read-token") || text.includes(basic), file).toBe(false);
    }
  });

  test("the host pushes an exported bundle from a quarantine repo; the run repo and cache are untouched", async () => {
    const run = repoRun();
    const ctx = wctx(run.runId);
    const ws = await prepareWorkspace(run, config, ctx);
    expect(ws.commitInSandbox).toBe(true);
    const cacheObjects = join(repoCacheDir(config, "acme/widget"), "objects");
    expect(ws.pushInSandbox).toEqual({ cacheObjects, fetched: [{ branch: "main", sha: remoteSha("main") }] });
    const cache = repoCacheDir(config, "acme/widget");
    const refsBefore = sh(cache, "git", "for-each-ref");
    const objectsBefore = filesUnder(join(cache, "objects")).sort();
    const sha = agentCommit(ws, "new.txt");

    // The sandbox exports; the host only opens the destination. No host git runs on the run repo.
    const pushed = await pushRun(ws, ctx.runDir);

    expect(pushed).toBe(sha);
    expect(sh(root, "git", "--git-dir", join(ghRoot, "acme", "widget.git"), "rev-parse", `refs/heads/${ws.branch}`)).toBe(sha);
    expect(sh(cache, "git", "for-each-ref")).toBe(refsBefore);
    expect(filesUnder(join(cache, "objects")).sort()).toEqual(objectsBefore);
    expect(filesUnder(join(cache, "objects")).includes(join(cache, "objects", "pack", `${sha}.pack`))).toBe(false);
    expect(existsSync(join(ctx.runDir, "push-quarantine.git"))).toBe(false);
  });

  test("the push is not redirected to another repository's cache by sandbox-planted git metadata", async () => {
    // A second repository B: its cache is a separate bare repo with a commit the run must not publish.
    const bWork = join(root, "b-work");
    mkdirSync(bWork);
    sh(bWork, "git", "init", "-q", "-b", "main");
    const bCache = join(config.dataDir, "repos", "acme", "other.git");
    mkdirSync(join(config.dataDir, "repos", "acme"), { recursive: true });
    sh(root, "git", "init", "-q", "--bare", "-b", "main", bCache);
    writeFileSync(join(bWork, "b.txt"), "secret\n");
    sh(bWork, "git", "add", ".");
    sh(bWork, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "B secret");
    const bSha = sh(bWork, "git", "rev-parse", "HEAD");
    sh(bWork, "git", "push", "-q", bCache, "main");

    const run = repoRun();
    const ctx = wctx(run.runId);
    const ws = await prepareWorkspace(run, config, ctx);
    // A commit the sandbox actually made in repository A.
    writeFileSync(join(ws.hostPath, "a.txt"), "A work\n");
    sh(ws.hostPath, "git", "add", "-A");
    sh(ws.hostPath, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "A work");
    const aSha = sh(ws.hostPath, "git", "rev-parse", "HEAD");

    // The sandbox exports its own bundle before any hostile metadata is planted. In production this is the
    // normal export; here it keeps the fake (host-run) sandbox from following the `commondir` itself.
    const bundleFile = join(ctx.runDir, PUSH_BUNDLE_FILE);
    mkdirSync(ctx.runDir, { recursive: true });
    const bundle = Bun.spawnSync(["git", "bundle", "create", bundleFile, "HEAD"], { cwd: ws.hostPath, stdout: "pipe", stderr: "pipe" });
    expect(bundle.exitCode).toBe(0);
    expect(sh(ws.hostPath, "git", "rev-parse", "HEAD")).toBe(aSha);

    // What a hostile sandbox plants in the .git it owns: a `commondir` and refs/objects symlinks into another
    // repository's cache. The old production push (`pushBranch` with `ws.gitEnv`) is pure host git on the run
    // repo and resolves B's HEAD, refs and objects: it publishes B with A's scoped token.
    writeFileSync(join(ws.hostPath, ".git", "commondir"), `${bCache}\n`);
    rmSync(join(ws.hostPath, ".git", "refs"), { recursive: true });
    symlinkSync(join(bCache, "refs"), join(ws.hostPath, ".git", "refs"));
    rmSync(join(ws.hostPath, ".git", "objects"), { recursive: true });
    symlinkSync(join(bCache, "objects"), join(ws.hostPath, ".git", "objects"));
    // Detached HEAD at B's commit: the run branch ref itself does not exist in B's refs.
    writeFileSync(join(ws.hostPath, ".git", "HEAD"), `${bSha}\n`);

    const oldEnv = { ...process.env, ...ws.gitEnv, GIT_TERMINAL_PROMPT: "0" };
    const oldHostPush = Bun.spawnSync(
      ["git", "push", `file://${ghRoot}/acme/widget.git`, "HEAD:refs/heads/orch/old-host-path"],
      { cwd: ws.hostPath, env: oldEnv, stdout: "pipe", stderr: "pipe" },
    );
    expect(oldHostPush.exitCode).toBe(0);
    expect(sh(root, "git", "--git-dir", join(ghRoot, "acme", "widget.git"), "rev-parse", "refs/heads/orch/old-host-path")).toBe(bSha);

    // The production path never runs host git on the run repo. The quarantine only reads the bundle the sandbox
    // exported, so the same planted metadata is irrelevant and A's own commit is pushed to A's run branch.
    const pushed = await pushBundle({
      runDir: ctx.runDir,
      bundleFile,
      repo: ws.repo!,
      branch: ws.branch!,
      token: "write-token",
      baseUrl: `file://${ghRoot}`,
      ...ws.pushInSandbox!,
      leaseSha: null,
      log: () => {},
    });
    expect(pushed).toBe(aSha);
    expect(sh(root, "git", "--git-dir", join(ghRoot, "acme", "widget.git"), "rev-parse", `refs/heads/${ws.branch}`)).toBe(aSha);
    expect(aSha).not.toBe(bSha);
  });

  test("a push sends only the run's own objects, also after the base branch moved on", async () => {
    const big = join(ghRoot, "acme", "big.git");
    const bigWork = join(root, "big-work");
    mkdirSync(bigWork);
    sh(root, "git", "init", "-q", "--bare", "-b", "main", big);
    // Keep every received pack, so `in-pack` counts what pushes sent; no
    // background maintenance, which would repack while the test counts.
    sh(big, "git", "config", "receive.unpackLimit", "1");
    sh(big, "git", "config", "receive.autogc", "false");
    sh(bigWork, "git", "init", "-q", "-b", "main");
    const commit = (n: number) => {
      writeFileSync(join(bigWork, `f${n}.txt`), `${n}\n`);
      sh(bigWork, "git", "add", ".");
      sh(bigWork, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", `c${n}`);
    };
    for (let n = 0; n < 30; n++) commit(n);
    sh(bigWork, "git", "push", "-q", big, "main");
    const received = () => Number(/^in-pack: (\d+)$/m.exec(sh(big, "git", "count-objects", "-v"))![1]);
    expect(received()).toBe(90);

    const run = repoRun({ repo: "acme/big" });
    const ctx = wctx(run.runId);
    const ws = await prepareWorkspace(run, config, ctx);
    const base = remoteSha("main", "big");
    commit(30);
    sh(bigWork, "git", "push", "-q", big, "main");
    const cache = repoCacheDir(config, "acme/big");
    const refsBefore = sh(cache, "git", "for-each-ref");

    const sha = agentCommit(ws, "agent.txt");
    const before = received();
    const logs: string[] = [];
    expect(await pushRun(ws, ctx.runDir, { log: (text) => logs.push(text) })).toBe(sha);
    expect(remoteSha(ws.branch!, "big")).toBe(sha);
    expect(received() - before).toBeLessThan(10);
    expect(logs).toEqual([]);
    // The bundle leaves the base out too: it names it as a prerequisite.
    expect(readFileSync(join(ctx.runDir, PUSH_BUNDLE_FILE), "latin1")).toContain(`\n-${base} `);
    // The moved tip went into the quarantine, not into the shared cache.
    expect(sh(cache, "git", "for-each-ref")).toBe(refsBefore);
  });

  test("a run without a commit of its own pushes its branch at the base commit", async () => {
    const run = repoRun();
    const ctx = wctx(run.runId);
    const ws = await prepareWorkspace(run, config, ctx);
    expect(await pushRun(ws, ctx.runDir)).toBe(remoteSha("main"));
    expect(remoteSha(ws.branch!)).toBe(remoteSha("main"));
  });

  test("a continuing resume pushes with the recorded base, or everything when the record is missing or invalid", async () => {
    const run = repoRun();
    const ctx = wctx(run.runId);
    const { fetched } = (await prepareWorkspace(run, config, ctx)).pushInSandbox!;
    const record = join(ctx.runDir, "push-base.json");
    const resumed = { ...run, resume: { fromStepIdx: 1, prior: [] } };
    expect((await prepareWorkspace(resumed, config, ctx)).pushInSandbox!.fetched).toEqual(fetched);

    const breakRecord = [() => rmSync(record), () => writeFileSync(record, JSON.stringify([{ branch: "main", sha: "--all" }]))];
    let leaseSha: string | null = null;
    for (const [i, breakIt] of breakRecord.entries()) {
      breakIt();
      const ws = await prepareWorkspace(resumed, config, ctx);
      expect(ws.pushInSandbox!.fetched).toEqual([]);
      const sha = agentCommit(ws, `resumed-${i}.txt`);
      expect(await pushRun(ws, ctx.runDir, { leaseSha })).toBe(sha);
      expect(remoteSha(ws.branch!)).toBe(sha);
      leaseSha = sha;
    }
  });

  test("a base branch deleted since the run started does not fail the push", async () => {
    sh(work, "git", "checkout", "-q", "-b", "doomed", "main");
    pushCommit("doomed", "doomed.txt");
    const run = repoRun({ baseRef: "doomed" });
    const ctx = wctx(run.runId);
    const ws = await prepareWorkspace(run, config, ctx);
    sh(join(ghRoot, "acme", "widget.git"), "git", "update-ref", "-d", "refs/heads/doomed");
    const sha = agentCommit(ws, "after-delete.txt");
    const logs: string[] = [];
    expect(await pushRun(ws, ctx.runDir, { log: (text) => logs.push(text) })).toBe(sha);
    expect(remoteSha(ws.branch!)).toBe(sha);
    expect(logs).toEqual([expect.stringContaining("Could not fetch doomed before the push")]);
  });

  describe("over http", () => {
    /** Git honors `http_proxy`; the loopback server must be reached directly. */
    const saved = { NO_PROXY: process.env.NO_PROXY, no_proxy: process.env.no_proxy };
    beforeAll(() => {
      process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";
    });
    afterAll(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
    const basic = Buffer.from("x-access-token:write-token").toString("base64");

    test("a failed tip fetch is logged without the token, even when the remote echoes it", async () => {
      const seen: (string | null)[] = [];
      using server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          seen.push(req.headers.get("authorization"));
          return new Response(`denied: write-token ${req.headers.get("authorization")}\n`, { status: 403, headers: { "content-type": "text/plain" } });
        },
      });
      const run = repoRun();
      const ctx = wctx(run.runId);
      const ws = await prepareWorkspace(run, config, ctx);
      agentCommit(ws, "http.txt");
      const logs: string[] = [];
      const push = pushRun(ws, ctx.runDir, { baseUrl: `http://127.0.0.1:${server.port}`, log: (text) => logs.push(text) });
      await expect(push).rejects.toThrow("403");
      expect(seen[0]).toBe(`basic ${basic}`);
      // The remote's text reached the log, so the redaction had something to remove.
      expect(logs).toEqual([expect.stringContaining("denied: *** basic ***")]);
      expect(logs[0]).not.toContain("write-token");
      expect(logs[0]).not.toContain(basic);
    });

    test("an abort during the tip fetch ends the push", async () => {
      const abort = new AbortController();
      let requests = 0;
      using server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: () => {
          requests++;
          abort.abort();
          // Git's transport helper outlives the killed git until the server answers.
          return new Response("gone", { status: 503 });
        },
      });
      const run = repoRun();
      const ctx = wctx(run.runId);
      const ws = await prepareWorkspace(run, config, ctx);
      agentCommit(ws, "abort.txt");
      const logs: string[] = [];
      const over = { baseUrl: `http://127.0.0.1:${server.port}`, signal: abort.signal, log: (text: string) => void logs.push(text) };
      await expect(pushRun(ws, ctx.runDir, over)).rejects.toThrow();
      expect(requests).toBe(1);
      expect(logs).toEqual([]);
      expect(existsSync(join(ctx.runDir, "push-quarantine.git"))).toBe(false);
    });

    /** A server that redirects everything to `target`, and one that records whether anything followed. */
    function redirecting() {
      const seen: (string | null)[] = [];
      const followed: string[] = [];
      const target = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          followed.push(req.url);
          return new Response("nothing here", { status: 404 });
        },
      });
      const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) => {
          seen.push(req.headers.get("authorization"));
          const { pathname, search } = new URL(req.url);
          return Response.redirect(`http://127.0.0.1:${target.port}${pathname}${search}`, 302);
        },
      });
      return {
        url: `http://127.0.0.1:${server.port}`,
        targetUrl: `http://127.0.0.1:${target.port}`,
        seen,
        followed,
        [Symbol.asyncDispose]: async () => {
          await Promise.all([server.stop(true), target.stop(true)]);
        },
      };
    }
    const messageOf = (p: Promise<unknown>): Promise<string> => p.then(() => "", (err: unknown) => (err as Error).message);

    test("Gitea git follows no redirect, even when the host's git config asks for it", async () => {
      await using r = redirecting();
      const gitconfig = join(root, "redirect.gitconfig");
      writeFileSync(gitconfig, `[http "${r.url}"]\n\tfollowRedirects = true\n`);
      const saved = process.env.GIT_CONFIG_GLOBAL;
      process.env.GIT_CONFIG_GLOBAL = gitconfig;
      try {
        const run = repoRun({ host: "gitea" });
        const failed = await messageOf(prepareWorkspace(run, config, { ...giteaCtx(run.runId, r.url), giteaGitUrl: undefined }));
        expect(failed).not.toBe("");
        expect(r.seen).toEqual([`basic ${Buffer.from("x-access-token:gitea-read").toString("base64")}`]);
        expect(r.followed).toEqual([]);

        const pushRunRun = repoRun({ host: "gitea" });
        const ctx = giteaCtx(pushRunRun.runId);
        const ws = await prepareWorkspace(pushRunRun, config, ctx);
        agentCommit(ws, "redirect.txt");
        const logs: string[] = [];
        const pushFailed = await messageOf(pushRun(ws, ctx.runDir, { gitea: true, baseUrl: r.url, log: (text) => logs.push(text) }));
        expect(pushFailed).not.toBe("");
        expect(r.seen).toContain(`basic ${basic}`);
        expect(r.followed).toEqual([]);
        for (const text of [failed, pushFailed, ...logs]) {
          for (const secret of ["gitea-read", "write-token", basic]) expect(text).not.toContain(secret);
        }

        // GitHub redirects renamed repositories, so there they are still followed. Also shows the server above redirects.
        const gh = repoRun({ repo: "acme/renamed" });
        await messageOf(prepareWorkspace(gh, config, { ...wctx(gh.runId), gitUrl: r.url }));
        expect(r.followed).not.toEqual([]);
      } finally {
        if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL;
        else process.env.GIT_CONFIG_GLOBAL = saved;
      }
    });

    test("Gitea git ignores the config of a repository around the data dir", async () => {
      await using r = redirecting();
      // E.g. dotfiles kept in a git repo at $HOME. The run dir is no repo itself, so git would discover this one.
      const home = join(root, "dotfiles");
      const runDir = join(home, "data", "runs", "r1");
      mkdirSync(runDir, { recursive: true });
      sh(home, "git", "init", "-q");
      const pushedHead = { branch: "orch/r1", sha: mainSha };
      for (const [key, value] of [
        [`http.${r.url}.followRedirects`, "true"],
        [`url.${r.targetUrl}/.insteadOf`, `${r.url}/`],
      ] as const) {
        sh(home, "git", "config", key, value);
        const url = `${r.url}/acme/widget.git`;
        expect(await messageOf(ownBranchPushLease(runDir, url, "orch/r1", "write-token", pushedHead, { gitea: true })), key).not.toBe("");
        expect(r.followed, key).toEqual([]);
      }
      // Both requests reached the configured server, so the checks above are not vacuous.
      expect(r.seen).toEqual([`basic ${basic}`, `basic ${basic}`]);
    });

    test("a clone error does not repeat the token the server echoes", async () => {
      using server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (req) =>
          new Response(`denied: gitea-read ${req.headers.get("authorization")}\n`, { status: 403, headers: { "content-type": "text/plain" } }),
      });
      const run = repoRun({ host: "gitea" });
      const ctx = { ...giteaCtx(run.runId, `http://127.0.0.1:${server.port}`), giteaGitUrl: undefined };
      const failed = await messageOf(prepareWorkspace(run, config, ctx));
      expect(failed).toContain("denied: *** basic ***");
      expect(failed).not.toContain("gitea-read");
    });
  });

  describe('host "gitea"', () => {
    test("clones and pushes like GitHub, from its own cache, without the token on disk", async () => {
      const run = repoRun({ host: "gitea" });
      const ctx = giteaCtx(run.runId, "https://Gitea.test/git/");
      const ws = await prepareWorkspace(run, config, ctx);
      expect(ctx.methods).toEqual(["gitea.token"]);
      expect(ws.giteaUrl).toBe("https://gitea.test/git");
      const cache = repoCacheDir(config, "acme/widget", ws.giteaUrl);
      expect(readFileSync(join(ws.hostPath, ".git", "objects", "info", "alternates"), "utf8")).toBe(`${join(cache, "objects")}\n`);
      expect(ws.mounts).toContainEqual({ hostPath: cache, containerPath: cache, readonly: true });
      expect(sh(ws.hostPath, "git", "rev-parse", "HEAD")).toBe(remoteSha("main"));

      const sha = agentCommit(ws, "gitea.txt");
      expect(await pushRun(ws, ctx.runDir, { gitea: true })).toBe(sha);
      expect(remoteSha(ws.branch!)).toBe(sha);

      const secrets = ["gitea-read", "write-token"].flatMap((t) => [t, Buffer.from(`x-access-token:${t}`).toString("base64")]);
      for (const file of [cache, ws.hostPath, ctx.runDir].flatMap(filesUnder)) {
        const text = readFileSync(file, "latin1");
        expect(secrets.some((s) => text.includes(s)), file).toBe(false);
      }
    });

    test("equal names on GitHub and on different Gitea servers have separate caches under repos/", () => {
      const dirs = [undefined, "https://a.test", "https://b.test", "https://a.test/git"].map((url) => repoCacheDir(config, "Acme/Widget", url));
      expect(new Set(dirs).size).toBe(4);
      expect(dirs[0]).toBe(join(config.dataDir, "repos", "acme", "widget.git"));
      for (const dir of dirs.slice(1)) expect(dir.startsWith(join(config.dataDir, "repos", "@gitea", ""))).toBe(true);
      // No GitHub owner can be named like the Gitea subtree.
      expect(() => repoRun({ repo: "@gitea/widget" })).toThrow();
    });

    test("only a plain http(s) base URL is used, and the error does not repeat it", async () => {
      for (const url of [`file://${ghRoot}`, "ssh://git@h.test", "ext::sh -c id", "nope", "https://user:hunter2@h.test", "https://h.test/?token=hunter2"]) {
        const run = repoRun({ host: "gitea" });
        // `giteaGitUrl` stays set: the test origin must not bypass the check.
        const failed = await prepareWorkspace(run, config, giteaCtx(run.runId, url)).then(() => "", (err: unknown) => (err as Error).message);
        expect(failed, url).toContain("The server's Gitea URL");
        expect(failed).not.toContain(url);
        expect(failed).not.toContain("hunter2");
        expect(existsSync(join(config.dataDir, "worktrees", run.runId))).toBe(false);
      }
    });

    test("a continuing resume keeps the recorded URL without an RPC; a retry from step 0 takes the new one", async () => {
      const run = repoRun({ host: "gitea" });
      const first = await prepareWorkspace(run, config, giteaCtx(run.runId));
      const moved = giteaCtx(run.runId, "https://moved.test");
      const resumed = await prepareWorkspace({ ...run, resume: { fromStepIdx: 1, prior: [] } }, config, moved);
      expect(moved.methods).toEqual([]);
      expect(resumed.giteaUrl).toBe(first.giteaUrl!);
      expect(resumed.pushInSandbox).toEqual(first.pushInSandbox!);

      writeFileSync(join(moved.runDir, "gitea-url"), "file:///etc");
      await expect(prepareWorkspace({ ...run, resume: { fromStepIdx: 1, prior: [] } }, config, moved)).rejects.toThrow("retry from the first step");

      const restarted = await prepareWorkspace({ ...run, resume: { fromStepIdx: 0, prior: [] } }, config, moved);
      expect(restarted.giteaUrl).toBe("https://moved.test");
      expect(restarted.pushInSandbox!.cacheObjects).toBe(join(repoCacheDir(config, "acme/widget", "https://moved.test"), "objects"));
    });
  });

  test("orchBranch uses the full run id so same-millisecond runs do not collide", () => {
    const a = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const b = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
    expect(a.slice(0, 10)).toBe(b.slice(0, 10));
    expect(orchBranch(a)).toBe(`orch/${a.toLowerCase()}`);
    expect(orchBranch(b)).toBe(`orch/${b.toLowerCase()}`);
    expect(orchBranch(a)).not.toBe(orchBranch(b));
  });

  test("a sandbox-planted .git/index or refs symlink redirects host writes into the cache: commitInSandbox avoids it", async () => {
    const run = repoRun();
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    expect(ws.commitInSandbox).toBe(true);
    const cache = repoCacheDir(config, "acme/widget");
    const gitEnv = { ...process.env, ...ws.gitEnv, GIT_TERMINAL_PROMPT: "0" };
    const hostGit = (...args: string[]) => {
      const res = Bun.spawnSync(["git", ...args], { cwd: ws.hostPath, env: gitEnv, stdout: "pipe", stderr: "pipe" });
      return { code: res.exitCode, out: res.stdout.toString().trim(), err: res.stderr.toString().trim() };
    };
    // A commit that exists only in the run repo, the kind a sandboxed agent makes.
    writeFileSync(join(ws.hostPath, "agent.txt"), "agent\n");
    sh(ws.hostPath, "git", "add", "-A");
    sh(ws.hostPath, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "agent change");
    const agentSha = sh(ws.hostPath, "git", "rev-parse", "HEAD");

    // What the sandbox could plant in the .git it owns. GIT_DIR/GIT_COMMON_DIR cannot stop these: git still reads a
    // symlinked index and refs directory. `commitInSandbox` is why the host never writes here.
    rmSync(join(ws.hostPath, ".git", "index"));
    symlinkSync(join(cache, "index"), join(ws.hostPath, ".git", "index"));
    rmSync(join(ws.hostPath, ".git", "refs"), { recursive: true });
    symlinkSync(join(cache, "refs"), join(ws.hostPath, ".git", "refs"));

    const added = hostGit("add", "-A");
    const updated = hostGit("update-ref", "refs/heads/orch/host-write", agentSha);
    expect({ add: added.code, update: updated.code, err: updated.err }).toEqual({ add: 0, update: 0, err: "" });
    expect(sh(cache, "git", "rev-parse", "refs/heads/orch/host-write")).toBe(agentSha);
    // The cache now points at an object it does not have: a corrupt shared cache.
    expect(Bun.spawnSync(["git", "--git-dir", cache, "cat-file", "-e", agentSha]).exitCode).not.toBe(0);

    // Restore the shared cache for the tests that follow: the corrupt ref is exactly the damage the design prevents.
    // The cache is bare; it has no index of its own.
    rmSync(join(cache, "refs", "heads", "orch", "host-write"));
    rmSync(join(cache, "index"), { force: true });
  });
  test("concurrent prepares of one repository both succeed, each at the sha it fetched", async () => {
    const a = repoRun();
    const b = repoRun({ baseRef: "dev" });
    const [wa, wb] = await Promise.all([prepareWorkspace(a, config, wctx(a.runId)), prepareWorkspace(b, config, wctx(b.runId))]);
    expect(sh(wa.hostPath, "git", "rev-parse", "HEAD")).toBe(sh(wa.hostPath, "git", "rev-parse", "refs/orch/remote/main"));
    expect(sh(wa.hostPath, "git", "rev-parse", "HEAD")).toBe(mainSha);
    expect(sh(wb.hostPath, "git", "rev-parse", "HEAD")).toBe(devSha);
  });

  test("untrusted runs are refused", async () => {
    const run = repoRun({}, { trust: "untrusted" });
    await expect(prepareWorkspace(run, config, wctx(run.runId))).rejects.toThrow("Untrusted runs cannot use a github_repo workspace");
  });

  test("a continuing resume keeps the tree without fetching; a retry from step 0 recreates it from a fresh fetch", async () => {
    const run = repoRun({ baseRef: "dev" });
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    writeFileSync(join(ws.hostPath, "wip.txt"), "wip\n");
    const planted = join(ws.hostPath, ".git", "objects", "planted");
    writeFileSync(planted, "x");

    const resume = { ...run, resume: { fromStepIdx: 1, prior: [] } };
    const ctx = wctx(run.runId);
    const again = await prepareWorkspace(resume, config, ctx);
    expect(ctx.calls).toEqual([]);
    expect(again.hostPath).toBe(ws.hostPath);
    expect(existsSync(join(ws.hostPath, "wip.txt"))).toBe(true);

    const newDev = pushCommit("dev", "later.txt");
    const restart = { ...run, resume: { fromStepIdx: 0, prior: [] } };
    const fresh = await prepareWorkspace(restart, config, wctx(run.runId));
    expect(sh(fresh.hostPath, "git", "rev-parse", "HEAD")).toBe(newDev);
    expect(existsSync(join(fresh.hostPath, "wip.txt"))).toBe(false);
    expect(existsSync(planted)).toBe(false);
  });

  test("a continuing resume keeps a legacy branch on disk and defers migration to the sandbox", async () => {
    const run = repoRun();
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    const legacy = `orch/${run.runId.slice(0, 10).toLowerCase()}`;
    const full = `orch/${run.runId.toLowerCase()}`;
    sh(ws.hostPath, "git", "branch", "-m", full, legacy);

    const resume = { ...run, resume: { fromStepIdx: 1, prior: [] } };
    const again = await prepareWorkspace(resume, config, wctx(run.runId));

    // Host git must not rename a branch in the sandbox-writable run repo.
    expect(again.hostPath).toBe(ws.hostPath);
    expect(again.branch).toBe(full);
    expect(again.branchMigration).toEqual({ from: legacy, to: full });
    expect(sh(ws.hostPath, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe(legacy);
    expect(sh(ws.hostPath, "git", "rev-parse", "--verify", `refs/heads/${legacy}`)).toBe(sh(ws.hostPath, "git", "rev-parse", "HEAD"));
    expect(Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${full}`], { cwd: ws.hostPath }).exitCode).not.toBe(0);
  });

  test("a continuing resume without the run repo on this runner fails", async () => {
    const run = repoRun({}, { resume: { fromStepIdx: 1, prior: [] } });
    await expect(prepareWorkspace(run, config, wctx(run.runId))).rejects.toThrow("is not on this runner");
  });

  test("a continuing resume mounts the host-only alternates, never a symlink the sandbox left in .git/objects", async () => {
    const run = repoRun();
    const ws = await prepareWorkspace(run, config, wctx(run.runId));
    const gitDir = join(ws.hostPath, ".git");
    const secret = join(config.dataDir, "secret.json");
    writeFileSync(secret, "{}");
    // What a sandbox can do: `.git/objects` is not a mount point, so it can be moved aside and rebuilt.
    rmSync(join(gitDir, "objects", "info", "alternates"));
    symlinkSync(secret, join(gitDir, "objects", "info", "alternates"));

    const resume = { ...run, resume: { fromStepIdx: 1, prior: [] } };
    const again = await prepareWorkspace(resume, config, wctx(run.runId));
    const target = join(gitDir, "objects", "info", "alternates");
    const m = again.mounts.find((x) => x.containerPath === target)!;
    expect(m).toEqual({ hostPath: join(config.dataDir, "runs", run.runId, "alternates"), containerPath: target, readonly: true });
    expect(readFileSync(m.hostPath, "utf8")).toBe(`${join(repoCacheDir(config, "acme/widget"), "objects")}\n`);
    expect(again.mounts.some((x) => realpathSync(x.hostPath) === realpathSync(secret))).toBe(false);
  });
});
