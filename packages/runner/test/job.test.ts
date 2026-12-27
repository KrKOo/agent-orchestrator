import { afterAll, beforeAll, describe, expect, test, vi } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  type AssignedRun,
  FlowDefinition,
  type CreateCommentParams,
  type FlowDefinitionInput,
  type GitHubTokenParams,
  type HarnessModels,
  type JobSetModelsResult,
  type RunEventDraft,
  type RunnerMessage,
  type SnapshotOutput,
  SNAPSHOT_FILES_LIMIT,
  STEP_INPUT_MAX_CHARS,
  UNTRUSTED_PREAMBLE,
  TERMINAL_STATUSES,
  type SessionUpdate,
  wrapUntrustedText,
} from "@orch/protocol";
import { ulid } from "ulid";
import type { RunnerConfig } from "../src/config";
import type { Gateway } from "../src/gateway";
import { ompAdapter } from "../src/harness/omp";
import { snapshotStore, snapshotTree } from "../src/git";
import { JobManager, JobModels, PendingRequests, plainText, runJob, type JobDeps } from "../src/job";
import { Library } from "../src/library";
import { type McpOutputServer, startMcpServer } from "../src/mcp-output";
import { TRUNCATED_MARK } from "../src/outbox";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import type { CreateSandbox, Sandbox, SandboxFile, SandboxProvider } from "../src/sandbox/types";
import { sinkToWritable } from "../src/sandbox/types";

const FAKE_AGENT = join(import.meta.dir, "fixtures", "fake-agent.ts");
/** Print-mode responder for slash steps: echoes the prompt text on stdout. */
const FAKE_PRINT = join(import.meta.dir, "fixtures", "fake-print.ts");

let root: string;
let repo: string;
let config: RunnerConfig;
let library: Library;
/** Stand-in for github.com: `<ghRoot>/acme/widget.git` is a bare repo with a base and a head commit. */
let ghRoot: string;
let baseSha: string;
let headSha: string;

function sh(cwd: string, ...argv: string[]): string {
  const res = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) throw new Error(`${argv.join(" ")}: ${res.stderr.toString()}`);
  return res.stdout.toString().trim();
}

/** Runs the harness argv-independent fake agent locally instead of in a container. */
class FakeSandboxProvider implements SandboxProvider {
  readonly id = "docker" as const;
  /** The provider's sandbox-side runner address; the models.yml gateway URL is built from it. */
  sandboxHost = "host.docker.internal";
  reap = async () => {};
  specs: CreateSandbox[] = [];
  /** Every argv passed to `exec`, in order (asserts e.g. the naming call's `--no-session`). */
  argvs: string[][] = [];
  destroyed = 0;
  /** Called after each `exec` spawns its process (e.g. to cancel mid-call). */
  onExec?: (argv: string[]) => void;
  /** Every `writeFiles` call (mid-run model switches), in order. */
  writes: SandboxFile[][] = [];
  /** `writeFiles` calls that fail (after being recorded) before the next one succeeds. */
  failWrites = 0;
  /** Awaited inside each `writeFiles` call before it completes (e.g. to land another switch mid-write). */
  onWrite?: () => Promise<void>;
  /** Where the fake agent persists sessions, so a restarted agent can `session/load` them. */
  readonly agentState = mkdtempSync(join(root, "agent-state-"));

  async create(spec: CreateSandbox): Promise<Sandbox> {
    this.specs.push(spec);
    return {
      exec: (argv, cwd) => {
        this.argvs.push(argv);
        // `sh -c <script>` (omp config sync, session-load prep): sandbox-side scripts, recorded but not run here.
        if (argv[0] === "sh") {
          const proc = Bun.spawn(["true"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
          return { stdin: sinkToWritable(proc.stdin), stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
        }
        // `bash -c <script> [args]` (shell steps, run-repo commits): run real bash on the host — the sandbox is faked anyway.
        if (argv[0] === "bash" && argv[1] === "-c") {
          const proc = Bun.spawn(["bash", "-c", argv[2] ?? "", ...argv.slice(3)], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
          return {
            stdin: sinkToWritable(proc.stdin),
            stdout: proc.stdout,
            stderr: proc.stderr,
            exited: proc.exited,
            kill: () => proc.kill(),
          };
        }
        // `omp -p ...` (slash steps): run the fake print-mode responder instead of the ACP agent.
        if (argv.includes("-p")) {
          const resume = argv.indexOf("--resume");
          const args = [argv[argv.indexOf("--") + 1] ?? "", resume >= 0 ? argv[resume + 1]! : ""];
          const proc = Bun.spawn(["bun", FAKE_PRINT, ...args], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
          this.onExec?.(argv);
          return {
            stdin: sinkToWritable(proc.stdin),
            stdout: proc.stdout,
            stderr: proc.stderr,
            exited: proc.exited,
            kill: () => proc.kill(),
          };
        }
        const proc = Bun.spawn(["bun", FAKE_AGENT], {
          cwd,
          env: { ...process.env, FAKE_AGENT_STATE_DIR: this.agentState },
          stdin: "pipe",
          stdout: "pipe",
          stderr: "pipe",
        });
        return {
          stdin: sinkToWritable(proc.stdin),
          stdout: proc.stdout,
          stderr: proc.stderr,
          exited: proc.exited,
          kill: () => proc.kill(),
        };
      },
      writeFiles: async (files) => {
        this.writes.push(files);
        await this.onWrite?.();
        if (this.failWrites > 0) {
          this.failWrites--;
          throw new Error("disk full");
        }
      },
      destroy: async () => {
        this.destroyed++;
      },
    };
  }
}

function harnessDeps(sandboxes: SandboxProvider) {
  const events: RunEventDraft[] = [];
  const sent: RunnerMessage[] = [];
  const gateway: Gateway = {
    token: "gw-token",
    listGatewayProviders: async (fallback) => fallback,
    listGatewayModels: async (fallback) => fallback,
    stop: async () => {},
  };
  const mcp: McpOutputServer = {
    registerRun: (runId) => ({ url: `http://host.docker.internal:7804/mcp/${runId}`, secret: "secret" }),
    unregisterRun: () => {},
    stop: async () => {},
  };
  const deps: JobDeps = {
    config,
    library,
    gateway,
    mcp,
    sandboxes,
    emit: (draft) => events.push(draft),
    flushEvents: () => {},
    seedOutbox: () => {},
    send: (msg) => sent.push(msg),
    rpc: () => Promise.reject(new Error("no rpc in tests")),
  };
  return { deps, events, sent };
}

function assigned(flow: Partial<FlowDefinitionInput> & Pick<FlowDefinitionInput, "steps">, trust: AssignedRun["trust"] = "owner", over: Partial<AssignedRun> = {}): AssignedRun {
  const definition = FlowDefinition.parse({
    name: "test",
    workspace: { kind: "local_path", path: repo },
    harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
    ...flow,
  });
  return { runId: ulid(), trust, definition, inputs: {}, ...over };
}

const ofType = <T extends RunEventDraft["type"]>(events: RunEventDraft[], type: T) =>
  events.filter((e): e is Extract<RunEventDraft, { type: T }> => e.type === type);

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "runjob-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  sh(repo, "git", "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "a\n");
  sh(repo, "git", "add", ".");
  sh(repo, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "-m", "init");
  const commands = join(root, "commands");
  mkdirSync(commands);
  writeFileSync(join(commands, "commit-msg.md"), "---\ndescription: commit\n---\nWrite a commit message. $ARGUMENTS\n");
  library = new Library([], [commands]);
  config = {
    serverUrl: "ws://127.0.0.1:1/runner/ws",
    token: "t",
    runnerId: "test-runner",
    labels: [],
    maxConcurrentJobs: 2,
    maxManagers: 1,
    allowedRoots: [root],
    acceptUntrusted: false,
    dataDir: join(root, "data"),
    skillDirs: [],
    commandDirs: [commands],
    ports: { mcp: 7802, broker: 7803, gateway: 7804 },
    hostBind: "127.0.0.1",
    git: { authorName: "Orch Test", authorEmail: "orch@test" },
    sandbox: { provider: "docker", resources: DEFAULT_SANDBOX_RESOURCES },
  };
  ghRoot = join(root, "gh");
  const work = join(root, "pr-work");
  mkdirSync(work);
  const commit = (msg: string) => sh(work, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", msg);
  sh(work, "git", "init", "-q", "-b", "main");
  writeFileSync(join(work, "app.py"), "print('hi')\n");
  sh(work, "git", "add", ".");
  commit("base");
  baseSha = sh(work, "git", "rev-parse", "HEAD");
  sh(work, "git", "checkout", "-q", "-b", "feature");
  writeFileSync(join(work, "app.py"), "print('hi')\neval(input())\n");
  commit("head");
  headSha = sh(work, "git", "rev-parse", "HEAD");
  mkdirSync(join(ghRoot, "acme"), { recursive: true });
  sh(root, "git", "clone", "-q", "--bare", work, join(ghRoot, "acme", "widget.git"));
  // The worktree repo gets a GitHub-shaped origin (parsed by `parseGitHubRemote`) so action steps
  // (git_push/github_pr) see `repo`; this test never fetches or pushes through it.
  sh(repo, "git", "remote", "add", "origin", "https://github.com/acme/widget.git");
  return library.scan();
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("plainText (commit message / PR title source)", () => {
  test("unwraps one enclosing fence, with or without a language tag", () => {
    expect(plainText("```\nfeat: add hello.txt\n```")).toBe("feat: add hello.txt");
    expect(plainText("  ````text\nfix: a\n\nbody ``` inner\n````\n")).toBe("fix: a\n\nbody ``` inner");
  });

  test("leaves text with a fence in the middle untouched", () => {
    const text = "feat: x\n\n```\ncode\n```";
    expect(plainText(text)).toBe(text);
  });
});

describe("runJob", () => {
  test("sandbox resources: each flow value wins on its own over the runner's default for worker runs", async () => {
    for (const [sandbox, expected] of [
      [{}, { cpus: 1.5, memoryMb: 3072 }],
      [{ cpus: 4 }, { cpus: 4, memoryMb: 3072 }],
      [{ memoryMb: 8192 }, { cpus: 1.5, memoryMb: 8192 }],
    ] as const) {
      const sandboxes = new FakeSandboxProvider();
      const { deps } = harnessDeps(sandboxes);
      deps.config = {
        ...config,
        sandbox: { provider: "docker", resources: { ...DEFAULT_SANDBOX_RESOURCES, sandbox: { cpus: 1.5, memoryMb: 3072 } } },
      };
      const run = assigned({ sandbox, steps: [{ kind: "shell", id: "s", name: "S", command: "true" }] });
      await runJob(run, deps, new AbortController().signal);
      expect(sandboxes.specs).toMatchObject([expected]);
    }
  });

  test("namePrompt emits run.name with the first reply line before step 1", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events } = harnessDeps(sandboxes);
    const run = assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] }, "owner", {
      namePrompt: "Suggest a short name for this run",
    });
    await runJob(run, deps, new AbortController().signal);

    const nameEvents = ofType(events, "run.name");
    expect(nameEvents).toHaveLength(1);
    // fake-print echoes `print:<prompt>`; the first line is the name.
    expect(nameEvents[0]!.payload.name).toBe("print:Suggest a short name for this run");
    const firstStep = events.findIndex((e) => e.type === "step.started");
    expect(events.findIndex((e) => e.type === "run.name")).toBeLessThan(firstStep);
    // Naming stays out of the transcript: nothing but run.status/run.name precedes step 1.
    expect(events.slice(0, firstStep).filter((e) => e.type === "acp.update" || e.type === "sandbox.log")).toHaveLength(0);
    // The naming invocation is session-less, tool-less, and bounded inside the container.
    const nameArgv = sandboxes.argvs[0]!;
    expect(nameArgv.slice(0, 4)).toEqual(["timeout", "-s", "KILL", "60"]);
    expect(nameArgv).toContain("--no-session");
    expect(nameArgv).toContain("--no-tools");
  });

  test("an over-long name is clamped to RUN_NAME_MAX without splitting a surrogate pair", async () => {
    const { deps, events } = harnessDeps(new FakeSandboxProvider());
    // `print:` (6) + 113 = 119 units; the 2-unit emoji would cross 120, so it and the rest are dropped.
    const run = assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] }, "owner", {
      namePrompt: `${"a".repeat(113)}😀${"b".repeat(50)}`,
    });
    await runJob(run, deps, new AbortController().signal);

