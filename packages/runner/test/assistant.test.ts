import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type AssignedRun,
  type AssistantInboxItem,
  RunDefinition,
  type RunEventDraft,
  type RunnerMessage,
  SessionUpdate,
} from "@orch/protocol";
import { ulid } from "ulid";
import { type RunnerConfig, runnerTag } from "../src/config";
import { renderAssistantInbox, RunInbox } from "../src/inbox-loop";
import { type JobDeps, JobManager, JobModels, runJob } from "../src/job";
import { Library } from "../src/library";
import { type McpOutputServer, startMcpServer } from "../src/mcp-output";
import { DEFAULT_SANDBOX_RESOURCES } from "../src/resources";
import { type CreateSandbox, type Sandbox, SandboxLeftError, type SandboxProvider, sinkToWritable } from "../src/sandbox/types";
import { removeEmptyWorkspace, sweepEmptyWorkspaces } from "../src/workspace";

const FAKE_AGENT = join(import.meta.dir, "fixtures", "fake-agent.ts");
const MCP_PORT = 7837;

/** The whole startup sweep, deletions included. */
const sweep = async (...args: Parameters<typeof sweepEmptyWorkspaces>) => (await sweepEmptyWorkspaces(...args)).done;

let root: string;
let config: RunnerConfig;
let mcp: McpOutputServer;

/** The ACP agent runs on the host in the sandbox's cwd. */
class FakeSandboxProvider implements SandboxProvider {
  readonly id = "docker" as const;
  readonly sandboxHost = "host.docker.internal";
  specs: CreateSandbox[] = [];
  /** Content of the working directory when the agent started. */
  found: string[][] = [];
  destroyed = 0;
  /** What `destroy` reports: whether the sandbox is gone. */
  removal = async () => true;
  /** Thrown by `create`. */
  createError: Error | null = null;
  /** Called when the config files are rewritten, as a model switch does. */
  onWrite = () => {};
  reap = async () => true;

  async create(spec: CreateSandbox): Promise<Sandbox> {
    this.specs.push(spec);
    if (this.createError) throw this.createError;
    return {
      exec: (argv, cwd) => {
        if (argv[0] !== "sh") this.found.push(readdirSync(cwd));
        const proc = Bun.spawn(argv[0] === "sh" ? ["true"] : ["bun", FAKE_AGENT], { cwd, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        return { stdin: sinkToWritable(proc.stdin), stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
      },
      writeFiles: async () => this.onWrite(),
      destroy: async () => {
        this.destroyed++;
        return this.removal();
      },
    };
  }
}

const DEFINITION = {
  name: "Assistant",
  workspace: { kind: "empty" },
  harness: { id: "omp", model: "anthropic/claude-sonnet-4-5" },
  steps: [{ kind: "prompt", id: "assistant", name: "Assistant", prompt: "You are the assistant.", timeoutSec: 0 }],
};
const TOOL = { name: "list_flows", description: "List the flows", inputSchema: { type: "object" as const, properties: { after: { type: "string" } }, additionalProperties: false } };

function assigned(over: Partial<AssignedRun> = {}, definition: Record<string, unknown> = {}): AssignedRun {
  return {
    runId: ulid(),
    trust: "owner",
    definition: RunDefinition.parse({ ...DEFINITION, ...definition }),
    inputs: {},
    assistant: { conversationId: "c1", brief: "The brief.", tools: [TOOL] },
    ...over,
  };
}

const item = (seq: number, text: string, kind: AssistantInboxItem["kind"] = "user"): AssistantInboxItem => ({ seq, kind, text });

function setup(idleMs = 200) {
  const events: RunEventDraft[] = [];
  const sent: RunnerMessage[] = [];
  const rpcs: { method: string; params: unknown; timeoutMs?: number }[] = [];
  const sandboxes = new FakeSandboxProvider();
  const deps: JobDeps = {
    config,
    library: new Library([], []),
    gateway: { token: "gw-token", listGatewayProviders: async (f) => f, listGatewayModels: async (f) => f, stop: async () => {} },
    mcp,
    sandboxes,
    emit: (draft) => events.push(draft),
    flushEvents: () => {},
    seedOutbox: () => {},
    send: (msg) => sent.push(msg),
    rpc: async <T>(method: string, params: unknown, timeoutMs?: number) => {
      rpcs.push({ method, params, timeoutMs });
      return { text: "two flows" } as T;
    },
    inboxIdleMs: idleMs,
    assistantInbox: new RunInbox<AssistantInboxItem>(),
  };
  const of = <T extends RunEventDraft["type"]>(type: T) => events.filter((e): e is Extract<RunEventDraft, { type: T }> => e.type === type);
  const transcript = () =>
    of("acp.update")
      .map((e) => SessionUpdate.parse(e.payload.update))
      .flatMap(({ sessionUpdate, content }) =>
        sessionUpdate === "agent_message_chunk" && content !== null && typeof content === "object" && "text" in content ? [String(content.text)] : [],
      )
      .join("");
  /** Calls `fn` once, when the agent streams the text `chunk`. */
  const onText = (chunk: string, fn: () => void) => {
    let done = false;
    deps.emit = (draft) => {
      events.push(draft);
      if (done || draft.type !== "acp.update" || !JSON.stringify(draft.payload).includes(chunk)) return;
      done = true;
      fn();
    };
  };
  return { deps, events, sent, rpcs, sandboxes, of, transcript, onText, inbox: deps.assistantInbox! };
}

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "assistant-")));
  config = {
    serverUrl: "ws://127.0.0.1:1/runner/ws",
    token: "t",
    runnerId: "test-runner",
    labels: [],
    maxConcurrentJobs: 1,
    maxManagers: 1,
    maxAssistants: 2,
    allowedRoots: [],
    acceptUntrusted: false,
    dataDir: join(root, "data"),
    skillDirs: [],
    commandDirs: [],
    ports: { mcp: MCP_PORT, broker: 7803, gateway: 7804 },
    hostBind: "127.0.0.1",
    git: {},
    sandbox: { provider: "docker", resources: DEFAULT_SANDBOX_RESOURCES },
  };
  mcp = await startMcpServer(config, "host.docker.internal");
});