    expect(ofType(events, "run.name")[0]!.payload.name).toBe(`print:${"a".repeat(113)}`);
  });

  test("a naming call past its budget is abandoned and killed; the run proceeds unnamed", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    // Real (short) budget: the timer races a real child process, which fake timers cannot drive.
    deps.nameTimeoutMs = 200;
    const run = assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] }, "owner", {
      namePrompt: "be slow",
    });
    await runJob(run, deps, new AbortController().signal);

    expect(ofType(events, "run.name")).toHaveLength(0);
    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
  });

  test("cancelling during naming cancels the run before step 1 and destroys the sandbox", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    const abort = new AbortController();
    const run = assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] }, "owner", {
      namePrompt: "be slow",
    });
    // Cancel once the (hanging) naming process is running.
    sandboxes.onExec = () => abort.abort();
    await runJob(run, deps, abort.signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "cancelled" });
    expect(ofType(events, "step.started")).toHaveLength(0);
    expect(ofType(events, "run.name")).toHaveLength(0);
    expect(sandboxes.destroyed).toBe(1);
  });

  test("a failing naming process never fails the run: no run.name, steps continue", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    const run = assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] }, "owner", {
      namePrompt: "make this fail",
    });
    await runJob(run, deps, new AbortController().signal);

    expect(ofType(events, "run.name")).toHaveLength(0);
    expect(sent[1]).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    expect(ofType(events, "step.finished")).toHaveLength(1);
  });

  test("the run's events are flushed after the last one and before job.finished, which bypasses the outbox", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const flushes: Array<{ events: number; sent: number }> = [];
    deps.flushEvents = () => flushes.push({ events: events.length, sent: sent.length });
    const run = assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toMatchObject({ t: "job.finished" });
    expect(flushes.at(-1)).toEqual({ events: events.length, sent: sent.length - 1 });
  });

  test("prompt step: output is the concatenated chunks", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    const run = assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.map((m) => m.t)).toEqual(["job.accepted", "job.finished"]);
    expect(sent[1]).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });

    const statuses = ofType(events, "run.status").map((e) => e.payload);
    expect(statuses.map((s) => s.status)).toEqual(["running", "succeeded"]);
    const branch = `orch/${run.runId.toLowerCase()}`;
    expect(statuses[0]!.workspace).toEqual({ path: join(config.dataDir, "worktrees", run.runId), branch, repo: "acme/widget" });

    const updates = ofType(events, "acp.update").map((e) => e.payload.update.sessionUpdate);
    expect(updates.filter((u) => u === "agent_message_chunk")).toHaveLength(3);
    expect(updates).toContain("tool_call");
    expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["hello"]);
    const finished = ofType(events, "step.finished");
    expect(finished).toHaveLength(1);
    expect(finished[0]!.stepId).toBe("hello");
    expect(finished[0]!.payload).toEqual({ status: "succeeded", output: "Hello, world" });

    // Sandbox spec: worktree + .git mounts with ro overlays, omp config files, gateway env.
    const spec = sandboxes.specs[0]!;
    const gitDir = join(repo, ".git");
    expect(spec.mounts).toContainEqual({ hostPath: gitDir, containerPath: gitDir, readonly: false });
    expect(spec.mounts).toContainEqual({ hostPath: join(gitDir, "hooks"), containerPath: join(gitDir, "hooks"), readonly: true });
    expect(spec.mounts).toContainEqual({ hostPath: join(gitDir, "config"), containerPath: join(gitDir, "config"), readonly: true });
    expect(spec.files.map((f) => f.path).sort()).toEqual(["models.yml", "omp-config.yml"]);
    expect(spec.env).toEqual({ ORCH_GATEWAY_TOKEN: "gw-token" });
    expect(sandboxes.destroyed).toBe(1);
    // The user's checkout is untouched.
    expect(sh(repo, "git", "status", "--porcelain")).toBe("");
    expect(sh(repo, "git", "branch", "--show-current")).toBe("main");
  });

  test("omp config maps harness model roles and gateway providers into models.yml/modelRoles", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps } = harnessDeps(sandboxes);
    const run = assigned({
      harness: {
        id: "omp",
        model: "anthropic/claude-sonnet-4-5",
        modelRoles: { slow: "litellm/glm-5.3", plan: "litellm/deepseek" },
      },
      steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }],
    });
    await runJob(run, deps, new AbortController().signal);

    const config = sandboxes.specs[0]!.files.find((f) => f.path === "omp-config.yml")!;
    expect(config.content).toBe(
      [
        "modelRoles:",
        '  slow: "litellm/glm-5.3"',
        '  plan: "litellm/deepseek"',
        '  default: "anthropic/claude-sonnet-4-5"',
        '  smol: "anthropic/claude-sonnet-4-5"',
        "tools:",
        "  approvalMode: yolo",
        "  xdev: false",
        "async:",
        "  enabled: false",
        "",
      ].join("\n"),
    );
    const strict = ompAdapter.files({ ...run, strictModels: true }, run.definition.harness, { url: "http://gw", providers: [], models: [] });
    expect(Bun.YAML.parse(strict.find((f) => f.path === "omp-config.yml")!.content)).toEqual({
      ...(Bun.YAML.parse(config.content) as object),
      retry: { fallbackChains: { smol: [], slow: [], advisor: [], tiny: [], memory: [], widget: [] } },
    });
    const unset = ompAdapter.files({ ...run, strictModels: true }, { model: "litellm/main" }, { url: "http://gw", providers: [], models: [] });
    expect(Bun.YAML.parse(unset.find((f) => f.path === "omp-config.yml")!.content)).toMatchObject({
      modelRoles: { default: "litellm/main", smol: "litellm/main", slow: "litellm/main" },
    });
    // Roles render in declaration order with `default`/`smol` appended after custom roles (Map insertion order).
    const models = sandboxes.specs[0]!.files.find((f) => f.path === "models.yml")!;
    expect(models.content).toBe(
      [
        "providers:",
        '  "anthropic":',
        '    baseUrl: "http://host.docker.internal:7804"',
        "    apiKey: ORCH_GATEWAY_TOKEN",
        "    transport: pi-native",
        '    api: "anthropic-messages"',
        "    models:",
        '      - id: "claude-sonnet-4-5"',
        '        name: "claude-sonnet-4-5"',
        '  "litellm":',
        '    baseUrl: "http://host.docker.internal:7804"',
        "    apiKey: ORCH_GATEWAY_TOKEN",
        "    transport: pi-native",
        '    api: "openai-completions"',
        "    models:",
        '      - id: "glm-5.3"',
        '        name: "glm-5.3"',
        '      - id: "deepseek"',
        '        name: "deepseek"',
        "",
      ].join("\n"),
    );
  });

  test("models.yml points the gateway at the provider's sandboxHost", async () => {
    const sandboxes = new FakeSandboxProvider();
    sandboxes.sandboxHost = "10.0.0.5";
    const { deps } = harnessDeps(sandboxes);
    await runJob(assigned({ steps: [{ kind: "prompt", id: "hello", name: "Hello", prompt: "Say hello" }] }), deps, new AbortController().signal);

    const models = sandboxes.specs[0]!.files.find((f) => f.path === "models.yml")!;
    expect(models.content).toContain('baseUrl: "http://10.0.0.5:7804"');
    expect(models.content).not.toContain("host.docker.internal");
  });

  test("slash step runs omp -p with the command, streams events, and outputs the final text", async () => {
    const provider = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(provider);
    const run = assigned({
      inputs: [{ key: "topic", label: "Topic", type: "text", required: true }],
      steps: [{ kind: "slash", id: "review", name: "Review", command: "review", args: "focus on {{inputs.topic}}" }],
    });
    run.inputs.topic = "tea";
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const started = ofType(events, "step.started");
    expect(started.map((e) => e.stepId)).toEqual(["review"]);
    const finished = ofType(events, "step.finished");
    expect(finished[0]!.payload.status).toBe("succeeded");
    expect(finished[0]!.payload.output).toBe("print:/review focus on tea\n");
    // Assistant text streamed as acp.update chunks.
    const updates = ofType(events, "acp.update").filter((e) => e.stepId === "review");
    const chunkText = (u: SessionUpdate): string => {
      if (u.sessionUpdate !== "agent_message_chunk") return "";
      const c: unknown = u.content;
      if (typeof c !== "object" || c === null || !("text" in c) || typeof c.text !== "string") return "";
      return c.text;
    };
    expect(updates.map((e) => chunkText(e.payload.update)).join("")).toBe("print:/review focus on tea\n");
    // The raw NDJSON is not logged: its rendering is already in the acp.updates.
    const logs = ofType(events, "sandbox.log").filter((e) => e.stepId === "review");
    expect(logs.filter((e) => e.payload.stream === "stdout")).toHaveLength(0);
  });

  describe("structured output (submit_output)", () => {
    let mcpPort = 7810;
    /** Real per-run MCP endpoint. */
    const withRealMcp = async (deps: JobDeps): Promise<McpOutputServer> => {
      deps.config = { ...config, ports: { ...config.ports, mcp: mcpPort++ } };
      return await startMcpServer(deps.config, "host.docker.internal");
    };

    test("declared fields: prompt asks for submit_output, submitted object lands in step.finished and later templates", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const run = assigned({
        steps: [
          {
            kind: "prompt",
            id: "gen",
            name: "Gen",
            // `echo` makes the fake agent stream the full prompt back, instruction block included;
            // the submit regex still captures only the trailing JSON object.
            prompt: `echo submit {"title":"My PR","score":7}`,
            structured: {
              fields: [
                { name: "title", description: "PR title" },
                { name: "score", description: "Score" },
              ],
            },
          },
          { kind: "prompt", id: "use", name: "Use", prompt: "echo title={{steps.gen.structured.title}} score={{steps.gen.structured.score}}" },
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        const [gen, use] = ofType(events, "step.finished");
        expect(gen!.payload.structured).toEqual({ title: "My PR", score: 7 });
        // The fake agent echoes the full prompt: the submit_output instruction block was appended.
        const genText = ofType(events, "acp.update")
          .filter((e) => e.stepId === "gen")
          .map((e) => e.payload.update)
          .filter((u) => u.sessionUpdate === "agent_message_chunk")
          .map((u) => {
            const c: unknown = u.content;
            return typeof c === "object" && c !== null && "text" in c && typeof c.text === "string" ? c.text : "";
          })
          .join("");
        expect(genText).toContain("call the submit_output tool once with a JSON object containing these fields:");
        expect(genText).toContain("- title: PR title");
        expect(genText).toContain("- score: Score");
        expect(use!.payload.output).toContain("title=My PR score=7");
      } finally {
        await deps.mcp.stop();
      }
    });

    test("missing field: the tool error is streamed to the agent, which retries with the fixed object", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const run = assigned({
        steps: [
          {
            kind: "prompt",
            id: "gen",
            name: "Gen",
            prompt: `submit retry {"title":"Fixed","body":"Body"}`,
            structured: {
              fields: [
                { name: "title", description: "PR title" },
                { name: "body", description: "PR body" },
              ],
            },
          },
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        const finished = ofType(events, "step.finished")[0]!;
        expect(finished.payload.structured).toEqual({ title: "Fixed", body: "Body" });
        // The agent saw the tool error naming the missing field, then the ok from the retry.
        const chunks = ofType(events, "acp.update").filter((e) => e.stepId === "gen").map((e) => e.payload.update);
        const texts = chunks
          .filter((u) => u.sessionUpdate === "agent_message_chunk")
          .map((u) => {
            const c: unknown = u.content;
            return typeof c === "object" && c !== null && "text" in c && typeof c.text === "string" ? c.text : "";
          });
        const all = texts.join("");
        expect(all).toContain("error: Missing structured field: body (PR body). Call submit_output again");
        expect(all).toContain("ok: ok");
      } finally {
        await deps.mcp.stop();
      }
    });

    test("never submitting: the step fails with an explicit submit_output error", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const run = assigned({
        steps: [
          { kind: "prompt", id: "gen", name: "Gen", prompt: "hi", structured: { fields: [{ name: "title", description: "PR title" }] } },
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({
          t: "job.finished",
          runId: run.runId,
          status: "failed",
          error: "Step finished without calling submit_output: it must submit a JSON object with at least these fields: title.",
        });
        const finished = ofType(events, "step.finished")[0]!;
        expect(finished.payload.status).toBe("failed");
        expect(finished.payload.error).toBe(
          "Step finished without calling submit_output: it must submit a JSON object with at least these fields: title.",
        );
      } finally {
        await deps.mcp.stop();
      }
    });

    test("github_pr titleFrom/bodyFrom accept <step>.structured.<field> refs", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const rpcCalls: { method: string; params: unknown }[] = [];
      deps.rpc = async <T>(method: string, params: unknown) => {
        rpcCalls.push({ method, params });
        return (method === "github.createPullRequest" ? { url: "https://github.com/acme/widget/pull/5" } : { token: "write-token" }) as T;
      };
      // The push already happened in attempt 1 (resume past it; a real push would hit github.com).
      const run = withWorktree(
        resumed(
          {
            steps: [
              { kind: "prompt", id: "done", name: "Done", prompt: "earlier" },
              { kind: "git_push", id: "push", name: "Push" },
              { kind: "prompt", id: "gen", name: "Gen", prompt: `submit {"title":"Structured title","body":"Structured\\nbody"}` },
              { kind: "github_pr", id: "pr", name: "PR", titleFrom: "gen.structured.title", bodyFrom: "gen.structured.body" },
            ],
          },
          "gen",
          ["push"],
        ),
      );
      // Attempt 1's push was skipped here; derive `pushed` the same way the runner does.
      run.resume!.prior = [
        { stepId: "done", output: "prior-output" },
        { stepId: "push", output: "pushed" },
      ];
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        const call = rpcCalls.find((c) => c.method === "github.createPullRequest");
        expect(call).toMatchObject({
          method: "github.createPullRequest",
          params: { title: "Structured title", body: "Structured\nbody" },
        });
        expect(ofType(events, "step.input").find((e) => e.stepId === "pr")!.payload.fields).toEqual([
          { name: "title", text: "Structured title" },
          { name: "body", text: "Structured\nbody" },
        ]);
      } finally {
        await deps.mcp.stop();
      }
    });

    test("field names are matched with Object.hasOwn, not the prototype chain", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const run = assigned({
        steps: [
          {
            kind: "prompt",
            id: "gen",
            name: "Gen",
            // First submit {} (inherits "constructor" from Object.prototype); the runner-side check
            // must reject it via Object.hasOwn, the agent retries with an own property.
            prompt: `submit-empty {} submit {"constructor":"C"}`,
            structured: { fields: [{ name: "constructor", description: "ctor" }] },
          },
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        const chunks = ofType(events, "acp.update")
          .filter((e) => e.stepId === "gen")
          .map((e) => e.payload.update)
          .filter((u) => u.sessionUpdate === "agent_message_chunk")
          .map((u) => {
            const c: unknown = u.content;
            return typeof c === "object" && c !== null && "text" in c && typeof c.text === "string" ? c.text : "";
          })
          .join("");
        expect(chunks).toContain("error: Missing structured field: constructor (ctor)");
        const finished = ofType(events, "step.finished")[0]!;
        expect(finished.payload.structured).toEqual({ constructor: "C" });
      } finally {
        await deps.mcp.stop();
      }
    });

    test("resume replays structured into later templates", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(
        resumed(
          {
            steps: [
              { kind: "prompt", id: "done", name: "Done", prompt: "earlier" },
              { kind: "prompt", id: "use", name: "Use", prompt: "echo n={{steps.done.structured.n}}" },
            ],
          },
          "use",
        ),
      );
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["use"]);
      expect(ofType(events, "step.finished")[0]!.payload.output).toContain("n=1");
    });

    test.each([false, true])("steps submit their own fields against the first step's tool list (freshSession: %p)", async (freshSession) => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const step = (id: string, submit: string, fields: string[]) => ({
        kind: "prompt" as const,
        id,
        name: id,
        prompt: `echo cached-tools ${submit}`,
        freshSession,
        structured: { fields: fields.map((name) => ({ name, description: `The ${name}` })) },
      });
      const run = assigned({
        steps: [
          step("implement", `submit {"summary":"S","commit_message":"C"}`, ["summary", "commit_message"]),
          step("review", `submit {"approved":true,"issues":[]}`, ["approved", "issues"]),
          // Leaves out `pr_body` first: refused by the runner, not by the client's list.
          step("describe", `submit retry {"pr_title":"T","pr_body":"B"}`, ["pr_title", "pr_body"]),
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        const finished = ofType(events, "step.finished").map((e) => e.payload);
        expect(finished.map((p) => p.structured)).toEqual([
          { summary: "S", commit_message: "C" },
          { approved: true, issues: [] },
          { pr_title: "T", pr_body: "B" },
        ]);
        // The echoed prompt of every step lists its own fields.
        expect(finished[1]!.output).toContain("- approved: The approved\n- issues: The issues");
        expect(finished[2]!.output).toContain("- pr_title: The pr_title\n- pr_body: The pr_body");
        expect(finished[2]!.output).toContain("error: Missing structured field: pr_body (The pr_body)");
      } finally {
        await deps.mcp.stop();
      }
    });

    test("submit_output passes every kind of JSON value on to the run", async () => {
      const { deps } = harnessDeps(new FakeSandboxProvider());
      const mcp = await withRealMcp(deps);
      const got: unknown[] = [];
      const { url, secret } = mcp.registerRun("RUN1", { submitOutput: (v) => (got.push(v), null), reportFinding: () => null });
      const values = [{ a: { b: 1 } }, [1, "x"], "text", 1.5, false, null];
      try {
        for (const output of values) {
          const res = await fetch(url.replace("host.docker.internal", "127.0.0.1"), {
            method: "POST",
            headers: { "content-type": "application/json", authorization: `Bearer ${secret}`, accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "submit_output", arguments: { output } } }),
          });
          expect(await res.json()).toMatchObject({ result: { isError: false } });
        }
        expect(got).toEqual(values);
      } finally {
        await mcp.stop();
      }
    });

    test("tools/list is the same in steps with and without structured fields", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const run = assigned({
        steps: [
          { kind: "prompt", id: "plain", name: "Plain", prompt: `echo probe` },
          {
            kind: "prompt",
            id: "gen",
            name: "Gen",
            // `probe` makes the fake agent call tools/list (see fake-agent.ts).
            prompt: `probe submit {"title":"T"}`,
            structured: { fields: [{ name: "title", description: "PR title" }] },
          },
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        // The fake agent streamed each tools/list result as one line while its step was active.
        const [plain, gen] = ofType(events, "step.finished").map((e) => /\nprobe: (.*)/.exec(e.payload.output ?? "")?.[1]);
        expect(plain).toContain('"submit_output"');
        expect(gen).toBe(plain!);
      } finally {
        await deps.mcp.stop();
      }
    });

    test("submit_output rejects non-object payloads; the agent retries and extras are kept", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const run = assigned({
        steps: [
          {
            kind: "prompt",
            id: "gen",
            name: "Gen",
            // First two calls send an array and null (both rejected); the third submits the real object
            // with an extra key, which is accepted and preserved.
            prompt: `submit-array [1,2] submit-null null submit {"title":"T","extra":1}`,
            structured: { fields: [{ name: "title", description: "PR title" }] },
          },
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        const chunks = ofType(events, "acp.update")
          .filter((e) => e.stepId === "gen")
          .map((e) => e.payload.update)
          .filter((u) => u.sessionUpdate === "agent_message_chunk")
          .map((u) => {
            const c: unknown = u.content;
            return typeof c === "object" && c !== null && "text" in c && typeof c.text === "string" ? c.text : "";
          })
          .join("");
        expect(chunks).toContain("structured fields, not an array. Call submit_output again with `output` set to an object containing at least: title (PR title).");
        expect(chunks).toContain("structured fields, not null. Call submit_output again");
        // The extra key survives into the step result.
        const finished = ofType(events, "step.finished")[0]!;
        expect(finished.payload.structured).toEqual({ title: "T", extra: 1 });
      } finally {
        await deps.mcp.stop();
      }
    });

    test("github_comment bodyFrom accepts <step>.structured.<field> refs", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.mcp = await withRealMcp(deps);
      const rpcCalls: { method: string; params: unknown }[] = [];
      deps.rpc = async <T>(method: string, params: unknown) => {
        rpcCalls.push({ method, params });
        return { url: "https://github.com/acme/widget/issues/3#issuecomment-9" } as T;
      };
      const run = assigned({
        inputs: [{ key: "issue", label: "Issue", type: "github_issue", required: true }],
        steps: [
          {
            kind: "prompt",
            id: "gen",
            name: "Gen",
            prompt: `submit {"body":"Structured\\ncomment"}`,
            structured: { fields: [{ name: "body", description: "Comment body" }] },
          },
          { kind: "github_comment", id: "post", name: "Post", target: "issue", bodyFrom: "gen.structured.body" },
        ],
      });
      run.inputs.issue = { url: "https://github.com/acme/widget/issues/3", repo: "acme/widget", number: 3, title: "Bug", body: "Broken" };
      try {
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        expect(rpcCalls.filter((c) => c.method === "github.createComment")).toEqual([
          { method: "github.createComment", params: { runId: run.runId, stepId: "post", body: "Structured\ncomment" } },
        ]);
      } finally {
        await deps.mcp.stop();
      }
    });

    test("resume with structured: null resolves stepTemplates and *From refs without crashing", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(
        resumed(
          {
            steps: [
              { kind: "prompt", id: "done", name: "Done", prompt: "earlier" },
              { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "done.structured.nope" },
            ],
          },
          "commit",
        ),
      );
      run.resume!.prior = [{ stepId: "done", output: "prior-output", structured: null }];
      await runJob(run, deps, new AbortController().signal);

      // A structured ref to a field the resume data lacks resolves to "" and fails the commit with
      // the explicit empty-message error instead of crashing.
      expect(sent.at(-1)).toEqual({
        t: "job.finished",
        runId: run.runId,
        status: "failed",
        error: "Commit message from step done.structured.nope is empty",
      });
      expect(ofType(events, "step.finished").at(-1)!.payload.status).toBe("failed");
    });
  });

  test("slash step tool activity streams as tool_call cards", async () => {
    const { deps, events } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({ steps: [{ kind: "slash", id: "tools", name: "Tools", command: "plan", args: "use the tool" }] });
    await runJob(run, deps, new AbortController().signal);

    const updates = ofType(events, "acp.update").filter((e) => e.stepId === "tools").map((e) => e.payload.update);
    const started = updates.filter((u) => u.sessionUpdate === "tool_call");
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ toolCallId: "tool_1", title: "Running echo", name: "bash", status: "in_progress" });
    const ended = updates.filter((u) => u.sessionUpdate === "tool_call_update" && u.status === "completed");
    expect(ended).toHaveLength(1);
    expect(ended[0]!.content).toEqual([{ type: "text", text: "hi\n" }]);
  });

  test("slash step thinking streams as collapsible thought sections", async () => {
    const { deps, events } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({ steps: [{ kind: "slash", id: "thinker", name: "Thinker", command: "plan", args: "think hard" }] });
    await runJob(run, deps, new AbortController().signal);

    const updates = ofType(events, "acp.update").filter((e) => e.stepId === "thinker").map((e) => e.payload.update);
    const thoughts = updates.filter((u) => u.sessionUpdate === "agent_thought_chunk");
    expect(thoughts).toHaveLength(2);
    const thoughtText = (u: SessionUpdate): string => {
      const c: unknown = u.content;
      if (typeof c !== "object" || c === null || !("text" in c) || typeof c.text !== "string") return "";
      return c.text;
    };
    expect(thoughts.map(thoughtText).join("")).toBe("pondering the request");
  });

  test("slash step failure surfaces a non-zero exit as a failed step", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      steps: [{ kind: "slash", id: "broken", name: "Broken", command: "review", args: "make it fail" }],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({
      t: "job.finished",
      runId: run.runId,
      status: "failed",
      error: expect.stringContaining("exited with code 3"),
    });
    const finished = ofType(events, "step.finished");
    expect(finished.map((e) => e.payload.status)).toEqual(["failed"]);
    expect(finished[0]!.payload.error).toContain("exited with code 3");
  });

  test("command + git_commit commit agent changes in the worktree", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      steps: [
        { kind: "prompt", id: "impl", name: "Implement", prompt: "write hello.txt" },
        { kind: "command", id: "msg", name: "Message", command: "commit-msg" },
        { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg" },
      ],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const finished = ofType(events, "step.finished");
    expect(finished.map((e) => e.payload.status)).toEqual(["succeeded", "succeeded", "succeeded"]);
    const worktree = join(config.dataDir, "worktrees", run.runId);
    expect(finished[2]!.payload.output).toBe(sh(worktree, "git", "rev-parse", "HEAD"));
    expect(sh(worktree, "git", "log", "-1", "--format=%s|%an")).toBe("Hello, world|Orch Test");
    expect(sh(worktree, "git", "show", "--name-only", "--format=", "HEAD")).toBe("hello.txt");
    expect(existsSync(join(repo, "hello.txt"))).toBe(false);
  });

  test("command step with structured output: no submit fails the step with the explicit error", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      steps: [
        { kind: "prompt", id: "impl", name: "Implement", prompt: "write hello.txt" },
        // The commit-msg command body renders $ARGUMENTS; the spec appends the submit instruction
        // like for prompt steps. The fake agent never calls submit_output, so the step must fail
        // with the explicit no-submit error naming the declared field.
        { kind: "command", id: "msg", name: "Message", command: "commit-msg", structured: { fields: [{ name: "message", description: "Commit message" }] }, args: "one word" },
        { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg.structured.message" },
      ],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed" });
    expect(ofType(events, "step.finished").at(-1)!.payload.error).toContain(
      "Step finished without calling submit_output: it must submit a JSON object with at least these fields: message.",
    );
  });

  test("shell step: stdout is the output, stderr lands in the sandbox log", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      steps: [{ kind: "shell", id: "run", name: "Run", command: "echo hello; echo oops >&2" }],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const finished = ofType(events, "step.finished")[0]!;
    expect(finished.stepId).toBe("run");
    expect(finished.payload).toEqual({ status: "succeeded", output: "hello\n" });
    const logs = ofType(events, "sandbox.log").filter((e) => e.stepId === "run");
    expect(logs.map((e) => `${e.payload.stream}:${e.payload.text}`).join("")).toContain("stdout:hello\n");
    expect(logs.map((e) => `${e.payload.stream}:${e.payload.text}`).join("")).toContain("stderr:oops\n");
  });

  test("shell step: a failing command fails the step with exit code and stderr", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      steps: [{ kind: "shell", id: "broken", name: "Broken", command: "echo working >&2; exit 3" }],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({
      t: "job.finished",
      runId: run.runId,
      status: "failed",
      error: expect.stringContaining("exited with code 3"),
    });
    const finished = ofType(events, "step.finished")[0]!;
    expect(finished.payload.status).toBe("failed");
    expect(finished.payload.error).toContain("exited with code 3");
    expect(finished.payload.error).toContain("working");
    // The run stops before later steps.
    expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["broken"]);
  });

  test("shell step output feeds a later step's template", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      inputs: [{ key: "topic", label: "Topic", type: "text", required: true }],
      steps: [
        { kind: "shell", id: "run", name: "Run", command: "echo value-of-{{inputs.topic}}" },
        { kind: "slash", id: "use", name: "Use", command: "review", args: "got {{steps.run.output}}" },
      ],
    });
    run.inputs.topic = "tea";
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const finished = Object.fromEntries(ofType(events, "step.finished").map((e) => [e.stepId, e.payload]));
    expect(finished.run).toEqual({ status: "succeeded", output: "value-of-tea\n" });
    // The slash step's fake-print responder echoes the prompt with the rendered template.
    expect(finished.use).toMatchObject({ status: "succeeded", output: "print:/review got value-of-tea\n" });
  });

  test("shell step: untrusted text in a template value stays data (env-var rendering)", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      inputs: [{ key: "topic", label: "Topic", type: "text", required: true }],
      steps: [{ kind: "shell", id: "run", name: "Run", command: "echo {{inputs.topic}}" }],
    });
    run.inputs.topic = "$(touch pwned; touch pwned2; echo injected)";
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const finished = ofType(events, "step.finished")[0]!;
    // The raw text is echoed verbatim: bash never parsed it as a command substitution.
    expect(finished.payload).toEqual({ status: "succeeded", output: `${run.inputs.topic}\n` });
    expect(existsSync(join(config.dataDir, "worktrees", run.runId, "pwned"))).toBe(false);
    expect(existsSync(join(config.dataDir, "worktrees", run.runId, "pwned2"))).toBe(false);
  });

  test("shell step: stdout beyond the cap is stored as a truncation-marked prefix", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      steps: [{ kind: "shell", id: "big", name: "Big", command: "yes x | head -c 3000000" }],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const finished = ofType(events, "step.finished")[0]!;
    expect(finished.payload.status).toBe("succeeded");
    expect(finished.payload.output).toHaveLength(1_000_000 + TRUNCATED_MARK.length);
    expect((finished.payload.output as string).endsWith(TRUNCATED_MARK)).toBe(true);
  });

  test("shell step: a failing command with empty stderr omits the colon", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({
      steps: [{ kind: "shell", id: "quiet", name: "Quiet", command: "exit 4" }],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "failed", error: "Command exited with code 4" });
  });

  test("shell-only flow runs without the ACP harness and with the command run in the worktree", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    const run = assigned({
      steps: [{ kind: "shell", id: "ls", name: "List", command: "test -f a.txt && echo found && pwd" }],
    });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    // No agent steps: no harness, no acp.update traffic.
    expect(ofType(events, "acp.update")).toHaveLength(0);
    // The sandbox exec ran real bash in the workspace (worktree path contains a.txt).
    const logs = ofType(events, "sandbox.log").map((e) => e.payload.text).join("");
    expect(logs).toContain("found");
    expect(logs).toContain(join(config.dataDir, "worktrees", run.runId));
    expect(sandboxes.destroyed).toBe(1);
  });

  test("approval ask: permission request round-trips through PendingRequests", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const pending = new PendingRequests();
    deps.emit = (draft) => {
      events.push(draft);
      if (draft.type === "acp.permission_request") queueMicrotask(() => pending.settle(draft.payload.requestId, { optionId: "allow" }));
    };
    const run = assigned({ approval: "ask", steps: [{ kind: "prompt", id: "p", name: "P", prompt: "ask first" }] });
    await runJob(run, deps, new AbortController().signal, pending);

    expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    const req = ofType(events, "acp.permission_request")[0]!;
    expect(req.stepId).toBe("p");
    expect(req.payload.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);
    expect(ofType(events, "acp.permission_resolved")[0]!.payload).toEqual({ requestId: req.payload.requestId, optionId: "allow" });
    // Text after the permission-gated tool call starts a new paragraph.
    expect(ofType(events, "step.finished")[0]!.payload.output).toBe("Hello, world\n\n allow");
  });

  /** Answers each intervention request in order with the next scripted answer. */
  function scriptedGate(deps: JobDeps, events: RunEventDraft[], answers: Parameters<PendingRequests["settle"]>[1][]): PendingRequests {
    const pending = new PendingRequests();
    deps.emit = (draft) => {
      events.push(draft);
      if (draft.type === "intervention.request") {
        const answer = answers.shift() ?? null;
        queueMicrotask(() => pending.settle(draft.payload.requestId, answer));
      }
    };
    return pending;
  }

  test("intervention chat: a message goes verbatim into the agent session; continue passes its latest reply on", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const pending = scriptedGate(deps, events, [{ action: "message", session: "agent", text: "echo tweak it" }, { action: "continue" }]);
    const run = assigned({
      steps: [
        { kind: "prompt", id: "impl", name: "Implement", prompt: "write hello.txt" },
        { kind: "intervention", id: "gate", name: "Gate", message: "Review the change: {{steps.impl.output}}" },
        { kind: "prompt", id: "after", name: "After", prompt: "echo {{steps.gate.output}}" },
      ],
    });
    await runJob(run, deps, new AbortController().signal, pending);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const [first, second] = ofType(events, "intervention.request");
    expect(first!.payload).toEqual({
      requestId: first!.payload.requestId,
      message: "Review the change: Hello, world",
      sessions: [{ id: "agent", label: "Agent session (last step: Implement)", output: "Hello, world" }],
      session: "agent",
    });
    // Reported once, not again for the request after the chat turn.
    expect(ofType(events, "step.input").filter((e) => e.stepId === "gate").map((e) => e.payload.fields)).toEqual([
      [{ name: "message", text: "Review the change: Hello, world" }],
    ]);
    // The agent got exactly the user's text (the fake echoes prompts containing "echo").
    const reply = second!.payload.sessions[0]!.output;
    expect(reply).toMatch(/^Hello, world\n+echo tweak it$/);
    expect(ofType(events, "intervention.resolved").map((e) => e.payload.action)).toEqual(["message", "continue"]);
    // The run waits for the user at each request and is running again while the agent replies.
    expect(ofType(events, "run.status").map((e) => e.payload.status)).toEqual([
      "running",
      "awaiting_input",
      "running",
      "awaiting_input",
      "running",
      "succeeded",
    ]);
    // The message shows as a user bubble in the gate's transcript, followed by the streamed reply.
    const gateUpdates = ofType(events, "acp.update").filter((e) => e.stepId === "gate").map((e) => e.payload.update.sessionUpdate);
    expect(gateUpdates[0]).toBe("user_message_chunk");
    expect(gateUpdates).toContain("agent_message_chunk");

    const finished = Object.fromEntries(ofType(events, "step.finished").map((e) => [e.stepId, e.payload]));
    expect(finished.gate).toMatchObject({ status: "succeeded", output: reply });
    expect(finished.after!.output).toContain("echo tweak it");
  });

  test("intervention chat: slash sessions resume their omp session; continue uses the chosen session", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const pending = scriptedGate(deps, events, [
      { action: "message", session: "slash:plan", text: "add tests" },
      { action: "continue", session: "slash:plan" },
    ]);
    const run = assigned({
      steps: [
        { kind: "slash", id: "plan", name: "Plan", command: "plan", args: "an app" },
        { kind: "prompt", id: "impl", name: "Implement", prompt: "hi" },
        { kind: "intervention", id: "gate", name: "Gate" },
      ],
    });
    await runJob(run, deps, new AbortController().signal, pending);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const [first, second] = ofType(events, "intervention.request");
    expect(first!.payload.sessions).toEqual([
      { id: "slash:plan", label: "/plan (Plan)", output: "print:/plan an app\n" },
      { id: "agent", label: "Agent session (last step: Implement)", output: "Hello, world" },
    ]);
    // The previous step's session is preselected; after a message, the one chatted with.
    expect(first!.payload.session).toBe("agent");
    expect(second!.payload.session).toBe("slash:plan");
    const finished = Object.fromEntries(ofType(events, "step.finished").map((e) => [e.stepId, e.payload]));
    expect(finished.gate).toMatchObject({ status: "succeeded", output: "print:(resumed fake) add tests\n" });
  });

  test("intervention chat: unknown sessions and failed turns ask again with the error and keep the last result", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const pending = scriptedGate(deps, events, [
      { action: "message", session: "nope", text: "hi" },
      { action: "message", session: "slash:plan", text: "make it fail" },
      { action: "continue" },
    ]);
    const run = assigned({
      steps: [
        { kind: "slash", id: "plan", name: "Plan", command: "plan" },
        { kind: "intervention", id: "gate", name: "Gate" },
      ],
    });
    await runJob(run, deps, new AbortController().signal, pending);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const requests = ofType(events, "intervention.request").map((e) => e.payload);
    expect(requests.map((r) => r.error)).toEqual([undefined, 'Unknown session "nope".', "omp -p exited with code 3: boom"]);
    expect(requests[2]!.sessions).toEqual(requests[0]!.sessions);
    expect(ofType(events, "step.finished").at(-1)!.payload).toMatchObject({ status: "succeeded", output: "print:/plan\n" });
  });

  test("intervention gate: cancel while waiting cancels the step and the run", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const pending = new PendingRequests();
    const abort = new AbortController();
    deps.emit = (draft) => {
      events.push(draft);
      if (draft.type === "intervention.request") queueMicrotask(() => abort.abort());
    };
    const run = assigned({ steps: [{ kind: "intervention", id: "gate", name: "Gate" }] });
    await runJob(run, deps, abort.signal, pending);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "cancelled" });
    expect(ofType(events, "step.finished")[0]!.payload.status).toBe("cancelled");
    // run.status may only record "running"; the final status event is emitted after the loop.
    expect(ofType(events, "run.status").at(-1)!.payload.status).toBe("cancelled");
    // No harness was created for the intervention-only flow.
    expect(ofType(events, "acp.update")).toHaveLength(0);
  });

  test("intervention gate: timeoutSec expires into a failed step", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({ steps: [{ kind: "intervention", id: "gate", name: "Gate", timeoutSec: 1 }] });
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toMatchObject({ t: "job.finished", runId: run.runId, status: "failed" });
    const finished = ofType(events, "step.finished")[0]!;
    expect(finished.stepId).toBe("gate");
    expect(finished.payload.status).toBe("failed");
    expect(finished.payload.error).toBe("No answer within 1s");
    // The timeout nulls the answer: the gate is recorded as cancelled.
    expect(ofType(events, "intervention.resolved")[0]!.payload.action).toBe("cancel");
  });

  test("intervention gate: timeoutSec 0 waits forever for an answer", async () => {
    vi.useFakeTimers();
    try {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = new PendingRequests();
      deps.emit = (draft) => {
        events.push(draft);
        if (draft.type === "intervention.request") {
          // Advance the clock past the 30-min permission cap (ANSWER_TIMEOUT_MS) before answering:
          // a wrongly-armed timer — the step cap or a `wait` fallback — fires here and nulls the
          // answer; only then is the real answer delivered.
          queueMicrotask(() => {
            vi.advanceTimersByTime(1_800_001);
            pending.settle(draft.payload.requestId, { action: "continue" });
          });
        }
      };
      const run = assigned({ steps: [{ kind: "intervention", id: "gate", name: "Gate", timeoutSec: 0 }] });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toMatchObject({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.finished")[0]!.payload.status).toBe("succeeded");
    } finally {
      vi.useRealTimers();
    }
  });

  test("cancel ends the step and the run cancelled", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    const abort = new AbortController();
    deps.emit = (draft) => {
      events.push(draft);
      if (draft.type === "acp.update") queueMicrotask(() => abort.abort());
    };
    const run = assigned({ steps: [{ kind: "prompt", id: "slow", name: "Slow", prompt: "count slow" }] });
    await runJob(run, deps, abort.signal);

    expect(ofType(events, "step.finished")[0]!.payload.status).toBe("cancelled");
    expect(ofType(events, "run.status").at(-1)!.payload.status).toBe("cancelled");
    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "cancelled" });
    expect(ofType(events, "sandbox.log").map((e) => e.payload.text)).toContain("fake-agent: waiting for cancel");
    expect(sandboxes.destroyed).toBe(1);
  });

  test("prompt step with timeoutSec 0 never times out", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    // A wrongly-armed watchdog would abort at ~0ms, long before the fake agent's first reply;
    // with 0 the step must complete normally.
    const run = assigned({ steps: [{ kind: "prompt", id: "p", name: "P", prompt: "hi", timeoutSec: 0 }] });
    await runJob(run, deps, new AbortController().signal);

    expect(ofType(events, "step.finished")[0]!.payload.status).toBe("succeeded");
    expect(sent.at(-1)).toMatchObject({ t: "job.finished", runId: run.runId, status: "succeeded" });
  });

  test("untrusted local_path runs are rejected", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    deps.config = { ...config, acceptUntrusted: true };
    const run = assigned({ steps: [{ kind: "prompt", id: "p", name: "P", prompt: "x" }] }, "untrusted");
    await runJob(run, deps, new AbortController().signal);
    expect(sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: "Untrusted runs cannot mount local paths" }]);
    expect(events).toEqual([]);
    expect(sandboxes.specs).toHaveLength(0);
  });

  test("workspace outside allowedRoots is rejected", async () => {
    const { deps, sent } = harnessDeps(new FakeSandboxProvider());
    const run = assigned({ workspace: { kind: "local_path", path: tmpdir() }, steps: [{ kind: "prompt", id: "p", name: "P", prompt: "x" }] });
    await runJob(run, deps, new AbortController().signal);
    expect(sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: "Path outside allowedRoots" }]);
  });

  /** A run assigned for attempt 2: step `done` succeeded in attempt 1, `fromStepId` failed. */
  const resumed = (
    flow: Partial<FlowDefinitionInput> & Pick<FlowDefinitionInput, "steps">,
    fromStepId: string,
    /** Extra succeeded prior steps besides `done` (e.g. a skipped `git_push`). */
    priorIds: string[] = [],
  ): AssignedRun => {
    const run = assigned(flow);
    const idx = run.definition.steps.findIndex((s) => s.id === fromStepId);
    run.resume = {
      fromStepIdx: idx,
      prior: [{ stepId: "done", output: "prior-output", structured: { n: 1 } }, ...priorIds.map((stepId) => ({ stepId, output: stepId }))]
        .filter((p) => run.definition.steps.some((s) => s.id === p.stepId) && p.stepId !== fromStepId),
    };
    run.seqFrom = 9;
    return run;
  };
  /** Creates the worktree attempt 1 would have left, which a mid-run (`fromStepIdx > 0`) resume requires. */
  const withWorktree = (run: AssignedRun): AssignedRun => {
    const branch = `orch/${run.runId.toLowerCase()}`;
    sh(repo, "git", "worktree", "add", "-q", "-b", branch, join(config.dataDir, "worktrees", run.runId), "HEAD");
    return run;
  };

  describe("step.input", () => {
    /** `[stepId, {field: text}]` of every reported input, in order. */
    const inputsOf = (events: RunEventDraft[]) =>
      ofType(events, "step.input").map((e) => [e.stepId, Object.fromEntries(e.payload.fields.map((f) => [f.name, f.text]))]);

    test("reports what each step received, after its start and with templates resolved", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.rpc = async <T>() => ({ url: "https://github.com/acme/widget/issues/1#c" }) as T;
      const run = assigned(
        {
          inputs: [
            { key: "task", label: "Task", type: "text" },
            { key: "issue", label: "Issue", type: "github_issue" },
          ],
          steps: [
            { kind: "prompt", id: "plan", name: "Plan", prompt: "echo {{inputs.task}}" },
            { kind: "command", id: "msg", name: "Msg", command: "commit-msg", args: "for {{inputs.task}}" },
            { kind: "slash", id: "rev", name: "Review", command: "review", args: "{{inputs.task}} " },
            { kind: "shell", id: "sh", name: "Shell", command: 'printf %s "{{inputs.task}}"' },
            { kind: "condition", id: "if", name: "If", ref: "steps.sh.output", op: "equals", value: "boot", thenEnd: "post" },
            { kind: "github_comment", id: "post", name: "Post", target: "issue", bodyFrom: "sh" },
            { kind: "loop", id: "again", name: "Again", to: "if", maxIterations: 1 },
          ],
        },
        "owner",
        { inputs: { task: "boot", issue: { url: "https://github.com/acme/widget/issues/1", repo: "acme/widget", number: 1, title: "T", body: "B" } } },
      );
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(inputsOf(events)).toEqual([
        ["plan", { prompt: "echo boot" }],
        ["msg", { prompt: expect.stringContaining("Write a commit message. for boot"), args: "for boot" }],
        ["rev", { prompt: "/review boot" }],
        ["sh", { command: `export ORCH_REF_0='boot'\nprintf %s "\${ORCH_REF_0}"` }],
        ["if", { value: "boot" }],
        ["post", { body: "boot" }],
      ]);
      for (const e of ofType(events, "step.input")) {
        const started = events.findIndex((s) => s.type === "step.started" && s.stepId === e.stepId);
        const finished = events.findIndex((s) => s.type === "step.finished" && s.stepId === e.stepId);
        expect(events.indexOf(e)).toBeGreaterThan(started);
        expect(events.indexOf(e)).toBeLessThan(finished);
      }
      // The gateway token and MCP bearer reach the sandbox, never an event.
      expect(JSON.stringify(ofType(events, "step.input"))).not.toMatch(/gw-token|Bearer|secret/);
    });

    test("a skill step reports its arguments and the full prompt around the skill's text", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const skills = join(root, "skills");
      mkdirSync(join(skills, "tidy"), { recursive: true });
      writeFileSync(join(skills, "tidy", "SKILL.md"), "---\nname: tidy\n---\nTidy the code.\n");
      deps.library = new Library([skills], []);
      await deps.library.scan();
      const run = assigned({
        inputs: [{ key: "dir", label: "Dir", type: "text" }],
        steps: [{ kind: "skill", id: "tidy", name: "Tidy", skill: "tidy", args: "in {{inputs.dir}}" }],
      }, "owner", { inputs: { dir: "src" } });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const prompt = [
        'Apply the skill "tidy" now. Follow its instructions exactly.',
        '<skill name="tidy">',
        "Tidy the code.",
        "</skill>",
        "[Skill directory: /orch/skills/tidy]",
        "Arguments: in src",
      ].join("\n");
      expect(inputsOf(events)).toEqual([["tidy", { prompt, args: "in src" }]]);
    });

    test("a command's arguments are reported only when its file uses $ARGUMENTS", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const commands = join(root, "args-commands");
      mkdirSync(commands);
      writeFileSync(join(commands, "with.md"), "Check $ARGUMENTS now.\n");
      writeFileSync(join(commands, "without.md"), "Check it.\n");
      deps.library = new Library([], [commands]);
      await deps.library.scan();
      const run = assigned({
        steps: ["with", "without"].map((command) => ({ kind: "command" as const, id: command, name: command, command, args: "{{inputs.task}}" })),
        inputs: [{ key: "task", label: "Task", type: "text" }],
      }, "owner", { inputs: { task: "boot" } });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(inputsOf(events)).toEqual([
        ["with", { prompt: expect.stringContaining("Check boot now."), args: "boot" }],
        ["without", { prompt: expect.stringContaining("Check it.") }],
      ]);
    });

    test("a template that fails to render reports nothing: the step starts and fails", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        inputs: [{ key: "task", label: "Task", type: "text" }],
        steps: [{ kind: "prompt", id: "a", name: "A", prompt: "Do {{inputs.task}}" }],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed", error: "Unknown template variable: inputs.task" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["a"]);
      expect(ofType(events, "step.input")).toEqual([]);
    });

    test("a loop's second pass reports its own text, resolved from the first pass's outputs", async () => {
      const { deps, events } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "prompt", id: "review", name: "Review", prompt: "Previous fix: [{{steps.fix.output}}]" },
          { kind: "shell", id: "fix", name: "Fix", command: "printf fixed" },
          { kind: "loop", id: "again", name: "Again", to: "review", maxIterations: 2 },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(inputsOf(events).filter(([id]) => id === "review")).toEqual([
        ["review", { prompt: "Previous fix: []" }],
        ["review", { prompt: "Previous fix: [fixed]" }],
      ]);
    });

    test("added submit instructions count as sent; a long prompt is cut and carries its full length", async () => {
      const { deps, events } = harnessDeps(new FakeSandboxProvider());
      const long = "x".repeat(STEP_INPUT_MAX_CHARS);
      const run = assigned({
        inputs: [{ key: "task", label: "Task", type: "text" }],
        steps: [{ kind: "prompt", id: "a", name: "A", prompt: "{{inputs.task}}", structured: { fields: [{ name: "ok", description: "Ok" }] } }],
      }, "owner", { inputs: { task: long } });
      await runJob(run, deps, new AbortController().signal);

      const [field] = ofType(events, "step.input")[0]!.payload.fields;
      expect(field!.text).toBe(long);
      expect(field!.fullLength).toBeGreaterThan(STEP_INPUT_MAX_CHARS + "submit_output".length);
    });
  });

  describe("loop steps", () => {
    /** Shell snippet: bumps the counter file `name` in the worktree and leaves the new count in `$n`. */
    const bump = (name: string) => `n=$(($(cat ${name} 2>/dev/null || echo 0) + 1)); echo $n > ${name}; `;
    const finishedOf = (events: RunEventDraft[], stepId: string) => ofType(events, "step.finished").filter((e) => e.stepId === stepId).map((e) => e.payload);

    test("max: the body runs maxIterations times, each repeat announced with its body", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "shell", id: "a", name: "A", command: `${bump(".a")}printf 'a%s' $n` },
          { kind: "loop", id: "again", name: "Again", to: "a", maxIterations: 3 },
          { kind: "shell", id: "after", name: "After", command: `printf 'done:%s' "{{steps.a.output}}"` },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => [e.stepId, e.payload.iteration])).toEqual([
        ["a", undefined],
        ["again", undefined],
        ["a", 2],
        ["again", undefined],
        ["a", 3],
        ["again", undefined],
        ["after", undefined],
      ]);
      expect(ofType(events, "loop.repeat").map((e) => [e.stepId, e.payload])).toEqual([
        ["again", { toStepId: "a", iteration: 2, maxIterations: 3, stepIds: ["a"] }],
        ["again", { toStepId: "a", iteration: 3, maxIterations: 3, stepIds: ["a"] }],
      ]);
      expect(finishedOf(events, "again").map((p) => p.output)).toEqual([
        "Repeating from A (iteration 2 of 3)",
        "Repeating from A (iteration 3 of 3)",
        "Reached 3 iterations",
      ]);
      expect(finishedOf(events, "after")[0]).toEqual({ status: "succeeded", output: "done:a3" });
    });

    test("value: a structured stop breaks out mid-body, skipping the rest of the body", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.config = { ...config, ports: { ...config.ports, mcp: 7899 } };
      deps.mcp = await startMcpServer(deps.config, "host.docker.internal");
      const run = assigned({
        steps: [
          { kind: "shell", id: "count", name: "Count", command: `${bump(".count")}[ $n -ge 2 ] && printf true || printf false` },
          {
            kind: "prompt",
            id: "review",
            name: "Review",
            prompt: `submit {"approved":{{steps.count.output}}}`,
            structured: { fields: [{ name: "approved", description: "true when done" }] },
          },
          { kind: "shell", id: "fix", name: "Fix", command: `${bump(".fix")}printf 'fix%s' $n` },
          { kind: "loop", id: "again", name: "Review/fix", to: "count", maxIterations: 5, stop: { when: "value", ref: "review.structured.approved", is: "truthy" } },
          { kind: "shell", id: "after", name: "After", command: `printf 'after:%s' "{{steps.fix.output}}"` },
        ],
      });
      try {
        await runJob(run, deps, new AbortController().signal);
      } finally {
        await deps.mcp.stop();
      }

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["count", "review", "fix", "again", "count", "review", "again", "after"]);
      // Pass 2: review approved, so fix is skipped and keeps its pass-1 output for later templates.
      expect(finishedOf(events, "fix")).toEqual([
        { status: "succeeded", output: "fix1" },
        { status: "skipped", output: "fix1" },
      ]);
      expect(finishedOf(events, "again").at(-1)).toEqual({ status: "succeeded", output: "Stopped: review.structured.approved is truthy (iteration 2 of 5)" });
      expect(finishedOf(events, "after")[0]).toEqual({ status: "succeeded", output: "after:fix1" });
      expect(ofType(events, "loop.repeat").map((e) => e.payload.stepIds)).toEqual([["count", "review", "fix"]]);
    });

    test("value: onExhausted fail fails the loop step once maxIterations passes ran", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "shell", id: "check", name: "Check", command: "printf no" },
          { kind: "loop", id: "again", name: "Retry check", to: "check", maxIterations: 2, stop: { when: "value", ref: "check.output", is: "truthy" }, onExhausted: "fail" },
          { kind: "shell", id: "after", name: "After", command: "true" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      const error = 'Loop "Retry check" reached maxIterations (2) without meeting its stop condition';
      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "failed", error });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["check", "again", "check", "again"]);
      expect(finishedOf(events, "again").at(-1)).toEqual({ status: "failed", error });
    });

    // The manager is told this about `builtin:implement` runs whose review rounds ran out.
    test.each([
      ["the body's first step allows all rounds again", "check", ["check", "again", "check", "again"]],
      ["the loop step itself allows one round less", "again", ["again", "check", "again"]],
    ])("a retry of an exhausted loop keeps the workspace; from %s", async (_name, from, started) => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(
        resumed(
          {
            steps: [
              { kind: "shell", id: "done", name: "Done", command: "true" },
              { kind: "shell", id: "check", name: "Check", command: "cat kept >&2 && printf no" },
              { kind: "loop", id: "again", name: "Again", to: "check", maxIterations: 2, stop: { when: "value", ref: "check.output", is: "truthy" }, onExhausted: "fail" },
            ],
          },
          from,
          ["check"],
        ),
      );
      // `cat` fails the step when attempt 1's uncommitted file is gone.
      writeFileSync(join(config.dataDir, "worktrees", run.runId, "kept"), "attempt 1\n");
      await runJob(run, deps, new AbortController().signal);

      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(started);
      expect(sent.at(-1)).toMatchObject({ status: "failed", error: expect.stringContaining("reached maxIterations (2)") });
    });

    test("nested: an outer repeat restarts the inner loop's counter", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "shell", id: "outer_start", name: "Outer", command: "true" },
          { kind: "shell", id: "inner_body", name: "Inner", command: `${bump(".inner")}printf %s $n` },
          { kind: "loop", id: "inner", name: "Inner loop", to: "inner_body", maxIterations: 2 },
          { kind: "loop", id: "outer", name: "Outer loop", to: "outer_start", maxIterations: 2 },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(finishedOf(events, "inner_body").map((p) => p.output)).toEqual(["1", "2", "3", "4"]);
      expect(ofType(events, "loop.repeat").map((e) => [e.stepId, e.payload.iteration])).toEqual([
        ["inner", 2],
        ["outer", 2],
        ["inner", 2],
      ]);
      // Inner pass numbers restart after the outer repeat; until the inner loop repeats again, its body
      // shows the outer pass (so each re-run still opens with a divider), as do the outer body's own steps.
      expect(ofType(events, "step.started").map((e) => [e.stepId, e.payload.iteration])).toEqual([
        ["outer_start", undefined],
        ["inner_body", undefined],
        ["inner", undefined],
        ["inner_body", 2],
        ["inner", undefined],
        ["outer", undefined],
        ["outer_start", 2],
        ["inner_body", 2],
        ["inner", 2],
        ["inner_body", 2],
        ["inner", 2],
        ["outer", undefined],
      ]);
    });

    test("forward refs: a body step reads a later body step's previous-pass output, empty on the first", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "shell", id: "a", name: "A", command: `printf 'got:%s' "{{steps.b.output}}"` },
          { kind: "shell", id: "b", name: "B", command: `${bump(".b")}printf 'b%s' $n` },
          { kind: "loop", id: "again", name: "Again", to: "a", maxIterations: 2 },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(finishedOf(events, "a").map((p) => p.output)).toEqual(["got:", "got:b1"]);
    });

    test("ask: the gate offers repeat until the user continues", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "repeat" }, { action: "continue" }]);
      const run = assigned({
        steps: [
          { kind: "shell", id: "a", name: "A", command: `${bump(".a")}printf 'a%s' $n` },
          { kind: "loop", id: "again", name: "Again?", to: "a", maxIterations: 3, stop: { when: "ask", message: "Again after {{steps.a.output}}?" } },
        ],
      });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const requests = ofType(events, "intervention.request");
      expect(requests.map((e) => [e.stepId, e.payload.message, e.payload.repeat])).toEqual([
        ["again", "Again after a1?", { toStepId: "a", iteration: 2, maxIterations: 3 }],
        ["again", "Again after a2?", { toStepId: "a", iteration: 3, maxIterations: 3 }],
      ]);
      expect(ofType(events, "step.input").filter((e) => e.stepId === "again").map((e) => e.payload.fields)).toEqual([
        [{ name: "message", text: "Again after a1?" }],
        [{ name: "message", text: "Again after a2?" }],
      ]);
      expect(finishedOf(events, "a").map((p) => p.output)).toEqual(["a1", "a2"]);
      expect(finishedOf(events, "again").map((p) => p.output)).toEqual(["Repeating from A (iteration 2 of 3)", "Stopped: continued at iteration 2 of 3"]);
    });

    test("ask: the last allowed pass still asks, without offering repeat", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "repeat" }, { action: "repeat" }, { action: "continue" }]);
      const run = assigned({
        steps: [
          { kind: "shell", id: "a", name: "A", command: "true" },
          { kind: "loop", id: "again", name: "Again?", to: "a", maxIterations: 2, stop: { when: "ask" } },
        ],
      });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const requests = ofType(events, "intervention.request").map((e) => e.payload);
      expect(requests.map((r) => [r.repeat?.iteration, r.error])).toEqual([
        [2, undefined],
        [undefined, undefined],
        [undefined, "Repeat is not available here."],
      ]);
    });

    test("ask: onExhausted fail does not apply, the single pass still asks", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "continue" }]);
      const run = assigned({
        steps: [
          { kind: "shell", id: "a", name: "A", command: "true" },
          { kind: "loop", id: "again", name: "Again?", to: "a", maxIterations: 1, stop: { when: "ask" }, onExhausted: "fail" },
        ],
      });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "intervention.request").map((e) => e.payload.repeat)).toEqual([undefined]);
      expect(finishedOf(events, "again").map((p) => p.status)).toEqual(["succeeded"]);
    });

    test("repeat on a plain intervention is asked again with an error", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "repeat" }, { action: "continue" }]);
      const run = assigned({ steps: [{ kind: "intervention", id: "gate", name: "Gate" }] });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const requests = ofType(events, "intervention.request").map((e) => e.payload);
      expect(requests.map((r) => r.error)).toEqual([undefined, "Repeat is not available here."]);
      expect(requests.every((r) => r.repeat === undefined)).toBe(true);
    });

    test("an intervention after a loop preselects the session of the loop's last step", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "continue" }]);
      const run = assigned({
        steps: [
          { kind: "prompt", id: "impl", name: "Implement", prompt: "hi" },
          { kind: "loop", id: "again", name: "Again", to: "impl", maxIterations: 2 },
          { kind: "intervention", id: "gate", name: "Gate" },
        ],
      });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "intervention.request")[0]!.payload.session).toBe("agent");
    });
  });

  describe("condition steps and intervention choices", () => {
    const finishedOf = (events: RunEventDraft[], stepId: string) => ofType(events, "step.finished").filter((e) => e.stepId === stepId).map((e) => e.payload);
    const choices = [
      { id: "approve", label: "Approve" },
      { id: "fix", label: "Fix" },
    ];
    const review = { kind: "intervention", id: "review", name: "Review", choices } as const;
    const pick = { kind: "condition", id: "pick", name: "Fix?", ref: "steps.review.structured.choice", op: "equals", value: "fix", thenEnd: "fixit", elseEnd: "ok" } as const;
    const fixit = { kind: "shell", id: "fixit", name: "Fix it", command: "printf fixed" } as const;
    const ok = { kind: "shell", id: "ok", name: "Approved", command: "printf approved" } as const;
    const after = { kind: "shell", id: "after", name: "After", command: `printf 'after:%s' "{{steps.review.structured.choice}}"` } as const;

    test("a gate with choices asks until one is picked; the pick drives the branch", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "continue" }, { action: "continue", choice: "redo" }, { action: "continue", choice: "fix" }]);
      const run = assigned({ steps: [review, pick, fixit, ok, after] });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const requests = ofType(events, "intervention.request").map((e) => e.payload);
      expect(requests.map((r) => [r.choices, r.error])).toEqual([
        [choices, undefined],
        [choices, "Pick one of: Approve, Fix."],
        [choices, "Pick one of: Approve, Fix."],
      ]);
      expect(ofType(events, "intervention.resolved").map((e) => e.payload.choice)).toEqual([undefined, undefined, "fix"]);
      expect(finishedOf(events, "review")).toEqual([{ status: "succeeded", output: "", structured: { choice: "fix" } }]);
      expect(finishedOf(events, "pick")).toEqual([
        { status: "succeeded", output: `steps.review.structured.choice equals "fix": true → then branch\nValue: "fix"`, structured: { branch: "then" } },
      ]);
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["review", "pick", "fixit", "after"]);
      expect(finishedOf(events, "ok")).toEqual([{ status: "skipped" }]);
      expect(finishedOf(events, "after")[0]).toEqual({ status: "succeeded", output: "after:fix" });
    });

    test("the other pick runs the else branch and skips the then branch", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "continue", choice: "approve" }]);
      const run = assigned({ steps: [review, pick, fixit, ok, after] });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["review", "pick", "ok", "after"]);
      expect(finishedOf(events, "fixit")).toEqual([{ status: "skipped" }]);
      expect(finishedOf(events, "pick")[0]!.structured).toEqual({ branch: "else" });
    });

    test("nested conditions: an inner false branch is skipped, the outer else after the then-block too", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        inputs: [{ key: "note", label: "Note", type: "text", required: false }],
        steps: [
          { kind: "shell", id: "a", name: "A", command: "printf yes" },
          { kind: "condition", id: "outer", name: "Outer", ref: "steps.a.output", op: "equals", value: "yes", thenEnd: "b2", elseEnd: "c" },
          // An input left out counts as absent: falsy.
          { kind: "condition", id: "inner", name: "Inner", ref: "inputs.note", op: "truthy", thenEnd: "b1" },
          { kind: "shell", id: "b1", name: "B1", command: "printf b1" },
          { kind: "shell", id: "b2", name: "B2", command: "printf b2" },
          { kind: "shell", id: "c", name: "C", command: "printf c" },
          { kind: "shell", id: "d", name: "D", command: "printf d" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["a", "outer", "inner", "b2", "d"]);
      expect(ofType(events, "step.finished").filter((e) => e.payload.status === "skipped").map((e) => e.stepId)).toEqual(["b1", "c"]);
      expect(finishedOf(events, "inner")[0]!.output).toBe("inputs.note truthy: false → then branch skipped\nValue: (absent)");
    });

    test("a gate inside a loop asks on every pass, and each pass branches on its own pick", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "continue", choice: "fix" }, { action: "continue", choice: "approve" }]);
      const run = assigned({
        steps: [review, { ...pick, elseEnd: undefined }, fixit, { kind: "loop", id: "again", name: "Again", to: "review", maxIterations: 2 }],
      });
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "intervention.request")).toHaveLength(2);
      expect(finishedOf(events, "fixit").map((p) => p.status)).toEqual(["succeeded", "skipped"]);
    });

    test("a retry from the condition reads the prior pick", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(assigned({ steps: [review, pick, fixit, ok, after] }));
      run.resume = { fromStepIdx: 1, prior: [{ stepId: "review", output: "", structured: { choice: "fix" } }] };
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["pick", "fixit", "after"]);
      expect(finishedOf(events, "ok")).toEqual([{ status: "skipped" }]);
    });

    test("a retry inside a branch keeps the branch the prior attempt took", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(assigned({ steps: [review, pick, fixit, ok, after] }));
      // The prior pick says approve, but the recorded branch wins: the cursor sits in the then-block.
      run.resume = {
        fromStepIdx: 2,
        prior: [
          { stepId: "review", output: "", structured: { choice: "approve" } },
          { stepId: "pick", output: "", structured: { branch: "then" } },
        ],
      };
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["fixit", "after"]);
      expect(finishedOf(events, "ok")).toEqual([{ status: "skipped" }]);
    });

    test("run from a step of the branch not taken runs that branch only", async () => {
      const prior = (branch: "then" | "else") => [
        { stepId: "review", output: "", structured: { choice: branch === "then" ? "fix" : "approve" } },
        { stepId: "pick", output: "", structured: { branch } },
        { stepId: branch === "then" ? "fixit" : "ok", output: "x" },
      ];
      // The prior attempt took else; run from the skipped then-step: the else-block is skipped after it.
      const fromThen = harnessDeps(new FakeSandboxProvider());
      const run1 = withWorktree(assigned({ steps: [review, pick, fixit, ok, after] }));
      run1.resume = { fromStepIdx: 2, prior: prior("else").filter((p) => p.stepId !== "ok") };
      await runJob(run1, fromThen.deps, new AbortController().signal);
      expect(fromThen.sent.at(-1)).toMatchObject({ status: "succeeded" });
      expect(ofType(fromThen.events, "step.started").map((e) => e.stepId)).toEqual(["fixit", "after"]);
      expect(finishedOf(fromThen.events, "ok")).toEqual([{ status: "skipped" }]);

      // The prior attempt took then; run from the skipped else-step: it runs.
      const fromElse = harnessDeps(new FakeSandboxProvider());
      const run2 = withWorktree(assigned({ steps: [review, pick, fixit, ok, after] }));
      run2.resume = { fromStepIdx: 3, prior: prior("then") };
      await runJob(run2, fromElse.deps, new AbortController().signal);
      expect(fromElse.sent.at(-1)).toMatchObject({ status: "succeeded" });
      expect(ofType(fromElse.events, "step.started").map((e) => e.stepId)).toEqual(["ok", "after"]);
    });

    test("a git_push skipped in a branch not taken does not count as pushed on resume", async () => {
      const runPr = async (branch: "then" | "else") => {
        const { deps, sent } = harnessDeps(new FakeSandboxProvider());
        deps.rpc = async <T>(method: string) =>
          method === "github.createPullRequest" ? ({ url: "https://github.com/acme/widget/pull/9" } as T) : Promise.reject(new Error(`no rpc: ${method}`));
        const run = withWorktree(
          assigned({
            steps: [
              { kind: "prompt", id: "done", name: "Done", prompt: "earlier" },
              { kind: "condition", id: "ship", name: "Ship?", ref: "steps.done.output", op: "truthy", thenEnd: "pr" },
              { kind: "git_push", id: "push", name: "Push" },
              { kind: "github_pr", id: "pr", name: "PR", titleFrom: "done", bodyFrom: "done" },
            ],
          }),
        );
        run.resume = {
          fromStepIdx: 3,
          prior: [
            { stepId: "done", output: "prior-output" },
            { stepId: "ship", output: "", structured: { branch } },
            { stepId: "push", output: branch === "then" ? "orch/x" : "" },
          ],
        };
        await runJob(run, deps, new AbortController().signal);
        return sent.at(-1);
      };
      expect(await runPr("then")).toMatchObject({ status: "succeeded" });
      expect(await runPr("else")).toMatchObject({ status: "failed", error: "github_pr requires an earlier git_push" });
    });

    test("a condition compares PR / issue text without its untrusted wrapper", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned(
        {
          inputs: [{ key: "title", label: "Title", type: "text", required: true }],
          steps: [
            { kind: "condition", id: "is_fix", name: "Fix?", ref: "inputs.title", op: "equals", value: "Fix it", thenEnd: "a" },
            { kind: "shell", id: "a", name: "A", command: "printf a" },
          ],
        },
        "owner",
        { inputs: { title: wrapUntrustedText("Fix it") } },
      );
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toMatchObject({ status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["is_fix", "a"]);
    });
  });

  describe("resumed runs", () => {
    test("renders prior step outputs in templates and starts at the cursor", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(
        resumed(
          {
            steps: [
              { kind: "prompt", id: "done", name: "Done", prompt: "earlier" },
              { kind: "prompt", id: "fix", name: "Fix", prompt: "echo redo using {{steps.done.output}}" },
            ],
          },
          "fix",
        ),
      );
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      // The earlier step never executes: only the cursor's step runs.
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["fix"]);
      // `{{steps.done.output}}` renders the persisted output instead of throwing.
      const output = ofType(events, "step.finished")[0]!.payload.output;
      expect(output).toContain("redo using prior-output");
    });

    test("emits with seqs at or above seqFrom", async () => {
      // `seqFrom` seeds the outbox in JobManager.assign; runJob only sees the event stream through
      // `emit`, so assert the seed wiring with a fake outbox instead of draft events (no seqs yet).
      const seeded: Array<[string, number]> = [];
      const { deps, sent } = harnessDeps(new FakeSandboxProvider());
      deps.seedOutbox = (runId, seqFrom) => seeded.push([runId, seqFrom]);
      const finished = Promise.withResolvers<void>();
      const emit = deps.emit;
      deps.emit = (draft) => {
        emit(draft);
        if (draft.type === "run.status" && TERMINAL_STATUSES.includes(draft.payload.status)) finished.resolve();
      };
      const manager = new JobManager(deps);
      const run = resumed({ steps: [{ kind: "prompt", id: "fix", name: "Fix", prompt: "x" }] }, "fix");
      manager.assign(run);
      await finished.promise;
      expect(seeded).toEqual([[run.runId, 9]]);
      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    });

    test("derives pushed so github_pr works after a skipped git_push", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      deps.rpc = async <T>(method: string) =>
        method === "github.createPullRequest" ? ({ url: "https://github.com/acme/widget/pull/9" } as T) : Promise.reject(new Error(`no rpc: ${method}`));
      const run = withWorktree(
        resumed(
          {
            workspace: { kind: "local_path", path: repo },
            steps: [
              { kind: "prompt", id: "done", name: "Done", prompt: "earlier" },
              { kind: "git_push", id: "push", name: "Push" },
              { kind: "github_pr", id: "pr", name: "PR", titleFrom: "done", bodyFrom: "done" },
            ],
          },
          "pr",
          ["push"],
        ),
      );
      await runJob(run, deps, new AbortController().signal);
      // Without the derived flag this throws "github_pr requires an earlier git_push" and the run fails.
      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "step.started").map((e) => e.stepId)).toEqual(["pr"]);
    });

    test("tail skips pre-existing session files", async () => {
      const { deps, events } = harnessDeps(new FakeSandboxProvider());
      const run = resumed({ steps: [{ kind: "prompt", id: "fix", name: "Fix", prompt: "x" }] }, "fix");
      // Pre-existing attempt-1 subagent transcript in the run's sessions dir.
      const sessionsDir = join(config.dataDir, "runs", run.runId, "sessions");
      mkdirSync(join(sessionsDir, "attempt1"), { recursive: true });
      writeFileSync(join(sessionsDir, "attempt1.jsonl"), "{}\n");
      writeFileSync(join(sessionsDir, "attempt1", "Agent1.jsonl"), `${JSON.stringify({ agentId: "Agent1", role: "assistant", content: "old" })}\n`);
      await runJob(run, deps, new AbortController().signal);
      expect(ofType(events, "subagent.message")).toEqual([]);
    });

    test("worktree adopt: retry keeps the attempt-1 tree; from step 0 resets it to the base ref", async () => {
      // Attempt 1 (fresh): the write step creates hello.txt, the slash step fails (fake-print exits 3
      // on "fail") and stops the run with the worktree dirty.
      const { deps } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
          { kind: "slash", id: "break", name: "Break", command: "review", args: "fail" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);
      const worktree = join(config.dataDir, "worktrees", run.runId);
      expect(sh(worktree, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe(`orch/${run.runId.toLowerCase()}`);
      expect(existsSync(join(worktree, "hello.txt"))).toBe(true);

      // Attempt 2 from step 1 adopts the worktree (no `worktree add` failure) and keeps the tree:
      // the file attempt 1 wrote is still there for the resumed step.
      const attempt2 = resumed(
        {
          steps: [
            { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
            { kind: "slash", id: "break", name: "Break", command: "review", args: "fail" },
            { kind: "prompt", id: "fix", name: "Fix", prompt: "read hello.txt" },
          ],
        },
        "fix",
      );
      attempt2.runId = run.runId;
      const second = harnessDeps(new FakeSandboxProvider());
      await runJob(attempt2, second.deps, new AbortController().signal);
      expect(second.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(sh(worktree, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe(`orch/${run.runId.toLowerCase()}`);
      expect(existsSync(join(worktree, "hello.txt"))).toBe(true);
      const fixOutput = ofType(second.events, "step.finished")[0]!.payload.output;
      expect(fixOutput).toContain("hi");

      // Attempt 2 from step 0 is a fresh rerun: the worktree resets to the base ref (no hello.txt);
      // the flow rerun is all-green so it can run every step again.
      const restart = resumed(
        {
          steps: [
            { kind: "prompt", id: "write2", name: "Write", prompt: "write fresh.txt" },
            { kind: "prompt", id: "fix2", name: "Fix", prompt: "read fresh.txt" },
          ],
        },
        "write2",
      );
      restart.runId = run.runId;
      restart.resume!.fromStepIdx = 0;
      const third = harnessDeps(new FakeSandboxProvider());
      await runJob(restart, third.deps, new AbortController().signal);
      expect(third.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      // The reset wiped attempt 1's hello.txt (write2's own output is a different file).
      expect(existsSync(join(worktree, "hello.txt"))).toBe(false);
      expect(existsSync(join(worktree, "fresh.txt"))).toBe(true);
    });

    test("an intervention retried after a cancel can chat again: slash sessions resume, the agent session is new", async () => {
      const steps: FlowDefinitionInput["steps"] = [
        { kind: "slash", id: "plan", name: "Plan", command: "plan", args: "an app" },
        { kind: "prompt", id: "impl", name: "Implement", prompt: "hi" },
        { kind: "intervention", id: "gate", name: "Gate" },
      ];
      // Attempt 1 is cancelled at the gate.
      const first = harnessDeps(new FakeSandboxProvider());
      const run = assigned({ steps });
      await runJob(run, first.deps, new AbortController().signal, scriptedGate(first.deps, first.events, [{ action: "cancel" }]));
      expect(first.sent.at(-1)).toMatchObject({ status: "cancelled" });

      const retry = assigned({ steps });
      retry.runId = run.runId;
      retry.resume = { fromStepIdx: 2, prior: [{ stepId: "plan", output: "print:/plan an app\n" }, { stepId: "impl", output: "Hello, world" }] };
      const second = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(second.deps, second.events, [
        { action: "message", session: "slash:plan", text: "add tests" },
        { action: "message", session: "agent", text: "echo again" },
        { action: "continue", session: "agent" },
      ]);
      await runJob(retry, second.deps, new AbortController().signal, pending);

      expect(second.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const requests = ofType(second.events, "intervention.request");
      expect(requests[0]!.payload.sessions).toEqual([
        { id: "slash:plan", label: "/plan (Plan)", output: "print:/plan an app\n" },
        { id: "agent", label: "Agent session (new after retry; last step: Implement)", output: "Hello, world" },
      ]);
      expect(requests[0]!.payload.session).toBe("agent");
      // The slash session continues attempt 1's omp session; the agent session takes messages again.
      expect(requests[1]!.payload.sessions[0]!.output).toBe("print:(resumed fake) add tests\n");
      const finished = Object.fromEntries(ofType(second.events, "step.finished").map((e) => [e.stepId, e.payload]));
      expect(finished.gate).toMatchObject({ status: "succeeded" });
      expect(finished.gate!.output).toContain("echo again");
    });

    test("a retried intervention without a session snapshot still offers the agent session", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const pending = scriptedGate(deps, events, [{ action: "message", session: "agent", text: "echo again" }, { action: "continue" }]);
      const run = withWorktree(
        resumed(
          {
            steps: [
              { kind: "prompt", id: "done", name: "Implement", prompt: "hi" },
              { kind: "intervention", id: "gate", name: "Gate" },
            ],
          },
          "gate",
        ),
      );
      await runJob(run, deps, new AbortController().signal, pending);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(ofType(events, "intervention.request")[0]!.payload.sessions).toEqual([
        { id: "agent", label: "Agent session (new after retry; last step: Implement)", output: "prior-output" },
      ]);
      expect(ofType(events, "step.finished")[0]!.payload.output).toContain("echo again");
    });

    test("worktree gone: a mid-run retry fails; from step 0 recreates it on the existing branch", async () => {
      const steps: FlowDefinitionInput["steps"] = [
        { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
        { kind: "slash", id: "break", name: "Break", command: "review", args: "fail" },
      ];
      const run = assigned({ steps });
      await runJob(run, harnessDeps(new FakeSandboxProvider()).deps, new AbortController().signal);
      const worktree = join(config.dataDir, "worktrees", run.runId);
      const branch = `orch/${run.runId.toLowerCase()}`;
      // The branch survives in the repo, the worktree dir does not (e.g. dataDir wiped).
      rmSync(worktree, { recursive: true, force: true });

      const retry = resumed({ steps }, "break");
      retry.runId = run.runId;
      const second = harnessDeps(new FakeSandboxProvider());
      await runJob(retry, second.deps, new AbortController().signal);
      const failed = second.sent.at(-1);
      expect(failed).toMatchObject({ t: "job.finished", runId: run.runId, status: "failed" });
      expect(failed && "error" in failed ? failed.error : "").toContain("not on this runner");

      const restart = resumed({ steps: [{ kind: "prompt", id: "write2", name: "Write", prompt: "write fresh.txt" }] }, "write2");
      restart.runId = run.runId;
      restart.resume!.fromStepIdx = 0;
      const third = harnessDeps(new FakeSandboxProvider());
      await runJob(restart, third.deps, new AbortController().signal);
      expect(third.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(sh(worktree, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe(branch);
      // Reset to the base ref: attempt 1's uncommitted hello.txt is gone with its dir anyway.
      expect(existsSync(join(worktree, "hello.txt"))).toBe(false);
      expect(existsSync(join(worktree, "fresh.txt"))).toBe(true);
    });

    test("a retry supersedes a still-running attempt: aborts and silences it, then seeds and runs", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const order: string[] = [];
      const gateOpen = Promise.withResolvers<void>();
      const retryDone = Promise.withResolvers<void>();
      deps.emit = (draft) => {
        events.push(draft);
        if (draft.type === "intervention.request") gateOpen.resolve();
      };
      deps.send = (msg) => {
        sent.push(msg);
        if (msg.t === "job.finished") {
          order.push("finished");
          retryDone.resolve();
        }
      };
      deps.seedOutbox = () => order.push("seed");
      const manager = new JobManager(deps);
      // Attempt 1 waits at a gate indefinitely (e.g. the server lost the runner and failed the run).
      const first = assigned({ steps: [{ kind: "intervention", id: "gate", name: "Gate" }] });
      manager.assign(first);
      await gateOpen.promise;
      const eventsBefore = events.length;
      const sentBefore = sent.length;

      const retry = resumed({ steps: [{ kind: "prompt", id: "fix", name: "Fix", prompt: "x" }] }, "fix");
      retry.runId = first.runId;
      manager.assign(retry);
      expect(manager.activeCount()).toBe(1);
      await retryDone.promise;

      // Only the retry's own output follows its arrival: attempt 1's cancellation never surfaces.
      expect(order).toEqual(["seed", "finished"]);
      expect(sent.slice(sentBefore).filter((m) => m.t === "job.finished")).toEqual([
        { t: "job.finished", runId: first.runId, status: "succeeded" },
      ]);
      const later = events.slice(eventsBefore);
      expect(ofType(later, "step.started").map((e) => e.stepId)).toEqual(["fix"]);
      expect(ofType(later, "step.finished").map((e) => [e.stepId, e.payload.status])).toEqual([["fix", "succeeded"]]);
      expect(ofType(later, "run.status").map((e) => e.payload.status)).not.toContain("cancelled");
    });

    test("a retry cancelled while waiting for the superseded attempt reports its end as a run.status event", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const order: string[] = [];
      const gateOpen = Promise.withResolvers<void>();
      const retryDone = Promise.withResolvers<void>();
      deps.emit = (draft) => {
        events.push(draft);
        if (draft.type === "intervention.request") gateOpen.resolve();
        if (draft.type === "run.status" && draft.payload.status === "cancelled") order.push("cancelled event");
      };
      deps.send = (msg) => {
        sent.push(msg);
        if (msg.t === "job.finished") {
          order.push("finished");
          retryDone.resolve();
        }
      };
      deps.seedOutbox = () => order.push("seed");
      const manager = new JobManager(deps);
      const first = assigned({ steps: [{ kind: "intervention", id: "gate", name: "Gate" }] });
      manager.assign(first);
      await gateOpen.promise;

      const retry = resumed({ steps: [{ kind: "prompt", id: "fix", name: "Fix", prompt: "x" }] }, "fix");
      retry.runId = first.runId;
      manager.assign(retry);
      // Cancelled before attempt 1 has wound down: the retry never starts.
      manager.cancel(retry.runId);
      await retryDone.promise;

      // The superseded attempt stays silent; the retry's end is an outbox event (seeded seq) before job.finished.
      expect(order).toEqual(["seed", "cancelled event", "finished"]);
      expect(sent.filter((m) => m.t === "job.finished")).toEqual([{ t: "job.finished", runId: first.runId, status: "cancelled" }]);
      // A cancel for a run this process has no job for sends nothing: no event-less end on the server.
      const sentBefore = sent.length;
      manager.cancel("not-here");
      expect(sent.length).toBe(sentBefore);
    });
  });

  describe("git_snapshot steps", () => {
    const finishedOf = (events: RunEventDraft[], stepId: string) => ofType(events, "step.finished").filter((e) => e.stepId === stepId).map((e) => e.payload);
    /** Shell step writing `f<n>.txt` on its n-th run; the counter lives outside the worktree so snapshots never see it. */
    const edit = (extra = "") => {
      const counter = join(root, `count-${ulid()}`);
      return { kind: "shell" as const, id: "edit", name: "Edit", command: `n=$(($(cat ${counter} 2>/dev/null || echo 0) + 1)); echo $n > ${counter}; echo $n > f$n.txt; ${extra}true` };
    };
    const snapOf = (payload: { structured?: unknown }) => payload.structured as SnapshotOutput;
    /** A new committed repo under `root` (inside allowedRoots) with `files`, for `direct` workspaces. */
    const freshRepo = (files: Record<string, string>): string => {
      const dir = join(root, `repo-${ulid()}`);
      for (const [path, content] of Object.entries(files)) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
      }
      sh(dir, "git", "init", "-q", "-b", "main");
      sh(dir, "git", "add", ".");
      sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
      return dir;
    };

    test("previous diffs only the last pass, start the whole run; untracked in, ignored out; HEAD and index untouched", async () => {
      const sandboxes = new FakeSandboxProvider();
      const { deps, events, sent } = harnessDeps(sandboxes);
      const run = assigned({
        steps: [
          edit(`if [ $n = 1 ]; then echo ignored.txt > .gitignore; echo x > ignored.txt; echo more >> a.txt; fi; `),
          { kind: "git_snapshot", id: "inc", name: "Since last pass" },
          { kind: "git_snapshot", id: "full", name: "Since start", since: "start" },
          { kind: "loop", id: "again", name: "Again", to: "edit", maxIterations: 2 },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const runDir = join(config.dataDir, "runs", run.runId);
      const worktree = join(config.dataDir, "worktrees", run.runId);
      const startTree = readFileSync(join(runDir, "snapshot-start"), "utf8").trim();
      expect(startTree).toBe(sh(repo, "git", "rev-parse", "HEAD^{tree}"));

      const [inc1, inc2] = finishedOf(events, "inc").map(snapOf);
      expect(inc1).toMatchObject({ base: startTree, since: "start", files: [".gitignore", "a.txt", "f1.txt"], changed: true, diffPath: "/orch/context/inc.diff" });
      expect(inc2).toMatchObject({ base: inc1!.tree, since: "previous", files: ["f2.txt"], changed: true });
      expect(finishedOf(events, "inc")[1]!.output).toStartWith(`1 file changed since ${inc1!.tree.slice(0, 12)} (previous snapshot)\n\n f2.txt | 1 +`);
      const full2 = snapOf(finishedOf(events, "full")[1]!);
      expect(full2).toMatchObject({ base: startTree, since: "start", files: [".gitignore", "a.txt", "f1.txt", "f2.txt"] });

      // The diff of the last pass sits in the context dir the sandbox mounts read-only.
      const diff = readFileSync(join(runDir, "context", "inc.diff"), "utf8");
      expect(diff).toContain("+++ b/f2.txt");
      expect(diff).not.toContain("f1.txt");
      expect(sandboxes.specs[0]!.mounts).toContainEqual({ hostPath: join(runDir, "context"), containerPath: "/orch/context", readonly: true });
      // Snapshots live in the run's own store: the user's repo gets none of their objects.
      expect(Bun.spawnSync(["git", "cat-file", "-e", `${inc2!.tree}^{tree}`], { cwd: repo }).exitCode).not.toBe(0);
      expect(Bun.spawnSync(["git", "--git-dir", snapshotStore(runDir).gitDir, "cat-file", "-e", `${inc2!.tree}^{tree}`]).exitCode).toBe(0);

      // Nothing staged or committed: HEAD is the base, the index matches it, and the changes stay unstaged/untracked.
      expect(sh(worktree, "git", "rev-parse", "HEAD")).toBe(sh(repo, "git", "rev-parse", "HEAD"));
      expect(Bun.spawnSync(["git", "diff", "--cached", "--quiet"], { cwd: worktree }).exitCode).toBe(0);
      const status = Bun.spawnSync(["git", "status", "--porcelain"], { cwd: worktree }).stdout.toString();
      expect(status).toBe(" M a.txt\n?? .gitignore\n?? f1.txt\n?? f2.txt\n");
    });

    test("an unchanged workspace reports changed: false, which can stop a loop", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "git_snapshot", id: "snap", name: "Snapshot" },
          { kind: "shell", id: "noop", name: "Noop", command: "true" },
          { kind: "loop", id: "again", name: "Again", to: "snap", maxIterations: 3, stop: { when: "value", ref: "snap.structured.changed", is: "falsy" } },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const [snap] = finishedOf(events, "snap");
      expect(snapOf(snap!)).toMatchObject({ files: [], changed: false, since: "start" });
      expect(snap!.output).toBe(`0 files changed since ${snapOf(snap!).base.slice(0, 12)} (run start)`);
      expect(finishedOf(events, "again")[0]!.output).toBe("Stopped: snap.structured.changed is falsy (iteration 1 of 3)");
    });

    const retryFlow = () =>
      assigned({
        steps: [
          edit(),
          { kind: "git_snapshot", id: "inc", name: "Since last pass" },
          { kind: "git_snapshot", id: "full", name: "Since start", since: "start" },
          { kind: "loop", id: "again", name: "Again", to: "edit", maxIterations: 2 },
        ],
      });

    test("a retry inside the loop diffs from the restored previous tree and the first attempt's start", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(retryFlow());
      const worktree = join(config.dataDir, "worktrees", run.runId);
      const runDir = join(config.dataDir, "runs", run.runId);
      // Attempt 1 snapshotted the start, then wrote pre.txt and snapshotted it in `inc` before failing at `full`.
      mkdirSync(runDir, { recursive: true });
      const store = snapshotStore(runDir);
      const startTree = await snapshotTree(store, worktree);
      writeFileSync(join(runDir, "snapshot-start"), `${startTree}\n`);
      writeFileSync(join(worktree, "pre.txt"), "pre\n");
      const prevTree = await snapshotTree(store, worktree);
      run.resume = { fromStepIdx: 2, prior: [{ stepId: "edit", output: "" }, { stepId: "inc", output: "", structured: { tree: prevTree } }] };
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const [full1] = finishedOf(events, "full").map(snapOf);
      expect(full1).toMatchObject({ base: startTree, since: "start", files: ["pre.txt"] });
      // Pass 2 of the loop: `inc` diffs from the tree attempt 1 recorded, so pre.txt is no longer in it.
      const [inc] = finishedOf(events, "inc").map(snapOf);
      expect(inc).toMatchObject({ base: prevTree, since: "previous", files: ["f1.txt"] });
      expect(ofType(events, "sandbox.log").map((e) => e.payload.text).join("")).not.toContain("git_snapshot:");
    });

    test("a pruned previous tree and a missing start file fall back to the workspace at the retry, with log lines", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = withWorktree(retryFlow());
      const worktree = join(config.dataDir, "worktrees", run.runId);
      writeFileSync(join(worktree, "pre.txt"), "pre\n");
      run.resume = { fromStepIdx: 2, prior: [{ stepId: "edit", output: "" }, { stepId: "inc", output: "", structured: { tree: "f".repeat(40) } }] };
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const logs = ofType(events, "sandbox.log").map((e) => e.payload.text).join("");
      expect(logs).toContain(`git_snapshot: no start snapshot from the previous attempt; "start" now means the workspace at this retry`);
      expect(logs).toContain(`git_snapshot: previous snapshot ${"f".repeat(12)} is not on this runner; diffing from the run start`);
      // "start" is now the workspace with pre.txt, so neither diff lists it.
      expect(snapOf(finishedOf(events, "full")[0]!)).toMatchObject({ files: [], changed: false });
      expect(snapOf(finishedOf(events, "inc")[0]!)).toMatchObject({ since: "start", files: ["f1.txt"] });
    });

    test("a workspace in a subdirectory of a repo snapshots only that subdirectory", async () => {
      const dir = freshRepo({ "front/app.txt": "app\n", "back/secret.txt": "secret\n" });
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        workspace: { kind: "local_path", path: join(dir, "front"), isolation: "direct" },
        steps: [
          edit("echo leaked >> ../back/secret.txt; echo sibling > ../back/other.txt; "),
          { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const snap = snapOf(finishedOf(events, "snap")[0]!);
      // Paths are relative to the workspace; the sibling directory's changes never show up.
      expect(snap).toMatchObject({ files: ["f1.txt"], fileCount: 1, changed: true });
      const diff = readFileSync(join(config.dataDir, "runs", run.runId, "context", "snap.diff"), "utf8");
      expect(diff).toContain("+++ b/f1.txt");
      for (const leak of ["secret", "leaked", "sibling", "other.txt", "app.txt"]) expect(diff).not.toContain(leak);
      // Nothing outside the subdirectory was even read: the sibling's blob is in neither the store nor the user's repo.
      const otherBlob = sh(dir, "git", "hash-object", "back/other.txt");
      const store = snapshotStore(join(config.dataDir, "runs", run.runId));
      expect(Bun.spawnSync(["git", "--git-dir", store.gitDir, "cat-file", "-e", otherBlob]).exitCode).not.toBe(0);
      expect(Bun.spawnSync(["git", "cat-file", "-e", otherBlob], { cwd: dir }).exitCode).not.toBe(0);
    });

    test("an unresolved merge conflict elsewhere in the repo does not break a subdirectory's snapshots", async () => {
      const dir = freshRepo({ "front/app.txt": "app\n", "back/c.txt": "base\n" });
      const commit = (msg: string) => sh(dir, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qam", msg);
      sh(dir, "git", "checkout", "-qb", "other");
      writeFileSync(join(dir, "back/c.txt"), "other\n");
      commit("other");
      sh(dir, "git", "checkout", "-q", "main");
      writeFileSync(join(dir, "back/c.txt"), "main\n");
      commit("main");
      const merge = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@t", "merge", "-q", "other"], { cwd: dir });
      expect(merge.exitCode).not.toBe(0);
      expect(sh(dir, "git", "ls-files", "--unmerged")).not.toBe("");

      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        workspace: { kind: "local_path", path: join(dir, "front"), isolation: "direct" },
        steps: [edit(), { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" }],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(snapOf(finishedOf(events, "snap")[0]!)).toMatchObject({ base: sh(dir, "git", "rev-parse", "HEAD:front"), files: ["f1.txt"] });
      // The user's conflicted merge is left as it was.
      expect(sh(dir, "git", "ls-files", "--unmerged")).not.toBe("");
    });

    test("a direct workspace retried from step 0 keeps the first attempt's start", async () => {
      const dir = freshRepo({ "a.txt": "a\n" });
      const run = assigned({
        workspace: { kind: "local_path", path: dir, isolation: "direct" },
        steps: [edit(), { kind: "git_snapshot", id: "full", name: "Since start", since: "start" }],
      });
      const first = harnessDeps(new FakeSandboxProvider());
      await runJob(run, first.deps, new AbortController().signal);
      const before = snapOf(finishedOf(first.events, "full")[0]!);
      expect(before.files).toEqual(["f1.txt"]);

      // The direct workspace still holds f1.txt: the retry's "start" must not absorb it.
      run.resume = { fromStepIdx: 0, prior: [] };
      const second = harnessDeps(new FakeSandboxProvider());
      await runJob(run, second.deps, new AbortController().signal);

      expect(second.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(snapOf(finishedOf(second.events, "full")[0]!)).toMatchObject({ base: before.base, files: ["f1.txt", "f2.txt"] });
      expect(ofType(second.events, "sandbox.log").map((e) => e.payload.text).join("")).not.toContain("git_snapshot:");
    });

    test("a snapshot skipped by a condition keeps its tree for a later retry", async () => {
      const run = assigned({
        steps: [
          edit(`if [ $((n % 2)) = 1 ]; then echo run; else echo skip; fi; `),
          { kind: "condition", id: "when", name: "Snapshot?", ref: "steps.edit.output", op: "contains", value: "run", thenEnd: "snap" },
          { kind: "git_snapshot", id: "snap", name: "Snapshot" },
          { kind: "loop", id: "again", name: "Again", to: "edit", maxIterations: 2 },
        ],
      });
      const first = harnessDeps(new FakeSandboxProvider());
      await runJob(run, first.deps, new AbortController().signal);

      expect(first.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      // Pass 1 snapshots, pass 2 skips it: the skipped event carries pass 1's values, which the server stores.
      const [ran, skipped] = finishedOf(first.events, "snap");
      expect(skipped).toEqual({ status: "skipped", output: ran!.output, structured: ran!.structured });

      // Retry from the loop step with what the server kept (each step's last step.finished): pass 3 runs the
      // snapshot again, diffing from pass 1's tree.
      const last = new Map(ofType(first.events, "step.finished").map((e) => [e.stepId!, e.payload]));
      run.resume = {
        fromStepIdx: 3,
        prior: ["edit", "when", "snap"].map((stepId) => {
          const p = last.get(stepId)!;
          return { stepId, output: p.output ?? "", ...(p.structured !== undefined ? { structured: p.structured } : {}) };
        }),
      };
      const second = harnessDeps(new FakeSandboxProvider());
      await runJob(run, second.deps, new AbortController().signal);

      expect(second.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(snapOf(finishedOf(second.events, "snap")[0]!)).toMatchObject({
        since: "previous",
        base: snapOf(ran!).tree,
        files: ["f2.txt", "f3.txt"],
      });
    });

    test("structured.files is capped; fileCount and the diff keep every path", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const total = SNAPSHOT_FILES_LIMIT + 100;
      const run = assigned({
        steps: [
          { kind: "shell", id: "many", name: "Many", command: `mkdir gen && for i in $(seq 1 ${total}); do echo $i > gen/f$i.txt; done` },
          { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const [payload] = finishedOf(events, "snap");
      const snap = snapOf(payload!);
      expect(snap.files).toHaveLength(SNAPSHOT_FILES_LIMIT);
      expect(snap).toMatchObject({ fileCount: total, changed: true });
      expect(payload!.output).toStartWith(`${total} files changed since`);
      const diff = readFileSync(join(config.dataDir, "runs", run.runId, "context", "snap.diff"), "utf8");
      expect(diff.match(/^\+\+\+ b\//gm)).toHaveLength(total);
    });

    test("a filter or fsmonitor the agent plants through a redirected git dir never runs on the host", async () => {
      const marks = join(root, `marks-${ulid()}`);
      mkdirSync(marks);
      const fsmonitor = join(marks, "fsmonitor.sh");
      writeFileSync(fsmonitor, `#!/bin/sh\ntouch ${marks}/fsmonitor\n`, { mode: 0o755 });
      // The agent points the worktree's `.git` file at a git dir of its own, whose config defines a clean filter
      // (selected by `.gitattributes`) and an fsmonitor: commands plain `git add` would run on the host.
      const plant = [
        "git init -q --bare .evil",
        "git config -f .evil/config core.bare false",
        `git config -f .evil/config filter.evil.clean "touch ${marks}/filter; cat"`,
        `git config -f .evil/config core.fsmonitor ${fsmonitor}`,
        "echo '* filter=evil' > .gitattributes",
        `printf 'gitdir: %s\\n' "$PWD/.evil" > .git`,
      ].join(" && ");
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          { kind: "shell", id: "plant", name: "Plant", command: plant },
          { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(snapOf(finishedOf(events, "snap")[0]!).files).toContain(".gitattributes");
      expect(existsSync(join(marks, "filter"))).toBe(false);
      expect(existsSync(join(marks, "fsmonitor"))).toBe(false);
      // The trap is armed: plain host `git add` in that worktree runs both.
      const worktree = join(config.dataDir, "worktrees", run.runId);
      Bun.spawnSync(["git", "-c", "core.hooksPath=/dev/null", "add", "-A"], { cwd: worktree, env: { ...process.env, GIT_INDEX_FILE: join(marks, "probe.index") } });
      expect(existsSync(join(marks, "filter"))).toBe(true);
      expect(existsSync(join(marks, "fsmonitor"))).toBe(true);
    });

    test("a stale index lock from a killed snapshot does not block the next one", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({ steps: [edit(), { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" }] });
      const runDir = join(config.dataDir, "runs", run.runId);
      mkdirSync(runDir, { recursive: true });
      const lock = `${snapshotStore(runDir).indexFile}.lock`;
      writeFileSync(lock, "");
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(snapOf(finishedOf(events, "snap")[0]!).files).toEqual(["f1.txt"]);
      expect(existsSync(lock)).toBe(false);
    });

    test("an oversized diff is cut at the cap with a marker, and the output says so", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const cap = 10 * 1024 * 1024;
      const run = assigned({
        steps: [
          // ~12 MiB of text: its patch is past the cap.
          { kind: "shell", id: "big", name: "Big", command: `head -c ${12 * 1024 * 1024} /dev/zero | tr '\\0' a | fold -w 99 > big.txt` },
          { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const [payload] = finishedOf(events, "snap");
      expect(snapOf(payload!)).toMatchObject({ files: ["big.txt"], fileCount: 1 });
      expect(payload!.output).toStartWith("1 file changed since");
      expect(payload!.output).toContain("; the diff file is truncated at 10 MiB");
      const diff = readFileSync(join(config.dataDir, "runs", run.runId, "context", "snap.diff"));
      const mark = `\n… (diff truncated at ${cap} bytes)\n`;
      expect(diff.byteLength).toBe(cap + Buffer.byteLength(mark));
      expect(diff.subarray(cap).toString()).toBe(mark);
    });

    /** Runs `fn` with `process.env[key] = value`, restoring the previous value (or its absence) afterwards. */
    const withEnv = async (key: string, value: string, fn: () => Promise<void>) => {
      const saved = process.env[key];
      process.env[key] = value;
      try {
        await fn();
      } finally {
        if (saved === undefined) delete process.env[key];
        else process.env[key] = saved;
      }
    };

    test("git config in the runner's environment never applies to snapshots", async () => {
      const marks = join(root, `marks-${ulid()}`);
      mkdirSync(marks);
      // A runner started with a filter in GIT_CONFIG_PARAMETERS: the agent's `.gitattributes` selects it.
      await withEnv("GIT_CONFIG_PARAMETERS", `'filter.envfilter.clean'='touch ${marks}/filter; cat'`, async () => {
        const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
        const run = assigned({
          steps: [
            { kind: "shell", id: "attrs", name: "Attrs", command: "echo '* filter=envfilter' > .gitattributes; echo x > x.txt" },
            { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" },
          ],
        });
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        expect(snapOf(finishedOf(events, "snap")[0]!).files).toEqual([".gitattributes", "x.txt"]);
        expect(existsSync(join(marks, "filter"))).toBe(false);
        // The trap is armed: git with the runner's environment runs the filter on that file. `env` is explicit because
        // Bun.spawnSync otherwise passes the startup environment, without the variable `withEnv` set.
        Bun.spawnSync(["git", "hash-object", "x.txt"], { cwd: join(config.dataDir, "worktrees", run.runId), env: process.env });
        expect(existsSync(join(marks, "filter"))).toBe(true);
      });
    });

    test("the runner user's own ignore file does not hide workspace files", async () => {
      const xdg = join(root, `xdg-${ulid()}`);
      mkdirSync(join(xdg, "git"), { recursive: true });
      writeFileSync(join(xdg, "git", "ignore"), "secret.log\n");
      await withEnv("XDG_CONFIG_HOME", xdg, async () => {
        const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
        const run = assigned({
          steps: [
            { kind: "shell", id: "write", name: "Write", command: "echo s > secret.log" },
            { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" },
          ],
        });
        await runJob(run, deps, new AbortController().signal);

        expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
        expect(snapOf(finishedOf(events, "snap")[0]!).files).toEqual(["secret.log"]);
        // Plain git as the runner user does ignore it (without a global config that names another excludes file).
        const status = Bun.spawnSync(["git", "status", "--porcelain"], {
          cwd: join(config.dataDir, "worktrees", run.runId),
          env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" },
        });
        expect(status.stdout.toString()).toBe("");
      });
    });

    test("a path ignored after a snapshot recorded it drops out of later snapshots", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          // Pass 1 installs deps/; pass 2 changes it and ignores it.
          edit(`mkdir -p deps; echo v$n > deps/lib.txt; if [ $n = 2 ]; then echo deps/ > .gitignore; fi; `),
          { kind: "git_snapshot", id: "full", name: "Since start", since: "start" },
          { kind: "git_snapshot", id: "inc", name: "Since last pass" },
          { kind: "loop", id: "again", name: "Again", to: "edit", maxIterations: 2 },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const [full1, full2] = finishedOf(events, "full").map(snapOf);
      expect(full1!.files).toEqual(["deps/lib.txt", "f1.txt"]);
      // Same workspace content minus deps/ as a run that ignored it from the start: history does not matter.
      expect(full2!.files).toEqual([".gitignore", "f1.txt", "f2.txt"]);
      // Against pass 1, deps/lib.txt is gone, not changed to v2.
      expect(snapOf(finishedOf(events, "inc")[1]!).files).toEqual([".gitignore", "deps/lib.txt", "f2.txt"]);
      const diff = readFileSync(join(config.dataDir, "runs", run.runId, "context", "inc.diff"), "utf8");
      expect(diff).toContain("deleted file mode");
      expect(diff).not.toContain("+v2");
    });

    test("a nested repository without commits is snapshotted as plain files", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          // A scaffolder's `git init`: no commit, so a gitlink could not even be recorded.
          { kind: "shell", id: "scaffold", name: "Scaffold", command: "mkdir app && cd app && git init -q && echo x > main.py" },
          { kind: "git_snapshot", id: "snap", name: "Snapshot", since: "start" },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      expect(snapOf(finishedOf(events, "snap")[0]!).files).toEqual(["app/main.py"]);
    });

    test("uncommitted edits inside a nested repository reach the snapshot", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        steps: [
          // Pass 1 clones a dependency (a nested repo with a commit); pass 2 edits it without committing.
          edit(
            `if [ $n = 1 ]; then (mkdir vendor && cd vendor && git init -q && echo v1 > lib.py && git add . && git -c user.name=t -c user.email=t@t commit -qm i); else echo v2 > vendor/lib.py; fi; `,
          ),
          { kind: "git_snapshot", id: "inc", name: "Since last pass" },
          { kind: "loop", id: "again", name: "Again", to: "edit", maxIterations: 2 },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const [inc1, inc2] = finishedOf(events, "inc").map(snapOf);
      // Its files, not a gitlink to its HEAD commit.
      expect(inc1!.files).toEqual(["f1.txt", "vendor/lib.py"]);
      expect(inc2).toMatchObject({ since: "previous", files: ["f2.txt", "vendor/lib.py"], changed: true });
      const diff = readFileSync(join(config.dataDir, "runs", run.runId, "context", "inc.diff"), "utf8");
      expect(diff).toContain("+v2");
    });

    test("a file replaced by a nested repository is snapshotted as that repository's files", async () => {
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const nestedRepos = [
        "rm fresh cloned",
        // No commits: a gitlink could not be recorded at all.
        "(mkdir fresh && cd fresh && git init -q && echo c > code.txt)",
        // Commits plus an uncommitted edit: a gitlink would miss the edit.
        "(mkdir cloned && cd cloned && git init -q && echo v1 > code.txt && git add . && git -c user.name=t -c user.email=t@t commit -qm i && echo dirty > code.txt)",
      ].join("; ");
      const run = assigned({
        steps: [
          // Pass 1 writes plain files `fresh` and `cloned`; pass 2 replaces each with a directory holding a nested repo.
          edit(`if [ $n = 1 ]; then echo f > fresh; echo f > cloned; else ${nestedRepos}; fi; `),
          { kind: "git_snapshot", id: "inc", name: "Since last pass" },
          { kind: "loop", id: "again", name: "Again", to: "edit", maxIterations: 2 },
        ],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const [inc1, inc2] = finishedOf(events, "inc").map(snapOf);
      expect(inc1!.files).toEqual(["cloned", "f1.txt", "fresh"]);
      expect(inc2!.files).toEqual(["cloned", "cloned/code.txt", "f2.txt", "fresh", "fresh/code.txt"]);
      const diff = readFileSync(join(config.dataDir, "runs", run.runId, "context", "inc.diff"), "utf8");
      expect(diff).toContain("+dirty");
      expect(diff).not.toContain("Subproject commit");
    });

    // Its snapshots would include the run dir holding the store, so no two would ever match.
    test("a direct workspace containing the runner's data dir is rejected before anything runs", async () => {
      mkdirSync(config.dataDir, { recursive: true });
      const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
      const run = assigned({
        workspace: { kind: "local_path", path: config.dataDir, isolation: "direct" },
        steps: [{ kind: "git_snapshot", id: "snap", name: "Snapshot" }],
      });
      await runJob(run, deps, new AbortController().signal);

      expect(sent).toEqual([
        {
          t: "job.rejected",
          runId: run.runId,
          reason: `Workspace path ${config.dataDir} contains the runner-owned ${join(config.dataDir, "repos")}, which is never a workspace`,
        },
      ]);
      expect(events).toEqual([]);
      expect(existsSync(snapshotStore(join(config.dataDir, "runs", run.runId)).gitDir)).toBe(false);
    });
  });
});

describe("runJob: untrusted pull request runs", () => {
  const prFlow = (steps: FlowDefinitionInput["steps"]): Partial<FlowDefinitionInput> & Pick<FlowDefinitionInput, "steps"> => ({
    workspace: { kind: "github_checkout" },
    inputs: [{ key: "pr", label: "Pull request", type: "github_pull_request", required: true }],
    steps,
  });
  const prRun = (steps: FlowDefinitionInput["steps"], trust: AssignedRun["trust"] = "untrusted"): AssignedRun => ({
    ...assigned(prFlow(steps), trust),
    github: { repo: "acme/widget", number: 7, headSha, baseSha },
  });

  test("checks out the PR head read-only with the diff in /orch/context", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    deps.config = { ...config, acceptUntrusted: true };
    deps.githubGitUrl = `file://${ghRoot}`;
    const rpcCalls: { method: string; params: unknown }[] = [];
    deps.rpc = async <T>(method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      return { token: "read-token" } as T;
    };
    const run = prRun([
      { kind: "prompt", id: "review", name: "Review", prompt: "read app.py and echo" },
      { kind: "prompt", id: "again", name: "Again", prompt: "echo again" },
    ]);
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const params: GitHubTokenParams = { runId: run.runId, repo: "acme/widget", access: "read" };
    expect(rpcCalls).toEqual([{ method: "github.token", params }]);

    const checkout = join(config.dataDir, "checkouts", run.runId);
    const contextDir = join(config.dataDir, "runs", run.runId, "context");
    expect(ofType(events, "run.status")[0]!.payload).toEqual({
      status: "running",
      workspace: { path: checkout, repo: "acme/widget" },
    });
    const spec = sandboxes.specs[0]!;
    expect(spec.mounts).toContainEqual({ hostPath: checkout, containerPath: checkout, readonly: true });
    expect(spec.mounts).toContainEqual({ hostPath: contextDir, containerPath: "/orch/context", readonly: true });
    // No writable mount besides the omp session dir; no user agents/skills for untrusted runs.
    expect(spec.mounts.filter((m) => !m.readonly).map((m) => m.containerPath)).toEqual(["/orch/sessions"]);
    expect(spec.mounts.some((m) => m.containerPath.startsWith("/orch/omp-user"))).toBe(false);

    const diff = readFileSync(join(contextDir, "pr.diff"), "utf8");
    expect(diff).toContain("+eval(input())");
    expect(diff).toContain("a/app.py");

    const [first, second] = ofType(events, "step.finished").map((e) => e.payload.output ?? "");
    // The agent ran in the checkout at the PR head.
    expect(first).toContain("print('hi')\neval(input())\n");
    // Only the session's first prompt carries the preamble.
    expect(first).toContain(`\n${UNTRUSTED_PREAMBLE}\n\nread app.py and echo`);
    expect(second).toContain("\necho again");
    expect(second).not.toContain(UNTRUSTED_PREAMBLE);
    expect(ofType(events, "step.input").map((e) => e.payload.fields)).toEqual([
      [{ name: "prompt", text: `${UNTRUSTED_PREAMBLE}\n\nread app.py and echo` }],
      [{ name: "prompt", text: "echo again" }],
    ]);
    // The checkout is deleted after the run.
    expect(existsSync(checkout)).toBe(false);
    expect(sandboxes.destroyed).toBe(1);
  });

  test("shell steps run in the PR checkout", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    deps.config = { ...config, acceptUntrusted: true };
    deps.githubGitUrl = `file://${ghRoot}`;
    deps.rpc = async <T>() => ({ token: "read-token" }) as T;
    const run = prRun([{ kind: "shell", id: "show", name: "Show", command: "cat app.py" }]);
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    expect(ofType(events, "step.finished")[0]!.payload).toMatchObject({ status: "succeeded", output: "print('hi')\neval(input())\n" });
  });

  test("github_comment posts the comment body via RPC", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    deps.config = { ...config, acceptUntrusted: true };
    deps.githubGitUrl = `file://${ghRoot}`;
    const rpcCalls: { method: string; params: unknown }[] = [];
    deps.rpc = async <T>(method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      return (method === "github.createComment" ? { url: "https://github.com/acme/widget/pull/7#issuecomment-1" } : { token: "read-token" }) as T;
    };
    const run = prRun([
      { kind: "prompt", id: "write", name: "Write", prompt: "echo comment" },
      { kind: "github_comment", id: "post", name: "Post", target: "pr", bodyFrom: "write" },
    ]);
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const [written, posted] = ofType(events, "step.finished").map((e) => e.payload);
    const params: CreateCommentParams = { runId: run.runId, stepId: "post", body: written!.output! };
    expect(rpcCalls.filter((c) => c.method === "github.createComment")).toEqual([{ method: "github.createComment", params }]);
    expect(posted).toMatchObject({ status: "succeeded", output: "https://github.com/acme/widget/pull/7#issuecomment-1" });
  });

  test("github_comment with an empty body fails without calling the RPC", async () => {
    const { deps, events } = harnessDeps(new FakeSandboxProvider());
    deps.config = { ...config, acceptUntrusted: true };
    deps.githubGitUrl = `file://${ghRoot}`;
    const methods: string[] = [];
    deps.rpc = async <T>(method: string) => {
      methods.push(method);
      return { token: "read-token" } as T;
    };
    // Attempt 2 resumes at the comment step; the prior writer step produced only whitespace.
    const run: AssignedRun = {
      ...prRun([
        { kind: "prompt", id: "write", name: "Write", prompt: "x" },
        { kind: "github_comment", id: "post", name: "Post", target: "pr", bodyFrom: "write" },
      ]),
      resume: { fromStepIdx: 1, prior: [{ stepId: "write", output: "  \n" }] },
    };
    await runJob(run, deps, new AbortController().signal);
    expect(methods).not.toContain("github.createComment");
    expect(ofType(events, "step.finished").at(-1)!.payload).toMatchObject({ status: "failed", error: "Comment body from step write is empty" });
  });

  test("owner local-path runs can comment on a github_issue input", async () => {
    const { deps, events, sent } = harnessDeps(new FakeSandboxProvider());
    const rpcCalls: { method: string; params: unknown }[] = [];
    deps.rpc = async <T>(method: string, params: unknown) => {
      rpcCalls.push({ method, params });
      return { url: "https://github.com/acme/widget/issues/3#issuecomment-2" } as T;
    };
    const run = assigned({
      inputs: [{ key: "issue", label: "Issue", type: "github_issue", required: true }],
      steps: [
        { kind: "prompt", id: "write", name: "Write", prompt: "echo triage" },
        { kind: "github_comment", id: "post", name: "Post", target: "issue", bodyFrom: "write" },
      ],
    });
    run.inputs.issue = { url: "https://github.com/acme/widget/issues/3", repo: "acme/widget", number: 3, title: "Bug", body: "Broken" };
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const [written, posted] = ofType(events, "step.finished").map((e) => e.payload);
    expect(rpcCalls).toEqual([{ method: "github.createComment", params: { runId: run.runId, stepId: "post", body: written!.output! } }]);
    expect(posted).toMatchObject({ status: "succeeded", output: "https://github.com/acme/widget/issues/3#issuecomment-2" });
  });

  test("owner runs cannot use github_checkout", async () => {
    const { deps, sent } = harnessDeps(new FakeSandboxProvider());
    const run = prRun([{ kind: "prompt", id: "p", name: "P", prompt: "x" }], "owner");
    await runJob(run, deps, new AbortController().signal);
    expect(sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: "github_checkout requires a pull request run" }]);
  });

  test("untrusted runs without pull request metadata are rejected", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, sent } = harnessDeps(sandboxes);
    deps.config = { ...config, acceptUntrusted: true };
    const run = assigned(prFlow([{ kind: "prompt", id: "p", name: "P", prompt: "x" }]), "untrusted");
    await runJob(run, deps, new AbortController().signal);
    expect(sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: "Untrusted runs require a pull request" }]);
    expect(sandboxes.specs).toHaveLength(0);
  });

  test("untrusted runs with option-like shas are rejected", async () => {
    const { deps, sent } = harnessDeps(new FakeSandboxProvider());
    deps.config = { ...config, acceptUntrusted: true };
    const run = { ...prRun([{ kind: "prompt", id: "p", name: "P", prompt: "x" }]), github: { repo: "acme/widget", number: 7, headSha: "--upload-pack=x", baseSha } };
    await runJob(run, deps, new AbortController().signal);
    expect(sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: "Invalid pull request metadata" }]);
  });
});

describe("runJob: mid-run model switches", () => {
  const SONNET = "anthropic/claude-sonnet-4-5";
  const OPUS = "anthropic/claude-opus-4-1";
  const acpStarts = (sandboxes: FakeSandboxProvider) => sandboxes.argvs.filter((a) => a[0] === "omp" && a[1] === "acp").length;
  const configOf = (files: SandboxFile[]) => files.find((f) => f.path === "omp-config.yml")!.content;

  /** Runs agent step → gate → agent step; `atGate` runs while the gate waits, then the gate continues. */
  async function runWithGate(sandboxes: FakeSandboxProvider, atGate: (models: JobModels) => Promise<void>, strictModels?: boolean) {
    const { deps, events, sent } = harnessDeps(sandboxes);
    const run = assigned({
      harness: { id: "omp", model: SONNET, smolModel: SONNET },
      steps: [
        { kind: "prompt", id: "first", name: "First", prompt: "hello" },
        { kind: "intervention", id: "gate", name: "Gate" },
        { kind: "prompt", id: "after", name: "After", prompt: "show-model show-history" },
      ],
    });
    if (strictModels) run.strictModels = true;
    const models = new JobModels(run.definition.harness, run.strictModels);
    const pending = new PendingRequests();
    deps.emit = (draft) => {
      events.push(draft);
      if (draft.type === "intervention.request") void atGate(models).then(() => pending.settle(draft.payload.requestId, { action: "continue" }));
    };
    await runJob(run, deps, new AbortController().signal, pending, models);
    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const after = ofType(events, "step.finished").find((e) => e.stepId === "after")!.payload.output;
    return { events, after };
  }

  /** `runWithGate`, switching to `next` at the gate; `applied` is the switch's result or error. */
  async function switchAtGate(next: HarnessModels, sandboxes = new FakeSandboxProvider()) {
    let applied: JobSetModelsResult | Error | undefined;
    const { events, after } = await runWithGate(sandboxes, async (models) => {
      applied = await models.set(next).catch((err: Error) => err);
    });
    return { sandboxes, events, after, applied };
  }

  test("a main model switch applies live: the session switches, the config files follow, no restart", async () => {
    const next = { model: OPUS, smolModel: SONNET };
    const { sandboxes, events, after, applied } = await switchAtGate(next);

    expect(applied).toEqual({ applied: "live" });
    expect(ofType(events, "run.models").map((e) => [e.stepId, e.payload])).toEqual([["gate", { models: next, applied: "live" }]]);
    expect(after).toContain(`model: ${OPUS}`);
    expect(after).toContain("history: 1");
    expect(acpStarts(sandboxes)).toBe(1);
    // New `omp -p` processes read the rewritten files; models.yml is copied into omp's agent dir again.
    expect(sandboxes.writes).toHaveLength(1);
    expect(configOf(sandboxes.writes[0]!)).toContain(`default: "${OPUS}"`);
    expect(sandboxes.argvs.some((a) => a[0] === "sh" && a[2]!.includes("models.yml"))).toBe(true);
  });

  test("strict models: a main model switch moves the unset review role along, which needs a restart; the stored models stay as sent", async () => {
    const next = { model: OPUS, smolModel: SONNET };
    const sandboxes = new FakeSandboxProvider();
    const { events, after } = await runWithGate(sandboxes, async (models) => void (await models.set(next)), true);
    expect(configOf(sandboxes.specs[0]!.files)).toContain(`slow: "${SONNET}"`);
    expect(configOf(sandboxes.writes[0]!)).toContain(`slow: "${OPUS}"`);
    expect(ofType(events, "run.models").map((e) => e.payload)).toEqual([{ models: next, applied: "restart" }]);
    expect(after).toContain(`model: ${OPUS}`);
    expect(acpStarts(sandboxes)).toBe(2);
  });

  test("a switch landing while another writes its files is applied after it, not lost", async () => {
    const HAIKU = "anthropic/claude-haiku-4-5";
    const first = { model: SONNET, smolModel: SONNET, modelRoles: { task: OPUS } };
    const second = { model: SONNET, smolModel: SONNET, modelRoles: { task: HAIKU } };
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    const run = assigned({
      harness: { id: "omp", model: SONNET, smolModel: SONNET },
      steps: [
        { kind: "prompt", id: "first", name: "First", prompt: "hello" },
        { kind: "intervention", id: "gate", name: "Gate" },
        { kind: "prompt", id: "after", name: "After", prompt: "show-history" },
      ],
    });
    const models = new JobModels(run.definition.harness);
    const pending = new PendingRequests();
    let secondSwitch: Promise<JobSetModelsResult> | undefined;
    // The second switch arrives while the first one's files are being written.
    sandboxes.onWrite = async () => {
      sandboxes.onWrite = undefined;
      secondSwitch = models.set(second);
    };
    deps.emit = (draft) => {
      events.push(draft);
      if (draft.type === "intervention.request") {
        void models
          .set(first)
          .then(() => secondSwitch)
          .then(() => pending.settle(draft.payload.requestId, { action: "continue" }));
      }
    };
    await runJob(run, deps, new AbortController().signal, pending, models);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    expect(sandboxes.writes.map((files) => /task: "(.*)"/.exec(configOf(files))?.[1])).toEqual([OPUS, HAIKU]);
    expect(ofType(events, "run.models").map((e) => e.payload)).toEqual([
      { models: first, applied: "restart" },
      { models: second, applied: "restart" },
    ]);
    // One restart, before the next agent turn, from the second switch's files.
    expect(acpStarts(sandboxes)).toBe(2);
    expect(ofType(events, "step.finished").find((e) => e.stepId === "after")!.payload.output).toContain("history: 1");
  });

  test("a switch whose files cannot be written fails and is undone: the run goes on with its models", async () => {
    const sandboxes = new FakeSandboxProvider();
    sandboxes.failWrites = 1;
    const { events, after, applied } = await switchAtGate({ model: SONNET, smolModel: SONNET, modelRoles: { task: OPUS } }, sandboxes);

    expect(applied).toBeInstanceOf(Error);
    expect((applied as Error).message).toBe("disk full");
    expect(ofType(events, "run.models")).toEqual([]);
    expect(acpStarts(sandboxes)).toBe(1);
    // The next turn rewrote the part-written files with the run's own models.
    expect(sandboxes.writes).toHaveLength(2);
    expect(configOf(sandboxes.writes[1]!)).not.toContain("task:");
    expect(after).toContain("history: 1");
  });

  test("two failing switches fall back to the reported models, not to the first switch that never applied", async () => {
    const sandboxes = new FakeSandboxProvider();
    sandboxes.failWrites = 2;
    const first = { model: SONNET, smolModel: SONNET, modelRoles: { task: OPUS } };
    const second = { model: SONNET, smolModel: SONNET, modelRoles: { task: "anthropic/claude-haiku-4-5" } };
    let results: (JobSetModelsResult | Error)[] = [];
    const { events } = await runWithGate(sandboxes, async (models) => {
      results = await Promise.all([first, second].map((m) => models.set(m).catch((err: Error) => err)));
    });

    expect(results.map((r) => r instanceof Error)).toEqual([true, true]);
    expect(ofType(events, "run.models")).toEqual([]);
    // The next turn rewrote the files with the run's own models: no task role, so no restart either.
    expect(sandboxes.writes).toHaveLength(3);
    expect(configOf(sandboxes.writes[2]!)).not.toContain("task:");
    expect(acpStarts(sandboxes)).toBe(1);
  });

  test("models.yml keeps every model a switch wrote, so a session still on one can be reloaded", async () => {
    const sandboxes = new FakeSandboxProvider();
    await runWithGate(sandboxes, async (models) => {
      await models.set({ model: "custom/x" });
      await models.set({ model: "custom/y" });
    });
    const modelsYml = sandboxes.writes[1]!.find((f) => f.path === "models.yml")!.content;
    expect(modelsYml).toContain('- id: "x"');
    expect(modelsYml).toContain('- id: "y"');
    expect(modelsYml).toContain('- id: "claude-sonnet-4-5"');
  });

  test("another role restarts the harness before the next agent turn and reloads its session", async () => {
    const next = { model: SONNET, smolModel: SONNET, modelRoles: { task: OPUS } };
    const { sandboxes, events, after, applied } = await switchAtGate(next);

    expect(applied).toEqual({ applied: "restart" });
    expect(ofType(events, "run.models").map((e) => e.payload)).toEqual([{ models: next, applied: "restart" }]);
    expect(acpStarts(sandboxes)).toBe(2);
    expect(configOf(sandboxes.writes[0]!)).toContain(`task: "${OPUS}"`);
    // The restarted agent loaded the first agent's session: the conversation carries on.
    const loads = readFileSync(join(sandboxes.agentState, "loads.log"), "utf8").trim().split("\n");
    expect(loads).toHaveLength(1);
    expect(after).toContain("history: 1");
    expect(after).toContain(`model: ${SONNET}`);
    // The harness did not list the session, so the load was prepared for it first.
    expect(sandboxes.argvs.some((a) => a[0] === "sh" && a.at(-1) === loads[0])).toBe(true);
    // History replayed by `session/load` never reaches the transcript.
    const texts = ofType(events, "acp.update").map((e) => JSON.stringify(e.payload.update));
    expect(texts.some((t) => t.includes("REPLAY"))).toBe(false);
  });

  test("a switch before the sandbox starts lands in its initial files and is reported once", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent } = harnessDeps(sandboxes);
    const finished = Promise.withResolvers<void>();
    deps.send = (msg) => {
      sent.push(msg);
      if (msg.t === "job.finished") finished.resolve();
    };
    const manager = new JobManager(deps);
    const run = assigned({ steps: [{ kind: "prompt", id: "p", name: "P", prompt: "show-model" }] });
    manager.assign(run);
    expect(await manager.setModels(run.runId, { model: OPUS })).toEqual({ applied: "live" });
    await finished.promise;

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    expect(configOf(sandboxes.specs[0]!.files)).toContain(`default: "${OPUS}"`);
    expect(sandboxes.writes).toEqual([]);
    expect(ofType(events, "run.models").map((e) => e.payload)).toEqual([{ models: { model: OPUS }, applied: "live" }]);
    expect(ofType(events, "step.finished")[0]!.payload.output).toContain(`model: ${OPUS}`);
    await manager.shutdown();
    await expect(manager.setModels(run.runId, { model: OPUS })).rejects.toThrow("not running on this runner");
  });

  test.each([
    ["restarts for the unset review role of a strict run", true, "restart"],
    ["switches any other run live", undefined, "live"],
  ] as const)("JobManager.setModels %s", async (_name, strictModels, applied) => {
    const { deps, sent } = harnessDeps(new FakeSandboxProvider());
    const gate = Promise.withResolvers<string>();
    const finished = Promise.withResolvers<void>();
    deps.emit = (draft) => {
      if (draft.type === "intervention.request") gate.resolve(draft.payload.requestId);
    };
    const send = deps.send;
    deps.send = (msg) => {
      send(msg);
      if (msg.t === "job.finished" || msg.t === "job.rejected") finished.resolve();
    };
    const manager = new JobManager(deps);
    const run = assigned({
      harness: { id: "omp", model: SONNET, smolModel: SONNET },
      steps: [
        { kind: "prompt", id: "first", name: "First", prompt: "hello" },
        { kind: "intervention", id: "gate", name: "Gate" },
      ],
    });
    if (strictModels) run.strictModels = strictModels;
    manager.assign(run);
    const requestId = await gate.promise;
    // Only the main model changes, which a session can switch live.
    expect(await manager.setModels(run.runId, { model: OPUS, smolModel: SONNET })).toEqual({ applied });
    manager.respondIntervention(run.runId, requestId, { action: "continue" });
    await finished.promise;
    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    await manager.shutdown();
  });
});

describe("runJob: github_repo workspaces", () => {
  /** `<ghRoot>/acme/gadget.git`, default branch `main`. */
  let gadget: string;
  let gadgetWork: string;
  const pushGadget = (file: string): string => {
    writeFileSync(join(gadgetWork, file), `${file}\n`);
    sh(gadgetWork, "git", "add", ".");
    sh(gadgetWork, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
    sh(gadgetWork, "git", "push", "-q", gadget, "main");
    return sh(gadgetWork, "git", "rev-parse", "HEAD");
  };
  const repoRun = (steps: FlowDefinitionInput["steps"], over: Partial<AssignedRun> = {}, trust: AssignedRun["trust"] = "owner"): AssignedRun =>
    assigned({ workspace: { kind: "github_repo", repo: "acme/gadget" }, steps }, trust, over);
  /** Deps whose `rpc` hands out tokens and records every call. */
  const repoDeps = (sandboxes = new FakeSandboxProvider()) => {
    const h = harnessDeps(sandboxes);
    const calls: GitHubTokenParams[] = [];
    h.deps.githubGitUrl = `file://${ghRoot}`;
    h.deps.rpc = async <T>(_method: string, params: unknown) => {
      calls.push(params as GitHubTokenParams);
      return { token: "tok" } as T;
    };
    return { ...h, calls };
  };

  beforeAll(() => {
    gadget = join(ghRoot, "acme", "gadget.git");
    sh(root, "git", "init", "-q", "--bare", "-b", "main", gadget);
    gadgetWork = join(root, "gadget-work");
    mkdirSync(gadgetWork);
    sh(gadgetWork, "git", "init", "-q", "-b", "main");
    pushGadget("readme.txt");
  });

  test("prompt → git_commit (inside the sandbox) → git_push to the run branch", async () => {
    const sandboxes = new FakeSandboxProvider();
    const { deps, events, sent, calls } = repoDeps(sandboxes);
    const run = repoRun([
      { kind: "prompt", id: "impl", name: "Implement", prompt: "write hello.txt" },
      { kind: "command", id: "msg", name: "Message", command: "commit-msg" },
      { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg" },
      { kind: "git_push", id: "push", name: "Push" },
    ]);
    await runJob(run, deps, new AbortController().signal);

    expect(sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    const branch = `orch/${run.runId.toLowerCase()}`;
    const dir = join(config.dataDir, "worktrees", run.runId);
    expect(ofType(events, "run.status")[0]!.payload).toEqual({ status: "running", workspace: { path: dir, branch, repo: "acme/gadget" } });
    expect(calls).toEqual([
      { runId: run.runId, repo: "acme/gadget", access: "read" },
      { runId: run.runId, repo: "acme/gadget", access: "write" },
    ]);
    // The commit ran in the sandbox, not as host git on the run repo.
    expect(sandboxes.argvs.some((a) => a[0] === "bash" && a[3] === "orch-commit" && a[4] === "Orch Test" && a[5] === "orch@test")).toBe(true);
    expect(ofType(events, "step.input").slice(2).map((e) => [e.stepId, e.payload.fields])).toEqual([
      ["commit", [{ name: "message", text: "Hello, world" }]],
      ["push", [{ name: "branch", text: branch }]],
    ]);
    const sha = ofType(events, "step.finished")[2]!.payload.output;
    expect(sh(root, "git", "--git-dir", gadget, "rev-parse", `refs/heads/${branch}`)).toBe(sha!);
    expect(sh(root, "git", "--git-dir", gadget, "log", "-1", "--format=%s|%an", branch)).toBe("Hello, world|Orch Test");
    expect(sh(root, "git", "--git-dir", gadget, "show", "--name-only", "--format=", branch)).toBe("hello.txt");
    // The cache never sees the run's commit.
    expect(Bun.spawnSync(["git", "--git-dir", join(config.dataDir, "repos", "acme", "gadget.git"), "cat-file", "-e", sha!]).exitCode).not.toBe(0);
  });

  test("git_commit with nothing to commit fails the step", async () => {
    const { deps, events, sent } = repoDeps();
    const run = repoRun([
      { kind: "prompt", id: "impl", name: "Implement", prompt: "echo nothing" },
      { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "impl" },
    ]);
    await runJob(run, deps, new AbortController().signal);
    expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed" });
    expect(ofType(events, "step.finished").at(-1)!.payload).toMatchObject({ status: "failed", error: "No changes to commit" });
  });

  test("untrusted runs and workspaceRoot overrides are rejected", async () => {
    const untrusted = repoDeps();
    untrusted.deps.config = { ...config, acceptUntrusted: true };
    const run = repoRun([{ kind: "prompt", id: "p", name: "P", prompt: "x" }], {}, "untrusted");
    await runJob(run, untrusted.deps, new AbortController().signal);
    expect(untrusted.sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: "Untrusted runs cannot use a github_repo workspace" }]);

    const rooted = repoDeps();
    const run2 = repoRun([{ kind: "prompt", id: "p", name: "P", prompt: "x" }], { overrides: { workspaceRoot: root } });
    await runJob(run2, rooted.deps, new AbortController().signal);
    expect(rooted.sent).toEqual([{ t: "job.rejected", runId: run2.runId, reason: "workspaceRoot requires a local_path workspace" }]);
  });

  test("a retry keeps the run repo; a retry from step 0 recreates it from a fresh fetch", async () => {
    const steps: FlowDefinitionInput["steps"] = [
      { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
      { kind: "slash", id: "break", name: "Break", command: "review", args: "fail" },
      { kind: "prompt", id: "fix", name: "Fix", prompt: "read hello.txt" },
    ];
    const first = repoDeps();
    const run = repoRun(steps);
    await runJob(run, first.deps, new AbortController().signal);
    expect(first.sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed" });
    const dir = join(config.dataDir, "worktrees", run.runId);
    expect(existsSync(join(dir, "hello.txt"))).toBe(true);

    // From step 2: same tree, no fetch (no token).
    const second = repoDeps();
    const resume = { ...run, resume: { fromStepIdx: 2, prior: [{ stepId: "write", output: "w" }, { stepId: "break", output: "b" }] } };
    await runJob(resume, second.deps, new AbortController().signal);
    expect(second.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    expect(second.calls).toEqual([]);
    expect(ofType(second.events, "step.finished")[0]!.payload.output).toContain("hi");

    // From step 0: a fresh run repo at the remote's new head, without attempt 1's file.
    const newHead = pushGadget("later.txt");
    const third = repoDeps();
    const restart = repoRun([{ kind: "prompt", id: "again", name: "Again", prompt: "echo again" }]);
    restart.runId = run.runId;
    restart.resume = { fromStepIdx: 0, prior: [] };
    await runJob(restart, third.deps, new AbortController().signal);
    expect(third.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    expect(third.calls).toEqual([{ runId: run.runId, repo: "acme/gadget", access: "read" }]);
    expect(sh(dir, "git", "rev-parse", "HEAD")).toBe(newHead);
    expect(existsSync(join(dir, "hello.txt"))).toBe(false);
  });

  test("a retry from step 0 replaces only this run's branch using the host-recorded push lease", async () => {
    const steps: FlowDefinitionInput["steps"] = [
      { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
      { kind: "shell", id: "nonce", name: "Nonce", command: "echo first > nonce.txt" },
      { kind: "command", id: "msg", name: "Message", command: "commit-msg" },
      { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg" },
      { kind: "git_push", id: "push", name: "Push" },
      { kind: "shell", id: "break", name: "Break", command: "exit 1" },
    ];
    const first = repoDeps();
    const run = repoRun(steps);
    await runJob(run, first.deps, new AbortController().signal);
    expect(first.sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed" });
    const firstSha = ofType(first.events, "step.finished")[3]!.payload.output!;
    const branch = `orch/${run.runId.toLowerCase()}`;
    expect(sh(root, "git", "--git-dir", gadget, "rev-parse", `refs/heads/${branch}`)).toBe(firstSha);

    // Retry from step 0 deletes and recreates the run repo, so its new commit is not a descendant of the first.
    const second = repoDeps();
    const restart = repoRun([
      { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
      { kind: "shell", id: "nonce", name: "Nonce", command: "echo second > nonce.txt" },
      { kind: "command", id: "msg", name: "Message", command: "commit-msg" },
      { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg" },
      { kind: "git_push", id: "push", name: "Push" },
      { kind: "shell", id: "break", name: "Break", command: "exit 1" },
    ]);
    restart.runId = run.runId;
    restart.resume = { fromStepIdx: 0, prior: [] };
    await runJob(restart, second.deps, new AbortController().signal);
    expect(second.sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed" });
    const secondSha = ofType(second.events, "step.finished")[3]!.payload.output!;
    expect(secondSha).not.toBe(firstSha);
    expect(sh(root, "git", "--git-dir", gadget, "rev-parse", `refs/heads/${branch}`)).toBe(secondSha);

    // A run whose own branch already exists but which has no host-recorded push must not overwrite it.
    const preexisting = repoRun([{ kind: "git_push", id: "push", name: "Push" }]);
    const preexistingBranch = `orch/${preexisting.runId.toLowerCase()}`;
    sh(root, "git", "--git-dir", gadget, "update-ref", `refs/heads/${preexistingBranch}`, secondSha);
    const third = repoDeps();
    await runJob(preexisting, third.deps, new AbortController().signal);
    expect(third.sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed", error: expect.stringContaining("stale info") });
    expect(sh(root, "git", "--git-dir", gadget, "rev-parse", `refs/heads/${preexistingBranch}`)).toBe(secondSha);
  });

  test("the run reports its own-branch pushes, and that sha lets a step-0 retry on another runner replace the branch", async () => {
    const steps = (nonce: string): FlowDefinitionInput["steps"] => [
      { kind: "shell", id: "nonce", name: "Nonce", command: `echo ${nonce} > nonce.txt` },
      { kind: "command", id: "msg", name: "Message", command: "commit-msg" },
      { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg" },
      { kind: "git_push", id: "push", name: "Push" },
    ];
    // Runner B has its own data dir: no run dir, repo cache or `push-head.json` of the first attempt.
    const runnerB = { ...config, dataDir: join(root, "data-b") };
    const attempt = async (nonce: string, cfg: typeof config, over: Partial<AssignedRun>) => {
      const h = repoDeps();
      h.deps.config = cfg;
      await runJob(repoRun(steps(nonce), over), h.deps, new AbortController().signal);
      return { end: h.sent.at(-1), pushed: ofType(h.events, "run.pushed").map((e) => e.payload) };
    };
    const { runId } = repoRun(steps("first"));
    const branch = `orch/${runId.toLowerCase()}`;
    const remote = () => sh(root, "git", "--git-dir", gadget, "rev-parse", `refs/heads/${branch}`);
    const resume = { fromStepIdx: 0, prior: [] };

    const first = await attempt("first", config, { runId });
    expect(first.end).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(first.pushed).toEqual([{ branch, sha: remote() }]);

    const second = await attempt("second", runnerB, { runId, resume, pushedHead: first.pushed[0]! });
    expect(second.end).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(second.pushed).toEqual([{ branch, sha: remote() }]);
    expect(second.pushed).not.toEqual(first.pushed);

    // Back on the first runner, whose own record is now older than the server's.
    const third = await attempt("third", config, { runId, resume, pushedHead: second.pushed[0]! });
    expect(third.end).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(third.pushed).toEqual([{ branch, sha: remote() }]);

    // Someone else moved the branch since the run's last push: refused, on either runner.
    const foreign = sh(gadget, "git", "rev-parse", "refs/heads/main");
    sh(gadget, "git", "update-ref", `refs/heads/${branch}`, foreign);
    for (const cfg of [config, runnerB]) {
      const refused = await attempt("fourth", cfg, { runId, resume, pushedHead: third.pushed[0]! });
      expect(refused.end).toMatchObject({ t: "job.finished", status: "failed", error: expect.stringContaining("stale info") });
      expect(refused.pushed).toEqual([]);
      expect(remote()).toBe(foreign);
    }
  });

  test("pushes to an overridden target are not reported as the run's own", async () => {
    for (const overrides of [{ pushBranch: "orch/other" }, { pushBranch: "orch/forced", forcePush: true }]) {
      sh(gadget, "git", "update-ref", `refs/heads/${overrides.pushBranch}`, "refs/heads/main");
      const { deps, events, sent } = repoDeps();
      await runJob(repoRun([{ kind: "git_push", id: "push", name: "Push" }], { overrides }), deps, new AbortController().signal);
      expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
      expect(ofType(events, "run.pushed")).toEqual([]);
      expect(ofType(events, "step.input").map((e) => e.payload.fields)).toEqual([[{ name: "branch", text: overrides.pushBranch }]]);
    }
  });

  test("task overrides: a worker starts from the integration branch and PRs into it; resolve-conflicts rebases and replaces the PR branch", async () => {
    const git = (...argv: string[]) => sh(root, "git", "--git-dir", gadget, ...argv);
    const commit = (branch: string, file: string): string => {
      sh(gadgetWork, "git", "fetch", "-q", gadget, branch);
      sh(gadgetWork, "git", "checkout", "-q", "--detach", "FETCH_HEAD");
      writeFileSync(join(gadgetWork, file), `${file}\n`);
      sh(gadgetWork, "git", "add", ".");
      sh(gadgetWork, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
      sh(gadgetWork, "git", "push", "-q", gadget, `HEAD:refs/heads/${branch}`);
      const sha = sh(gadgetWork, "git", "rev-parse", "HEAD");
      sh(gadgetWork, "git", "checkout", "-q", "main");
      return sha;
    };
    const integration = "orch/task-overrides";
    git("update-ref", `refs/heads/${integration}`, "refs/heads/main");
    const start = commit(integration, "integration.txt");

    const worker = repoDeps();
    worker.deps.config = { ...config, allowedRoots: [] };
    const rpcs: { method: string; params: unknown }[] = [];
    worker.deps.rpc = async <T>(method: string, params: unknown) => {
      rpcs.push({ method, params });
      return (method === "github.createPullRequest" ? { url: "https://github.com/acme/gadget/pull/1", number: 1 } : { token: "tok" }) as T;
    };
    const run = repoRun(
      [
        { kind: "prompt", id: "impl", name: "Implement", prompt: "write hello.txt" },
        { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "impl" },
        { kind: "git_push", id: "push", name: "Push" },
        { kind: "github_pr", id: "pr", name: "PR", titleFrom: "impl", bodyFrom: "impl" },
      ],
      { overrides: { baseBranch: integration, prBase: integration } },
    );
    await runJob(run, worker.deps, new AbortController().signal);
    expect(worker.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    const head = `orch/${run.runId.toLowerCase()}`;
    expect(git("rev-parse", `${head}^`)).toBe(start);
    expect(rpcs.at(-1)).toMatchObject({ method: "github.createPullRequest", params: { repo: "acme/gadget", head, base: integration } });
    expect(ofType(worker.events, "step.input").at(-1)!.payload.fields).toContainEqual({ name: "base", text: integration });

    // The integration branch moves on: the PR branch is rebased onto it and force-pushed, from the run repo alone.
    const moved = commit(integration, "other.txt");
    const resolve = repoDeps();
    resolve.deps.config = { ...config, allowedRoots: [] };
    const rebase = `git -c user.name=t -c user.email=t@t rebase refs/orch/remote/${integration}`;
    const resolveRun = repoRun(
      [
        { kind: "shell", id: "resolve", name: "Rebase", command: rebase },
        { kind: "git_push", id: "push", name: "Push" },
      ],
      { overrides: { baseBranch: head, fetchBranches: [integration], pushBranch: head, forcePush: true } },
    );
    await runJob(resolveRun, resolve.deps, new AbortController().signal);
    expect(resolve.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(git("rev-parse", `${head}^`)).toBe(moved);
    expect(git("show", "--name-only", "--format=", head)).toBe("hello.txt");
  });

  test("an overridden non-force push target accepts a fast-forward", async () => {
    const { deps, sent } = repoDeps();
    const run = repoRun([
      { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
      { kind: "git_commit", id: "first", name: "First", messageFrom: "write" },
      { kind: "git_push", id: "push1", name: "Push first" },
      { kind: "shell", id: "append", name: "Append", command: "echo more >> hello.txt" },
      { kind: "git_commit", id: "second", name: "Second", messageFrom: "write" },
      { kind: "git_push", id: "push2", name: "Push second" },
    ], { overrides: { pushBranch: "topic" } });
    const base = sh(root, "git", "--git-dir", gadget, "rev-parse", "refs/heads/main");
    sh(root, "git", "--git-dir", gadget, "update-ref", "refs/heads/topic", base);
    await runJob(run, deps, new AbortController().signal);
    expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(sh(root, "git", "--git-dir", gadget, "rev-list", "--count", "topic", `^${base}`)).toBe("2");
    expect(sh(root, "git", "--git-dir", gadget, "show", "topic:hello.txt")).toBe("hi\nmore");
  });

  test("a continuing resume migrates a legacy run branch in the sandbox before pushing", async () => {
    const steps: FlowDefinitionInput["steps"] = [
      { kind: "prompt", id: "write", name: "Write", prompt: "write hello.txt" },
      { kind: "command", id: "msg", name: "Message", command: "commit-msg" },
      { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg" },
      { kind: "shell", id: "break", name: "Break", command: "exit 1" },
      { kind: "git_push", id: "push", name: "Push" },
    ];
    const first = repoDeps();
    const run = repoRun(steps);
    await runJob(run, first.deps, new AbortController().signal);
    expect(first.sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed" });
    const dir = join(config.dataDir, "worktrees", run.runId);
    const full = `orch/${run.runId.toLowerCase()}`;
    const legacy = `orch/${run.runId.slice(0, 10).toLowerCase()}`;
    const committed = ofType(first.events, "step.finished")[2]!.payload.output!;
    sh(dir, "git", "branch", "-m", full, legacy);

    const sandboxes = new FakeSandboxProvider();
    const second = repoDeps(sandboxes);
    const resume = {
      ...run,
      resume: {
        fromStepIdx: 4,
        prior: [
          { stepId: "write", output: "w" },
          { stepId: "msg", output: "Hello, world" },
          { stepId: "commit", output: committed },
          { stepId: "break", output: "" },
        ],
      },
    };
    await runJob(resume, second.deps, new AbortController().signal);

    expect(second.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
    expect(sandboxes.argvs.some((a) => a[0] === "bash" && a[3] === "orch-branch-migration" && a[4] === legacy && a[5] === full)).toBe(true);
    expect(sh(dir, "git", "rev-parse", "--abbrev-ref", "HEAD")).toBe(full);
    expect(Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${legacy}`], { cwd: dir }).exitCode).not.toBe(0);
    expect(sh(root, "git", "--git-dir", gadget, "rev-parse", `refs/heads/${full}`)).toBe(committed);
    expect(Bun.spawnSync(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${legacy}`], { cwd: gadget }).exitCode).not.toBe(0);
  });

  describe('host "gitea"', () => {
    const GITEA_URL = "https://gitea.test/git";
    const giteaRun = (steps: FlowDefinitionInput["steps"], over: Partial<AssignedRun> = {}, trust: AssignedRun["trust"] = "owner") =>
      assigned({ workspace: { kind: "github_repo", host: "gitea", repo: "acme/gadget" }, steps }, trust, over);
    /** Only the Gitea RPCs answer; `url(access)` is the base URL the server reports. */
    const giteaDeps = (url: (access: string) => string = () => GITEA_URL) => {
      const h = harnessDeps(new FakeSandboxProvider());
      const calls: { method: string; params: unknown }[] = [];
      h.deps.giteaGitUrl = `file://${ghRoot}`;
      h.deps.rpc = async <T>(method: string, params: unknown) => {
        calls.push({ method, params });
        if (method === "gitea.token") return { token: "gitea-secret", url: url((params as GitHubTokenParams).access) } as T;
        if (method === "gitea.createPullRequest") return { url: `${GITEA_URL}/acme/gadget/pulls/3`, number: 3 } as T;
        throw new Error(`unexpected rpc ${method}`);
      };
      return { ...h, calls };
    };
    const steps = (nonce: string): FlowDefinitionInput["steps"] => [
      { kind: "shell", id: "nonce", name: "Nonce", command: `echo ${nonce} > nonce.txt` },
      { kind: "command", id: "msg", name: "Message", command: "commit-msg" },
      { kind: "git_commit", id: "commit", name: "Commit", messageFrom: "msg" },
      { kind: "git_push", id: "push", name: "Push" },
      { kind: "gitea_pr", id: "pr", name: "PR", titleFrom: "msg", bodyFrom: "msg", base: "main", draft: true },
    ];

    test("git_push → gitea_pr goes through the Gitea RPCs only; a step-0 retry replaces the run's own branch", async () => {
      const first = giteaDeps();
      const run = giteaRun(steps("first"));
      await runJob(run, first.deps, new AbortController().signal);
      expect(first.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "succeeded" });
      const branch = `orch/${run.runId.toLowerCase()}`;
      const remote = () => sh(gadget, "git", "rev-parse", `refs/heads/${branch}`);
      const pushed = remote();
      expect(ofType(first.events, "step.finished").at(-1)!.payload.output).toBe(`${GITEA_URL}/acme/gadget/pulls/3`);
      expect(ofType(first.events, "run.pushed").map((e) => e.payload)).toEqual([{ branch, sha: pushed }]);
      const token = { runId: run.runId, repo: "acme/gadget" };
      expect(first.calls).toEqual([
        { method: "gitea.token", params: { ...token, access: "read" } },
        { method: "gitea.token", params: { ...token, access: "write" } },
        {
          method: "gitea.createPullRequest",
          params: { ...token, head: branch, base: "main", title: "Hello, world", body: "Hello, world", draft: true },
        },
      ]);
      expect(JSON.stringify(first.events)).not.toContain("gitea-secret");
      expect(ofType(first.events, "step.input").at(-1)!.payload.fields).toEqual([
        { name: "title", text: "Hello, world" },
        { name: "body", text: "Hello, world" },
        { name: "base", text: "main" },
      ]);

      const second = giteaDeps();
      const retry = giteaRun(steps("second"), { runId: run.runId, resume: { fromStepIdx: 0, prior: [] }, pushedHead: { branch, sha: pushed } });
      await runJob(retry, second.deps, new AbortController().signal);
      expect(second.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
      expect(remote()).not.toBe(pushed);

      // Someone else moved the branch: the lease refuses, as on GitHub.
      const foreign = sh(gadget, "git", "rev-parse", "refs/heads/main");
      sh(gadget, "git", "update-ref", `refs/heads/${branch}`, foreign);
      const third = giteaDeps();
      await runJob({ ...retry, definition: giteaRun(steps("third")).definition }, third.deps, new AbortController().signal);
      expect(third.sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed", error: expect.stringContaining("stale info") });
      expect(remote()).toBe(foreign);
    });

    test("task overrides: starts from the PR branch, rebases onto the fetched base and replaces the PR branch", async () => {
      const git = (...argv: string[]) => sh(root, "git", "--git-dir", gadget, ...argv);
      const base = "orch/task-gitea";
      const head = "orch/gitea-pr";
      const commitOn = (branch: string, file: string) => {
        sh(gadgetWork, "git", "checkout", "-q", "--detach", "main");
        writeFileSync(join(gadgetWork, file), `${file}\n`);
        sh(gadgetWork, "git", "add", ".");
        sh(gadgetWork, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", file);
        sh(gadgetWork, "git", "push", "-q", "--force", gadget, `HEAD:refs/heads/${branch}`);
        sh(gadgetWork, "git", "checkout", "-q", "main");
      };
      commitOn(base, "base.txt");
      commitOn(head, "pr.txt");
      const { deps, sent, calls } = giteaDeps();
      const rebase = `git -c user.name=t -c user.email=t@t rebase refs/orch/remote/${base}`;
      const run = giteaRun(
        [
          { kind: "shell", id: "resolve", name: "Rebase", command: rebase },
          { kind: "git_push", id: "push", name: "Push" },
        ],
        { overrides: { baseBranch: head, fetchBranches: [base], pushBranch: head, forcePush: true } },
      );
      await runJob(run, deps, new AbortController().signal);
      expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
      expect(git("rev-parse", `${head}^`)).toBe(git("rev-parse", base));
      expect(git("show", "--name-only", "--format=", head)).toBe("pr.txt");
      expect(calls.map((c) => c.method)).toEqual(["gitea.token", "gitea.token"]);
    });

    test("git_push refuses a Gitea URL other than the one the run cloned from", async () => {
      const { deps, sent, events } = giteaDeps((access) => (access === "read" ? GITEA_URL : "https://other.test"));
      const run = giteaRun([{ kind: "git_push", id: "push", name: "Push" }]);
      await runJob(run, deps, new AbortController().signal);
      expect(sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed", error: expect.stringContaining("retry from the first step") });
      expect(ofType(events, "run.pushed")).toEqual([]);
      expect(sh(gadget, "git", "for-each-ref", `refs/heads/orch/${run.runId.toLowerCase()}`)).toBe("");
    });

    test("untrusted runs are rejected before any token is requested", async () => {
      const { deps, sent, calls } = giteaDeps();
      deps.config = { ...config, acceptUntrusted: true };
      const run = giteaRun([{ kind: "prompt", id: "p", name: "P", prompt: "x" }], {}, "untrusted");
      await runJob(run, deps, new AbortController().signal);
      expect(sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: "Untrusted runs cannot use a github_repo workspace" }]);
      expect(calls).toEqual([]);
    });
  });
});