afterAll(async () => {
  await mcp.stop();
  rmSync(root, { recursive: true, force: true });
});

describe("assistant run", () => {
  test("works in an empty mounted directory with the manager resources, and leaves nothing behind", async () => {
    const s = setup();
    s.inbox.push([item(1, "write notes.txt echo")]);
    const run = assigned();
    await runJob(run, s.deps, new AbortController().signal);

    expect(s.sent).toEqual([
      { t: "job.accepted", runId: run.runId },
      { t: "job.finished", runId: run.runId, status: "succeeded" },
    ]);
    const dir = join(config.dataDir, "runs", run.runId, `workspace-${runnerTag(config.runnerId)}`);
    const [spec] = s.sandboxes.specs;
    expect(spec!.mounts).toContainEqual({ hostPath: dir, containerPath: dir, readonly: false });
    // Nothing else of the run dir but the session files, and no repository.
    expect(spec!.mounts.filter((m) => m.hostPath.startsWith(config.dataDir)).map((m) => m.hostPath).toSorted()).toEqual([join(config.dataDir, "runs", run.runId, "sessions"), dir]);
    expect(spec).toMatchObject({ network: { mode: "gateway_only", allow: [] }, cpus: 0.5, memoryMb: 1024 });
    expect(s.sandboxes.found).toEqual([[]]);
    expect(s.sandboxes.destroyed).toBe(1);
    expect(existsSync(join(config.dataDir, "runs", run.runId))).toBe(false);

    expect(s.transcript()).toContain("You are the assistant.\n\nThe brief.\n\nwrite notes.txt echo");
    expect(s.of("manager.consumed").map((e) => e.payload.upToSeq)).toEqual([1]);
    expect(s.of("step.finished").map((e) => [e.stepId, e.payload.status])).toEqual([["assistant", "succeeded"]]);
  });

  test("offers exactly the server's tools, and forwards a call", async () => {
    const s = setup();
    s.inbox.push([item(1, 'probe then tool list_flows {"after":"x"}')]);
    const run = assigned();
    await runJob(run, s.deps, new AbortController().signal);
    const listed = /probe: (\{.*\})\n/.exec(s.transcript())![1]!;
    expect(JSON.parse(listed)).toEqual({ tools: [TOOL] });
    expect(s.rpcs).toEqual([{ method: "assistant.tool", params: { runId: run.runId, name: "list_flows", args: { after: "x" } }, timeoutMs: expect.any(Number) }]);
    expect(s.rpcs[0]!.timeoutMs).toBeGreaterThan(5 * 60_000);
    expect(s.transcript()).toContain("\ntool: two flows");
  });

  test("a refused call is a tool error the agent reads", async () => {
    const s = setup();
    s.deps.rpc = () => Promise.reject(new Error("forbidden"));
    s.inbox.push([item(1, "tool list_flows {}")]);
    await runJob(assigned(), s.deps, new AbortController().signal);
    expect(s.transcript()).toContain("\ntool: error: forbidden");
  });

  test("takes no turn without a message", async () => {
    const s = setup(20);
    await runJob(assigned(), s.deps, new AbortController().signal);
    expect(s.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(s.of("acp.update")).toEqual([]);
    expect(s.of("manager.consumed")).toEqual([]);
  });

  test("stop ends the turn; what the user wrote is context for the next one, with outcomes of actions, in the same session", async () => {
    const s = setup();
    s.inbox.push([item(1, "be slow")]);
    s.onText("Counting", () => {
      s.inbox.push([item(2, "outcome echo show-history", "event"), item(3, "unread"), item(4, "later echo")]);
      s.inbox.stop({ stopId: "s1", upToSeq: 3 }, (i) => i.kind === "user");
    });
    await runJob(assigned(), s.deps, new AbortController().signal);
    expect(s.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(s.of("manager.reply").map((e) => e.payload.text)[0]).toBe("Counting");
    expect(s.of("manager.consumed").map((e) => e.payload.upToSeq)).toEqual([1, 4]);
    expect(s.transcript()).toContain("<stopped_message>unread</stopped_message>\n\noutcome echo show-history\n\nlater echo");
    // The agent got the message of the stopped turn already.
    expect(s.transcript()).not.toContain("<stopped_message>be slow");
    // The same agent session went on.
    expect(s.transcript()).toContain("history: 1");
  });

  test("a stop with nothing after it starts no turn", async () => {
    const s = setup(50);
    s.inbox.push([item(1, "be slow")]);
    s.onText("Counting", () => {
      s.inbox.push([item(2, "unread echo")]);
      s.inbox.stop({ stopId: "s1", upToSeq: 2 }, (i) => i.kind === "user");
    });
    await runJob(assigned(), s.deps, new AbortController().signal);
    expect(s.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    // Not acked either: the next run has it in its history.
    expect(s.of("manager.consumed").map((e) => e.payload.upToSeq)).toEqual([1]);
    expect(s.transcript()).not.toContain("unread");

    const before = setup(50);
    before.inbox.push([item(1, "unread echo")]);
    before.inbox.stop({ stopId: "s1", upToSeq: 1 }, (i) => i.kind === "user");
    await runJob(assigned(), before.deps, new AbortController().signal);
    expect(before.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(before.of("acp.update")).toEqual([]);
    expect(before.of("manager.consumed")).toEqual([]);
  });

  test("a stop before the first prompt goes out: outcomes, the system prompt and the stopped message go into the next turn", async () => {
    const s = setup();
    const run = assigned();
    const models = new JobModels(run.definition.harness);
    // The switch is still to be applied when the first turn starts, and the stop comes while it is.
    s.inbox.push([item(1, "unread"), item(2, "outcome echo", "event")]);
    const emit = s.deps.emit;
    s.deps.emit = (draft) => {
      emit(draft);
      if (draft.type === "step.started") models.state.current = { model: "anthropic/claude-opus-4-1", smolModel: DEFINITION.harness.model };
    };
    s.sandboxes.onWrite = () => s.inbox.stop({ stopId: "s1", upToSeq: 2 }, (i) => i.kind === "user");
    await runJob(run, s.deps, new AbortController().signal, undefined, models);
    expect(s.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    expect(s.of("manager.consumed").map((e) => e.payload.upToSeq)).toEqual([2]);
    const prompt = "You are the assistant.\n\nThe brief.\n\n<stopped_message>unread</stopped_message>\n\noutcome echo";
    expect(s.of("step.input").map((e) => e.payload.fields)).toEqual([[{ name: "prompt", text: prompt }]]);
    expect(s.transcript()).toContain(prompt);
  });

  test("an agent that ignores a stop is torn down: the run ends, and the next message needs a new one", async () => {
    const s = setup(60_000);
    s.deps.cancelGraceMs = 20;
    s.inbox.push([item(1, "be slow stubborn")]);
    s.onText("Counting", () => s.inbox.stop({ stopId: "s1", upToSeq: 1 }, (i) => i.kind === "user"));
    await runJob(assigned(), s.deps, new AbortController().signal);
    expect(s.sent.at(-1)).toMatchObject({ t: "job.finished", status: "succeeded" });
    // What it had written stays in the chat.
    expect(s.events.filter((e) => e.type === "manager.reply" || e.type === "manager.consumed").map((e) => e.payload)).toEqual([{ text: "Counting" }, { upToSeq: 1 }]);
    expect(s.sandboxes.destroyed).toBeGreaterThan(0);
  });

  test("cancel ends the run without acking the message", async () => {
    const s = setup();
    const abort = new AbortController();
    s.inbox.push([item(1, "be slow")]);
    s.onText("Counting", () => abort.abort());
    const run = assigned();
    await runJob(run, s.deps, abort.signal);
    expect(s.sent.at(-1)).toEqual({ t: "job.finished", runId: run.runId, status: "cancelled" });
    expect(s.of("manager.consumed")).toEqual([]);
    expect(existsSync(join(config.dataDir, "runs", run.runId))).toBe(false);
  });
});

describe("a sandbox that could not be removed", () => {
  const cases: [string, (s: FakeSandboxProvider) => void, string][] = [
    ["destroy reports it", (s) => (s.removal = async () => false), "succeeded"],
    ["destroy throws", (s) => (s.removal = () => Promise.reject(new Error("no docker"))), "succeeded"],
    ["create left it behind", (s) => (s.createError = new SandboxLeftError(new Error("not ready"))), "failed"],
  ];
  test.each(cases)("%s: the workspace stays untouched until a later sweep", async (_name, fail, status) => {
    const s = setup(20);
    fail(s.sandboxes);
    const run = assigned();
    await runJob(run, s.deps, new AbortController().signal);
    expect(s.sent.at(-1)).toMatchObject({ t: "job.finished", status });
    const runs = join(config.dataDir, "runs");
    expect(existsSync(join(runs, run.runId, `workspace-${runnerTag(config.runnerId)}`))).toBe(true);
    await sweep(config);
    expect(readdirSync(runs).filter((name) => name.includes(run.runId))).toEqual([]);
  });

  test("a create that failed and cleaned up leaves no workspace", async () => {
    const s = setup(20);
    s.sandboxes.createError = new Error("no image");
    const run = assigned();
    await runJob(run, s.deps, new AbortController().signal);
    expect(s.sent.at(-1)).toMatchObject({ t: "job.finished", status: "failed", error: "no image" });
    expect(existsSync(join(config.dataDir, "runs", run.runId))).toBe(false);
  });
});

describe("RunInbox.stop", () => {
  const isUser = (i: AssistantInboxItem) => i.kind === "user";

  test("a message that arrives after its stop is context too, once, and wakes nobody", async () => {
    const inbox = new RunInbox<AssistantInboxItem>();
    inbox.stop({ stopId: "a", upToSeq: 1, ackedSeq: 0 }, isUser);
    inbox.push([item(1, "one")]);
    await inbox.wait(new AbortController().signal, 5);
    expect(inbox.drain()).toEqual([]);
    inbox.push([item(1, "one"), item(2, "two")]);
    expect(renderAssistantInbox(inbox.drain())).toBe("<stopped_message>one</stopped_message>\n\ntwo");
    inbox.push([item(1, "one"), item(2, "two")]);
    expect(inbox.drain()).toEqual([]);
  });

  /** Starts a turn over what is queued; `ended` tells whether a stop aborted it. */
  const turn = (inbox: RunInbox<AssistantInboxItem>) => {
    const done = Promise.withResolvers<void>();
    let signal!: AbortSignal;
    const run = inbox.stoppable(inbox.drain(), (stop) => {
      signal = stop;
      return done.promise;
    });
    return { ended: () => signal.aborted, finish: async (upToSeq: number) => (done.resolve(), await run, inbox.ack(upToSeq)) };
  };

  test("a repeated stop does not end a later turn, a new one with the same upToSeq does", async () => {
    const inbox = new RunInbox<AssistantInboxItem>();
    inbox.push([item(1, "one")]);
    const first = turn(inbox);
    inbox.push([item(2, "outcome", "event")]);
    inbox.stop({ stopId: "a", upToSeq: 2 }, isUser);
    expect(first.ended()).toBe(true);
    await first.finish(1);
    // The outcome is within upToSeq, but its turn began after the stop.
    const second = turn(inbox);
    inbox.stop({ stopId: "a", upToSeq: 2, ackedSeq: 0 }, isUser);
    expect(second.ended()).toBe(false);
    inbox.stop({ stopId: "b", upToSeq: 2 }, isUser);
    expect(second.ended()).toBe(true);
  });

  test("a stop that arrives only with the repeat ends the stopped turn, or a turn about stopped messages, no other", async () => {
    const repeat = { stopId: "a", upToSeq: 2, ackedSeq: 0 };
    const start = (second: AssistantInboxItem) => {
      const inbox = new RunInbox<AssistantInboxItem>();
      inbox.push([item(1, "one")]);
      const first = turn(inbox);
      inbox.push([second]);
      return { inbox, first };
    };
    const running = start(item(2, "two"));
    running.inbox.stop(repeat, isUser);
    expect(running.first.ended()).toBe(true);
    expect(running.inbox.drain()).toEqual([]);

    for (const [second, ends] of [[item(2, "two"), true], [item(2, "outcome", "event"), false]] as const) {
      const { inbox, first } = start(second);
      await first.finish(1);
      const later = turn(inbox);
      inbox.stop(repeat, isUser);
      expect(later.ended()).toBe(ends);
    }
  });
});

describe("runner checks", () => {
  const { assistant: _, ...plain } = assigned();
  const manager = { taskId: "t", context: { taskId: "t", title: "T", brief: "B" } };
  const step = DEFINITION.steps[0]!;
  const cases: [string, AssignedRun, string][] = [
    ["a plain run", plain, "Only assistant runs"],
    ["a manager run", { ...plain, manager }, "Only assistant runs"],
    ["an untrusted run", assigned({ trust: "untrusted" }), "untrusted"],
    ["a manager with an assistant's context", assigned({ manager }), "no task"],
    ["overrides", assigned({ overrides: { baseBranch: "main" } }), "no task, overrides"],
    ["a resume", assigned({ resume: { fromStepIdx: 0, prior: [] } }), "resume"],
    ["a repository", assigned({}, { workspace: { kind: "github_repo", repo: "acme/app", access: "ro" } }), "empty workspace"],
    ["open network", assigned({}, { sandbox: { network: { mode: "open" } } }), "gateway_only"],
    ["an allowlist", assigned({}, { sandbox: { network: { mode: "allowlist", allow: ["example.com"] } } }), "gateway_only"],
    ["approval ask", assigned({}, { approval: "ask" }), "approval"],
    ["another step", assigned({}, { steps: [{ ...step, id: "other" }] }), "exactly one prompt step"],
    ["two steps", assigned({}, { steps: [step, { ...step, id: "other" }] }), "exactly one prompt step"],
    ["an action step", assigned({}, { steps: [{ id: "assistant", name: "x", kind: "git_push" }] }), "Invalid flow"],
  ];
  test.each(cases)("%s is refused before anything starts", async (_name, run, reason) => {
    const s = setup();
    await runJob(run, s.deps, new AbortController().signal);
    expect(s.sent).toEqual([{ t: "job.rejected", runId: run.runId, reason: expect.stringMatching(new RegExp(`${reason}|does not accept untrusted`)) }]);
    expect(s.sandboxes.specs).toEqual([]);
  });
});

test("assistants have slots of their own, and early items reach the run", async () => {
  const s = setup(60_000);
  const remote = join(root, "gh", "acme", "app.git");
  const git = (...args: string[]) => expect(Bun.spawnSync(["git", ...args]).exitCode).toBe(0);
  git("init", "-q", "--bare", "-b", "main", remote);
  s.deps.githubGitUrl = `file://${join(root, "gh")}`;
  const jobs = new JobManager(s.deps);
  try {
    const worker = (): AssignedRun => ({
      runId: ulid(),
      trust: "owner",
      definition: RunDefinition.parse({ ...DEFINITION, workspace: { kind: "github_repo", repo: "acme/app" }, steps: [{ kind: "intervention", id: "gate", name: "Gate", timeoutSec: 0 }] }),
      inputs: {},
    });
    const [w1, w2, a1, a2, a3] = [worker(), worker(), assigned(), assigned(), assigned()];
    jobs.deliverAssistantInbox(a1.runId, [item(1, "early")]);
    const replied = Promise.withResolvers<void>();
    s.deps.emit = (draft) => {
      if (draft.type === "manager.consumed" && draft.runId === a1.runId) replied.resolve();
    };
    for (const run of [w1, a1, a2, w2, a3]) jobs.assign(run);
    expect(s.sent.filter((m) => m.t === "job.rejected")).toEqual([w2, a3].map((r) => ({ t: "job.rejected", runId: r.runId, reason: "Runner at capacity", retryable: true })));
    await replied.promise;
  } finally {
    await jobs.shutdown();
  }
});

test("JobManager.stopReply ends the reply of its run; queued user messages are context for the outcome's turn", async () => {
  const s = setup(60_000);
  const jobs = new JobManager(s.deps);
  const run = assigned();
  const second = Promise.withResolvers<void>();
  s.onText("Counting", () => {
    jobs.deliverAssistantInbox(run.runId, [item(2, "unread"), item(3, "outcome echo", "event")]);
    jobs.stopReply("another-run", { stopId: "s1", upToSeq: 3 });
    jobs.stopReply(run.runId, { stopId: "s1", upToSeq: 3 });
  });
  const { emit } = s.deps;
  s.deps.emit = (draft) => {
    emit(draft);
    if (draft.type === "manager.consumed" && draft.payload.upToSeq === 3) second.resolve();
  };
  try {
    jobs.assign(run);
    jobs.deliverAssistantInbox(run.runId, [item(1, "be slow")]);
    await second.promise;
    expect(s.of("manager.consumed").map((e) => e.payload.upToSeq)).toEqual([1, 3]);
    expect(s.transcript()).toContain("<stopped_message>unread</stopped_message>\n\noutcome echo");
  } finally {
    await jobs.shutdown();
  }
});

test("directories the agent left without write permission are removed too, and nothing a symlink points to is touched", async () => {
  const own = { dataDir: join(root, "locked"), runnerId: "r1" };
  const runs = join(own.dataDir, "runs");
  const outside = join(root, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "x");
  chmodSync(outside, 0o555);
  const lock = (dir: string) => {
    const inner = join(dir, "mod", "inner");
    mkdirSync(join(inner, "hidden"), { recursive: true });
    writeFileSync(join(inner, "file"), "");
    writeFileSync(join(inner, "hidden", "file"), "");
    symlinkSync(outside, join(inner, "link"));
    chmodSync(join(inner, "hidden"), 0);
    chmodSync(inner, 0o555);
    chmodSync(join(dir, "mod"), 0o555);
  };
  const workspace = `workspace-${runnerTag("r1")}`;
  try {
    lock(join(runs, "a", workspace));
    await removeEmptyWorkspace(own, "a");
    expect(readdirSync(runs)).toEqual([]);

    lock(join(runs, "b", workspace));
    // Left by a removal that failed.
    lock(join(runs, `.removed-${runnerTag("r1")}-c`, workspace));
    await sweep(own);
    expect(readdirSync(runs)).toEqual([]);

    expect(statSync(outside).mode & 0o777).toBe(0o555);
    expect(readdirSync(outside)).toEqual(["keep"]);
  } finally {
    chmodSync(outside, 0o755);
  }
});

test("a deep tree and a locked directory whose name is not UTF-8 are removed", async () => {
  const own = { dataDir: join(root, "odd"), runnerId: "r1" };
  const runs = join(own.dataDir, "runs");
  const workspace = join(runs, "a", `workspace-${runnerTag("r1")}`);
  mkdirSync(workspace, { recursive: true });
  // Relative steps, as an agent would do it: the whole path is longer than a system call takes.
  const script = `import os
os.mkdir(b"\\xff\\xfe")
open(b"\\xff\\xfe/file", "w").close()
os.chmod(b"\\xff\\xfe", 0o500)
for _ in range(3000):
    os.mkdir("d")
    os.chdir("d")`;
  expect(Bun.spawnSync(["python3", "-c", script], { cwd: workspace }).exitCode).toBe(0);
  // Far more than it takes, far less than Bun's own recursive `rm` needs for this depth.
  await removeEmptyWorkspace(own, "a", { limitMs: 20_000 });
  expect(readdirSync(runs)).toEqual([]);
}, 30_000);

test("a hanging deletion holds up neither the start nor a new run, and ends at its limit", async () => {
  const own = { dataDir: join(root, "hanging"), runnerId: "r1" };
  const runs = join(own.dataDir, "runs");
  const workspace = `workspace-${runnerTag("r1")}`;
  const rm = join(root, "hanging-rm");
  writeFileSync(rm, "#!/bin/sh\nexec sleep 60\n");
  chmodSync(rm, 0o755);
  mkdirSync(join(runs, "old", workspace), { recursive: true });

  const { done } = await sweepEmptyWorkspaces(own, { rm, limitMs: 300 });
  expect(await Promise.race([done.then(() => "deleted"), Promise.resolve("listed")])).toBe("listed");
  // Assigned once the runner is connected, while the sweep still runs.
  mkdirSync(join(runs, "new", workspace), { recursive: true });
  await done;
  expect(existsSync(join(runs, "new", workspace))).toBe(true);

  // What the limit left is found by the next start.
  rmSync(join(runs, "new"), { recursive: true });
  expect(readdirSync(runs)).toHaveLength(1);
  await sweep(own);
  expect(readdirSync(runs)).toEqual([]);
});

test("the startup sweep removes only what this runner's assistant runs left", async () => {
  const dataDir = join(root, "sweep");
  const runs = join(dataDir, "runs");
  const [own, other] = [runnerTag("r1"), runnerTag("r1-b")];
  await sweep({ dataDir, runnerId: "r1" }); // no runs dir yet
  mkdirSync(join(runs, "a", `workspace-${own}`), { recursive: true });
  writeFileSync(join(runs, "a", `workspace-${own}`, "x"), "");
  mkdirSync(join(runs, "b", "sessions"), { recursive: true });
  // A deletion the runner died in: its workspace is gone already.
  mkdirSync(join(runs, `.removed-${own}-c`, "sessions"), { recursive: true });
  // Another runner on the same volume: a live chat, and a deletion that may go on.
  mkdirSync(join(runs, "d", `workspace-${other}`), { recursive: true });
  mkdirSync(join(runs, `.removed-${other}-e`, "sessions"), { recursive: true });
  await sweep({ dataDir, runnerId: "r1" });
  expect(readdirSync(runs).toSorted()).toEqual([`.removed-${other}-e`, "b", "d"]);
  expect(readdirSync(join(runs, "d"))).toEqual([`workspace-${other}`]);
  await sweep({ dataDir, runnerId: "r1-b" });
  expect(readdirSync(runs)).toEqual(["b"]);
});
