import { constants } from "node:fs";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import {
  type AgentStep,
  type AssignedRun,
  type CreatePullRequestParams,
  type CreatePullRequestResult,
  type CreateCommentParams,
  type CreateCommentResult,
  ElicitationAction,
  type GitHubTokenParams,
  type GitHubTokenResult,
  type GiteaTokenParams,
  type GiteaTokenResult,
  InterventionAction,
  type ConditionStep,
  branchBlocks,
  conditionBranches,
  conditionHolds,
  type RunEventDraft,
  type SessionUpdate,
  type RunnerMessage,
  REPO_RE,
  renderShellCommand,
  type Step,
  type TemplateContext,
  RUN_NAME_MAX,
  UNTRUSTED_PREAMBLE,
  isActionStep,
  isAgentStep,
  isTruthyValue,
  type LoopStep,
  loopRanges,
  ORCH_BRANCH_PREFIX,
  hasBranchOverrides,
  renderTemplate,
  resolveRef,
  stepInputField,
  type StepInputName,
  TemplateError,
  TRUNCATED_MARK,
  unwrapUntrustedText,
  type StructuredOutput,
  validateRunDefinition,
  type HarnessModels,
  type ManagerToolCall,
  type AssistantInboxItem,
  type AssistantToolResult,
  ASSISTANT_STEP_ID,
  type TaskMessage,
  harnessModelErrors,
  type JobSetModelsResult,
  type ModelEntry,
  type GitSnapshotStep,
  type SnapshotOutput,
  snapshotDiffPath,
  SNAPSHOT_FILES_LIMIT,
} from "@orch/protocol";
import { ulid } from "ulid";
import { AcpHarness } from "./acp-session";
import type { RunnerConfig } from "./config";
import type { RunnerRpcMethod } from "./connection";
import type { Gateway } from "./gateway";
import { commitAll, commitIdentity, diffTrees, PUSH_BUNDLE_FILE, pushBranch, pushBundle, snapshotStore, snapshotTree, treeExists } from "./git";
import { harnessRoleModels, harnesses } from "./harness/omp";
import { modelProvider } from "./harness/types";
import type { Library } from "./library";
import type { McpOutputServer, McpRunSink } from "./mcp-output";
import { INBOX_IDLE_MS, type InboxLoopHost, type InboxStop, renderAssistantInbox, renderInbox, RunInbox, runInboxLoop } from "./inbox-loop";
import { HarnessModelState, sameModels } from "./model-switch";
import { OmpJsonTranslator } from "./omp-json";
import { hostUrl } from "./sandbox/files";
import { type Mount, type Sandbox, SandboxLeftError, type SandboxProcess, type SandboxProvider } from "./sandbox/types";
import { SubagentTail } from "./subagent-tail";
import { ToolUpdateCompactor } from "./tool-updates";
import {
  checkoutDir,
  forcePushLease,
  giteaBaseUrl,
  GITHUB_GIT_URL,
  type PreparedWorkspace,
  ownBranchPushLease,
  prepareWorkspace,
  removeEmptyWorkspace,
  recordPushedBranch,
  resolveWorkspacePath,
} from "./workspace";

export interface JobDeps {
  config: RunnerConfig;
  library: Library;
  gateway: Gateway;
  mcp: McpOutputServer;
  /** DockerSandboxProvider or KubernetesSandboxProvider in prod, FakeSandbox in tests. */
  sandboxes: SandboxProvider;
  /** Outbox for seq continuation on resume (`seed`); emits go through `emit`. */
  seedOutbox(runId: string, seqFrom: number): void;
  /** → outbox.append */
  emit(draft: RunEventDraft): void;
  /**
   * → outbox.flush: sends the queued events now. Called right before `job.finished`, which bypasses the outbox:
   * otherwise the end could reach the server up to a flush interval ahead of the run's last events, and a
   * manager's final `manager.consumed` arriving after its end would let a new manager redo the acked batch.
   */
  flushEvents(): void;
  /** job.accepted / job.rejected / job.finished */
  send(msg: RunnerMessage): void;
  rpc<T>(method: RunnerRpcMethod, params: unknown, timeoutMs?: number): Promise<T>;
  /** Git origin for clones, fetches and pushes; defaults to `GITHUB_GIT_URL` (tests use a local `file://` dir). */
  githubGitUrl?: string;
  /**
   * Tests only: a local git origin used in place of the Gitea URL of `gitea.token`. The URL itself still goes through
   * `giteaBaseUrl`, so nothing the server sends can select a `file://` origin.
   */
  giteaGitUrl?: string;
  /** Budget for the agent-naming call; defaults to `NAME_TIMEOUT_MS` (tests shorten it). */
  nameTimeoutMs?: number;
  /** Time an agent has to end its turn after a cancel or stop; defaults to `CANCEL_GRACE_MS` (tests shorten it). */
  cancelGraceMs?: number;
  /** Manager and assistant runs: idle exit timeout; defaults to `INBOX_IDLE_MS` (tests shorten it). */
  inboxIdleMs?: number;
  /**
   * Manager runs: the run's inbox, shared with `JobManager.deliverInbox` so items delivered before the
   * loop starts are buffered. Absent (e.g. direct `runJob` calls): the loop starts with an empty one.
   */
  inbox?: RunInbox<TaskMessage>;
  /** The same for assistant runs (`JobManager.deliverAssistantInbox`, `stopReply`). */
  assistantInbox?: RunInbox<AssistantInboxItem>;
}

/** Time a user has to answer a permission or elicitation request. */
const ANSWER_TIMEOUT_MS = 30 * 60_000;
/** Grace period between asking the agent to stop and tearing the sandbox down. */
const CANCEL_GRACE_MS = 10_000;
/** Cap for the stored (and template-referenced) stdout of a `shell` step. */
const SHELL_OUTPUT_LIMIT = 1_000_000;
/** Tree sha of the workspace when the run began, the `since: "start"` base of `git_snapshot` steps (in the run dir). */
const SNAPSHOT_START_FILE = "snapshot-start";
/** Character budget of the paths a `git_snapshot` step lists in `structured.files` (with `SNAPSHOT_FILES_LIMIT`). */
const SNAPSHOT_FILES_CHARS = 64_000;
/** Most bytes of patch a `git_snapshot` step writes to its diff file; the rest is cut with a marker. */
const SNAPSHOT_DIFF_MAX_BYTES = 10 * 1024 * 1024;

/** `{type, payload}` of every run event, correlated (distributes over the event union). */
type EventBody = RunEventDraft extends infer E ? (E extends { type: infer T; payload: infer P } ? { type: T; payload: P } : never) : never;

type StepOutcome = {
  status: "succeeded" | "failed" | "cancelled";
  output?: string;
  structured?: unknown;
  error?: string;
};

/** `choice`: the id picked on a gate with choices (with `continue`). */
type InterventionAnswer = { action: InterventionAction; session?: string; text?: string; choice?: string };

/** Id of the shared ACP session in an intervention's session list. */
const AGENT_SESSION = "agent";

/** A session an intervention can chat with; `resume` is the `omp -p` session id of slash sessions. */
interface ChatSession {
  label: string;
  /** Latest result: the last non-empty reply of the session. */
  output: string;
  /** Cap for one chat turn: the timeout of the step that last used the session; `0` or `undefined` = no cap. */
  timeoutSec: number | undefined;
  resume?: string;
}

/** Per succeeded step: the chat sessions as they were right after it (in the run dir, so it outlives attempts). */
const CHAT_SESSIONS_FILE = "chat-sessions.json";
type ChatSnapshots = Record<string, Record<string, ChatSession>>;

async function readChatSnapshots(runDir: string): Promise<ChatSnapshots> {
  try {
    return JSON.parse(await readFile(join(runDir, CHAT_SESSIONS_FILE), "utf8")) as ChatSnapshots;
  } catch {
    // First attempt here (e.g. a PR checkout retried on another runner): no sessions to restore.
    return {};
  }
}

type Answer = { optionId: string | null } | { action: ElicitationAction; content?: Record<string, unknown> } | InterventionAnswer;

/** Pending permission / elicitation / intervention requests of one run, answered by server messages. */
export class PendingRequests {
  private readonly waiters = new Map<string, (answer: Answer | null) => void>();

  /**
   * Resolves with the answer, or null on timeout / cancellation. A `undefined` timeout waits
   * indefinitely (intervention gates without a cap); permission/elicitation answers pass
   * `ANSWER_TIMEOUT_MS` (30 min). Not a default parameter: an explicit `undefined` must mean
   * "wait forever", not fall back to the 30 min cap.
   */
  wait(requestId: string, timeoutMs: number | undefined): Promise<Answer | null> {
    const { promise, resolve } = Promise.withResolvers<Answer | null>();
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => this.settle(requestId, null), timeoutMs);
    this.waiters.set(requestId, (answer) => {
      clearTimeout(timer);
      resolve(answer);
    });
    return promise;
  }

  settle(requestId: string, answer: Answer | null): void {
    const waiter = this.waiters.get(requestId);
    this.waiters.delete(requestId);
    waiter?.(answer);
  }

  cancelAll(): void {
    for (const id of [...this.waiters.keys()]) this.settle(id, null);
  }
}

/**
 * A job's harness models: `set` (a `job.setModels` RPC) records the wanted models and, once `runJob` bound
 * `apply`, brings the sandbox in line. Before that (the job still waits for a superseded attempt) the change
 * only lands in `state`, which the sandbox and harness start from.
 */
export class JobModels {
  readonly state: HarnessModelState;
  apply: (() => Promise<JobSetModelsResult["applied"]>) | null = null;
  /**
   * Models of the last `run.models` event, the ones the server stores: the run's own at first, so a switch made
   * before `apply` was bound is reported too.
   */
  reported: HarnessModels;

  constructor(harness: HarnessModels & { id?: string }) {
    const { id: _, ...models } = harness;
    this.state = new HarnessModelState(models);
    this.reported = models;
  }

  /**
   * A failed switch goes back to the last reported models (the server keeps those), unless a newer switch came in
   * meanwhile; not to the models seen on arrival, which may be an earlier switch that never got applied.
   */
  async set(models: HarnessModels): Promise<JobSetModelsResult> {
    this.state.current = models;
    try {
      return { applied: this.apply ? await this.apply() : "live" };
    } catch (err) {
      if (this.state.current === models) this.state.current = this.reported;
      throw err;
    }
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Trimmed agent text with one enclosing code fence removed (models often fence "output only the message" replies). */
export function plainText(text: string): string {
  const trimmed = text.trim();
  const fenced = /^(`{3,})[^\n`]*\n([\s\S]*?)\n\1$/.exec(trimmed);
  return fenced ? fenced[2]!.trim() : trimmed;
}

function firstLine(text: string): string {
  return (
    text
      .split("\n")
      .map((l) => l.trim())
      .find(Boolean) ?? ""
  );
}

/** Container dir name for a skill (`/orch/skills/<dir>`). */
const skillDirName = (name: string) => name.replace(/[^\w.-]/g, "_");

/** Time the agent-naming side quest gets before it is abandoned (the run itself proceeds unnamed). */
const NAME_TIMEOUT_MS = 60_000;

/** Longest prefix of `text` within `RUN_NAME_MAX` UTF-16 units that never splits a surrogate pair. */
function clampRunName(text: string): string {
  let out = "";
  for (const ch of text) {
    if (out.length + ch.length > RUN_NAME_MAX) break;
    out += ch;
  }
  return out.trim();
}

/**
 * Asks the harness model for a run name with one headless `omp -p --no-session --no-tools` call inside
 * the run's sandbox. Emits no `acp.update`/`sandbox.log`: naming is not part of the run's transcript.
 * Returns the first non-empty line of the reply, or null on failure/timeout — naming must never fail a run.
 */
async function nameRun(
  prompt: string,
  sandbox: Sandbox,
  adapter: { printArgv(resume?: string): string[] },
  hostPath: string,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), timeoutMs);
  // Cancelling the run aborts naming too, so the runner is free at once (the finally kills the process).
  const onCancel = () => abort.abort();
  signal.addEventListener("abort", onCancel, { once: true });
  let proc: SandboxProcess | undefined;
  try {
    // Killing the host-side `docker exec` client does not signal the process in the container, and
    // the run keeps using that container after a timeout, so `timeout -s KILL` bounds it in-container.
    // `--no-tools`: naming only needs text; the agent must not touch the worktree or network.
    // `--` stops omp flag parsing so args cannot inject launch flags; the text stays one argv element.
    const argv = [...adapter.printArgv(undefined), "--no-session", "--no-tools", "--", prompt];
    proc = sandbox.exec(["timeout", "-s", "KILL", String(Math.ceil(timeoutMs / 1000)), ...argv], hostPath);
    // Nothing is written to stdin; closing it ends omp's piped-input read so startup can proceed.
    void proc.stdin.close();
    const drain = async (stream: ReadableStream<Uint8Array>): Promise<string> => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of stream) text += decoder.decode(chunk, { stream: true });
      return text;
    };
    const translator = new OmpJsonTranslator();
    // Updates are discarded; only the translator's final result text matters.
    const [, , exitCode] = await rejectWhenAborted(
      Promise.all([
        drain(proc.stdout).then((text) => {
          for (const update of translator.push(text)) void update;
        }),
        drain(proc.stderr),
        proc.exited,
      ]),
      abort.signal,
    );
    if (abort.signal.aborted || exitCode !== 0) return null;
    for (const update of translator.end()) void update; // flush a trailing partial NDJSON line
    const name = clampRunName(firstLine(plainText(translator.result() ?? "")));
    return name || null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onCancel);
    // No-op after a normal exit; on timeout or cancellation it stops the stray naming run.
    proc?.kill();
  }
}

function rejectWhenAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise, resolve, reject } = Promise.withResolvers<T>();
  if (signal.aborted) reject(new Error("aborted"));
  signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  p.then(resolve, reject);
  return promise;
}

/** Exit code of `SANDBOX_COMMIT_SCRIPT` when the work tree has nothing to commit. */
const NOTHING_TO_COMMIT = 3;

/**
 * `git_commit` inside the sandbox (`$1`/`$2`: author name and email, each optional; the message on stdin). Same
 * steps as the host's `commitAll`, with hooks off; prints the new HEAD sha last.
 */
const SANDBOX_COMMIT_SCRIPT = `set -e
if [ -n "$1" ]; then export GIT_AUTHOR_NAME="$1" GIT_COMMITTER_NAME="$1"; fi
if [ -n "$2" ]; then export GIT_AUTHOR_EMAIL="$2" GIT_COMMITTER_EMAIL="$2"; fi
git -c core.hooksPath=/dev/null add -A
if git diff --cached --quiet; then exit ${NOTHING_TO_COMMIT}; fi
git -c core.hooksPath=/dev/null commit --quiet --no-verify -F -
git rev-parse HEAD`;

/**
 * Renames the pre-full-ULID branch of a continuing `github_repo` run from inside its sandbox, before any step.
 * The host cannot do it: the run repo's `.git` is sandbox-writable, so a host `git branch -m` would follow a
 * planted `commondir` or ref symlink out of the repo (`PreparedWorkspace.branchMigration`).
 */
const SANDBOX_BRANCH_MIGRATION_SCRIPT = `set -e
expected=$1
target=$2
current=$(git -c core.hooksPath=/dev/null symbolic-ref --quiet --short HEAD) || {
  echo "HEAD is not a branch" >&2
  exit 1
}
if [ "$current" != "$expected" ]; then
  echo "HEAD is on $current, not $expected" >&2
  exit 1
fi
if git -c core.hooksPath=/dev/null show-ref --verify --quiet "refs/heads/$target"; then
  echo "branch $target already exists" >&2
  exit 1
fi
git -c core.hooksPath=/dev/null branch -m "$expected" "$target"
`;

async function migrateLegacyBranchInSandbox(
  sandbox: Sandbox,
  hostPath: string,
  migration: { from: string; to: string },
  abort: AbortSignal,
): Promise<void> {
  const proc = sandbox.exec(
    ["bash", "-c", SANDBOX_BRANCH_MIGRATION_SCRIPT, "orch-branch-migration", migration.from, migration.to],
    hostPath,
  );
  try {
    const [stdout, stderr, code] = await rejectWhenAborted(
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
      abort,
    );
    if (code !== 0) {
      throw new Error(`git branch migration failed: ${stderr.trim() || stdout.trim() || "exit " + code}`);
    }
  } finally {
    // No-op after a normal exit; on abort it stops the rename.
    proc.kill();
  }
}

/**
 * Commits everything in the workspace at `hostPath` from inside `sandbox` and returns the new HEAD sha, for repos
 * whose `.git` host git must not write (`PreparedWorkspace.commitInSandbox`). The sha is whatever the sandbox
 * reports: it is the agent's repo, and the push sends whatever its HEAD is anyway.
 */
async function commitInSandbox(
  sandbox: Sandbox,
  hostPath: string,
  message: string,
  identity: { name: string; email: string },
  abort: AbortSignal,
): Promise<string> {
  const proc = sandbox.exec(["bash", "-c", SANDBOX_COMMIT_SCRIPT, "orch-commit", identity.name, identity.email], hostPath);
  try {
    const stdin = proc.stdin.getWriter();
    await stdin.write(new TextEncoder().encode(message));
    await stdin.close();
    const [stdout, stderr, code] = await rejectWhenAborted(
      Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]),
      abort,
    );
    if (code === NOTHING_TO_COMMIT) throw new Error("No changes to commit");
    if (code !== 0) throw new Error(`git commit failed: ${stderr.trim() || `exit ${code}`}`);
    const sha = stdout.trim().split("\n").at(-1) ?? "";
    if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error(`git commit printed no commit sha: ${sha.slice(0, 100)}`);
    return sha;
  } finally {
    // No-op after a normal exit; on abort it stops the commit.
    proc.kill();
  }
}

/**
 * Bundles HEAD without the history of the `^<sha>` arguments (none: everything). Git refuses an empty bundle, so
 * when HEAD has no commit of its own it bundles just the HEAD commit. Its parents are then the prerequisites, and
 * the quarantine has those.
 */
const PUSH_BUNDLE_SCRIPT = `set -euo pipefail
new=$(git -c core.hooksPath=/dev/null rev-list -n 1 HEAD "$@" --)
if [ -n "$new" ]; then
  git -c core.hooksPath=/dev/null bundle create - HEAD "$@"
else
  git -c core.hooksPath=/dev/null bundle create - -1 HEAD
fi`;

/**
 * Exports HEAD from inside the sandbox as a bundle, without the history of the commits `exclude`, and streams it to
 * `bundleFile`, which the host creates exclusively in the host-only run dir. The sandbox legitimately reads its own
 * git dir; the host treats the bytes as opaque, so a `commondir`, symlinked `refs`/`objects` or `HEAD` planted there
 * cannot redirect the host's push to another repository's objects (`PreparedWorkspace.pushInSandbox`).
 */
export async function bundleInSandbox(
  sandbox: Sandbox,
  hostPath: string,
  bundleFile: string,
  exclude: string[],
  abort: AbortSignal,
): Promise<void> {
  await rm(bundleFile, { force: true });
  const out = await open(
    bundleFile,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  let proc: SandboxProcess | undefined;
  try {
    const running = sandbox.exec(
      ["bash", "-c", PUSH_BUNDLE_SCRIPT, "orch-push-bundle", ...exclude.map((sha) => `^${sha}`)],
      hostPath,
    );
    proc = running;
    const stderr = new Response(running.stderr).text();
    const writeStdout = async () => {
      for await (const chunk of running.stdout) {
        let written = 0;
        while (written < chunk.byteLength) {
          const { bytesWritten } = await out.write(chunk.subarray(written));
          if (bytesWritten <= 0) throw new Error("short write exporting git bundle");
          written += bytesWritten;
        }
      }
    };
    const [, err, code] = await rejectWhenAborted(Promise.all([writeStdout(), stderr, running.exited]), abort);
    if (code !== 0) throw new Error(`git bundle failed: ${err.trim() || `exit ${code}`}`);
  } finally {
    await out.close();
    // No-op after a normal exit; on abort or a failed sandbox exec it stops the export.
    proc?.kill();
  }
}

/** Elicitation content values ACP accepts; anything else is dropped. */
function elicitationContent(content: Record<string, unknown> | undefined): Record<string, acp.ElicitationContentValue> | undefined {
  if (!content) return undefined;
  const out: Record<string, acp.ElicitationContentValue> = {};
  for (const [k, v] of Object.entries(content)) {
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
    else if (Array.isArray(v) && v.every((x) => typeof x === "string")) out[k] = v;
  }
  return out;
}

/** `assistant.tool` calls may take as long as the slowest user tool (the patch of a handoff: 5 minutes). */
const ASSISTANT_TOOL_TIMEOUT_MS = 6 * 60_000;

/** Why `run` is not a valid assistant run, or null; the only runs that may have the workspace `empty`. */
function assistantRejectReason(run: AssignedRun): string | null {
  const def = run.definition;
  if (!run.assistant) return def.workspace.kind === "empty" ? "Only assistant runs can have an empty workspace" : null;
  if (run.trust !== "owner") return "Assistant runs require owner trust";
  if (run.manager || run.overrides || run.github || run.resume) return "Assistant runs take no task, overrides, pull request or resume";
  if (def.workspace.kind !== "empty") return "Assistant runs need an empty workspace";
  if (def.sandbox.network.mode !== "gateway_only" || def.sandbox.network.allow.length > 0) return "Assistant runs need network mode gateway_only";
  if (def.approval !== "auto") return "Assistant runs need approval: auto";
  if (def.steps.length !== 1 || def.steps[0]!.kind !== "prompt" || def.steps[0]!.id !== ASSISTANT_STEP_ID) {
    return `Assistant runs need exactly one prompt step named \`${ASSISTANT_STEP_ID}\``;
  }
  return null;
}

/** Trust re-validation; the runner never relies on the server for these checks. */
async function rejectReason(run: AssignedRun, deps: JobDeps): Promise<string | null> {
  const def = run.definition;
  if (!harnesses[def.harness.id]) return `Unknown harness: ${def.harness.id}`;
  const validated = validateRunDefinition(def);
  if (!validated.ok) return `Invalid flow: ${validated.errors.join("; ")}`;
  if (run.trust === "untrusted") {
    if (!deps.config.acceptUntrusted) return "Runner does not accept untrusted runs";
    if (def.workspace.kind === "local_path") return "Untrusted runs cannot mount local paths";
    if (def.workspace.kind === "github_repo") return "Untrusted runs cannot use a github_repo workspace";
    // Defense in depth: `validateFlow` already rejects action steps in PR flows, and an untrusted
    // run needs a `github_pull_request` input, but the runner must not depend on that staying true.
    // Shell steps are allowed: they run in the same sandbox the agent already executes code in.
    if (def.steps.some(isActionStep)) return "Untrusted runs cannot run action steps";
    if (def.approval === "ask") return "Untrusted runs cannot use approval: ask";
    if (def.sandbox.network.mode === "open") return "Untrusted runs cannot use open network";
    if (!run.github) return "Untrusted runs require a pull request";
    // Repo and shas become git argv and a URL path: reject anything but plain names and hex shas.
    const sha = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
    if (!REPO_RE.test(run.github.repo) || !sha.test(run.github.headSha) || !sha.test(run.github.baseSha)) return "Invalid pull request metadata";
  } else if (def.workspace.kind === "github_checkout") {
    return "github_checkout requires a pull request run";
  }
  const assistantReason = assistantRejectReason(run);
  if (assistantReason) return assistantReason;
  // Manager runs: owner trust only, a read-only workspace, and exactly one prompt step — the manager
  // never implements anything; every change goes through the manager tools. A local clone must be mounted
  // `direct`: a worktree mounts the worktree and the shared `.git` writable whatever `access` says. An `ro`
  // `github_repo` run repo is mounted read-only as a whole, `.git` included.
  if (run.manager) {
    if (run.trust !== "owner") return "Manager runs require owner trust";
    const ws = def.workspace;
    if (ws.kind === "github_checkout" || ws.kind === "empty" || ws.access !== "ro" || (ws.kind === "local_path" && ws.isolation !== "direct")) {
      return "Manager runs need a read-only workspace";
    }
    if (def.steps.length !== 1 || def.steps[0]!.kind !== "prompt" || def.steps[0]!.id !== "manager") {
      return "Manager runs need exactly one prompt step named `manager`";
    }
  }
  // Task child-run overrides widen what the run can push and where it starts: gate them to owner
  // `local_path` runs (branch fields to worktrees) and `github_repo` runs (whose run repo they act on), and
  // force-pushing (which discards remote history) to the orchestrator's own branches.
  if (run.overrides) {
    if (run.trust !== "owner") return "Overrides require an owner run";
    if (def.workspace.kind === "github_repo") {
      if (run.overrides.workspaceRoot !== undefined) return "workspaceRoot requires a local_path workspace";
    } else if (def.workspace.kind !== "local_path") {
      return "Overrides require a local_path or github_repo workspace";
    } else if (hasBranchOverrides(run.overrides) && def.workspace.isolation !== "worktree") {
      return "Overrides require a worktree workspace";
    }
    if (run.overrides.forcePush && (!run.overrides.pushBranch || !run.overrides.pushBranch.startsWith(ORCH_BRANCH_PREFIX))) {
      return "forcePush requires an orch/* pushBranch";
    }
  }
  try {
    if (def.workspace.kind === "local_path") {
      await resolveWorkspacePath(def.workspace.path, deps.config, run.overrides?.workspaceRoot);
    }
    const lookupAll = () => {
      for (const step of def.steps) {
        if (step.kind === "skill") deps.library.getSkill(step.skill);
        if (step.kind === "command") deps.library.getCommand(step.command);
      }
    };
    try {
      lookupAll();
    } catch {
      // The periodic rescan may not have seen a newly added skill/command yet.
      await deps.library.scan();
      lookupAll();
    }
  } catch (err) {
    return errorText(err);
  }
  return null;
}

/**
 * Executes one assigned run end to end. Sends `job.accepted`/`job.rejected` and `job.finished`;
 * every run event goes through `deps.emit`. `signal` aborts the run (cancel).
 */
export async function runJob(
  run: AssignedRun,
  deps: JobDeps,
  signal: AbortSignal,
  pending = new PendingRequests(),
  models = new JobModels(run.definition.harness),
): Promise<void> {
  const { runId, definition: def } = run;
  const emit = (body: EventBody, stepId?: string) =>
    // `body` is one correlated {type, payload} member; adding envelope fields keeps it a RunEventDraft.
    deps.emit({ ...body, runId, ts: Date.now(), ...(stepId !== undefined ? { stepId } : {}) } as RunEventDraft);
  const toolUpdates = new ToolUpdateCompactor();
  /** Emits an ACP session update unless compaction finds it redundant (see {@link ToolUpdateCompactor}). */
  const emitUpdate = (update: SessionUpdate, stepId: string) => {
    const kept = toolUpdates.compact(update, stepId);
    if (kept) emit({ type: "acp.update", payload: { update: kept } }, stepId);
  };

  /** Reports what step `stepId` was given in this pass; texts that are undefined are left out. */
  const emitInput = (stepId: string, texts: Partial<Record<StepInputName, string>>) => {
    const fields = Object.entries(texts).flatMap(([name, text]) => (text === undefined ? [] : [stepInputField(name as StepInputName, text)]));
    if (fields.length) emit({ type: "step.input", payload: { fields } }, stepId);
  };

  const reason = await rejectReason(run, deps);
  if (reason) {
    deps.send({ t: "job.rejected", runId, reason });
    return;
  }
  deps.send({ t: "job.accepted", runId });

  const adapter = harnesses[def.harness.id]!;
  const runDir = join(deps.config.dataDir, "runs", runId);
  // Resume: prior succeeded outputs repopulate the template context; the loop starts at the cursor.
  const resume = run.resume;
  const fromStepIdx = resume?.fromStepIdx ?? 0;
  const ctx: TemplateContext = { inputs: run.inputs, steps: {} };
  for (const prior of resume?.prior ?? []) {
    ctx.steps[prior.stepId] = { output: prior.output, ...(prior.structured !== undefined ? { structured: prior.structured } : {}) };
  }
  /** Loop step index → index of its body's first step (`to`). */
  const ranges = loopRanges(def);
  /** Current pass (1-based) of loops that have repeated; absent = first pass. A retry restarts them at 1. */
  const iterations = new Map<string, number>();
  // Loop bodies may reference later body steps (`{{steps.<later>.output}}`, the previous pass's value):
  // empty on the first pass.
  for (const [end, start] of ranges) {
    for (const s of def.steps.slice(start, end)) if (s.kind !== "loop" && s.kind !== "condition") ctx.steps[s.id] ??= { output: "" };
  }
  /** Condition step index → its then/else block ends. */
  const branches = conditionBranches(def);
  /** Index of the first step of each else-block → its condition step index. */
  const elseStarts = new Map<number, number>();
  for (const [cond, b] of branches) if (b.elseEnd !== undefined) elseStarts.set(b.thenEnd + 1, cond);
  /** Branch each condition before the cursor took in the prior attempt, from its `structured.branch`. */
  const recorded = new Map<number, "then" | "else">();
  for (const prior of resume?.prior ?? []) {
    const idx = def.steps.findIndex((s) => s.id === prior.stepId);
    const branch = def.steps[idx]?.kind === "condition" ? (prior.structured as { branch?: unknown } | undefined)?.branch : undefined;
    if (branch === "then" || branch === "else") recorded.set(idx, branch);
  }
  const blocks = branchBlocks(branches);
  /**
   * Branch each condition took on its latest evaluation (condition step index → branch). A retry whose cursor
   * sits past a condition takes the recorded branch, except that a cursor inside a branch ("Run from here" on the
   * first step of a branch the prior attempt skipped; `RunService.retry` rejects later steps of such a branch)
   * takes the branch it sits in, so exactly one branch runs.
   */
  const taken = new Map(recorded);
  for (const b of blocks) if (b.start <= fromStepIdx && fromStepIdx <= b.end) taken.set(b.cond, b.branch);
  let status: StepOutcome["status"] = "succeeded";
  let error: string | undefined;
  let workspace: PreparedWorkspace | null = null;
  let sandbox: Sandbox | null = null;
  let harness: AcpHarness | null = null;
  let tail: SubagentTail | null = null;
  let mcpRegistered = false;
  /** Nothing of the run's sandbox is left, so nothing in it can change the run's directories anymore. */
  let sandboxGone = true;
  /** An agent that ignored a cancel was torn down with its sandbox: this run can take no further turn. */
  let harnessClosed = false;
  /** Step that events (logs, subagents, permissions) are attributed to. */
  let currentStepId: string | undefined;
  /** Agent step accepting MCP output, with its structured-output spec and result. */
  let activeStep: { id: string; spec?: StructuredOutput; structured?: unknown } | null = null;
  let stepAbort: AbortController | null = null;
  /** Whether the current ACP session has been prompted; its first prompt carries the untrusted preamble.
   * A resumed run starts a fresh ACP session (ACP has no conversation resume), so this starts false. */
  let sessionPrompted = false;
  // `github_pr`/`gitea_pr` require an earlier `git_push`; on resume a done push counts, but not one the prior attempt
  // skipped because it sits in a condition branch that was not taken (it never ran).
  let pushed =
    resume?.prior.some((p) => {
      const idx = def.steps.findIndex((step) => step.id === p.stepId);
      return def.steps[idx]?.kind === "git_push" && blocks.every((b) => idx < b.start || idx > b.end || recorded.get(b.cond) === b.branch);
    }) ?? false;
  /** Sessions an intervention can chat with: `agent` (the ACP session) and `slash:<stepId>` (resumable `omp -p` runs). */
  const sessions = new Map<string, ChatSession>();
  // Chat sessions as of the cursor (the snapshot after the step before it), for interventions past it.
  // Slash sessions resume their omp session, whose file is in the run dir; the ACP agent session is new
  // and keeps only its last result.
  const chatSnapshots: ChatSnapshots = fromStepIdx > 0 ? await readChatSnapshots(runDir) : {};
  const lastAgentStep = def.steps.slice(0, fromStepIdx).findLast(isAgentStep);
  const restartedAgent = `Agent session (new after retry; last step: ${lastAgentStep?.name ?? "?"})`;
  for (const [id, chat] of Object.entries(chatSnapshots[def.steps[fromStepIdx - 1]?.id ?? ""] ?? {})) {
    sessions.set(id, { ...chat, ...(id === AGENT_SESSION ? { label: restartedAgent } : {}) });
  }
  // No snapshot (attempt 1 predates them, or ran on another runner): the agent step's output still seeds it.
  if (lastAgentStep && !sessions.has(AGENT_SESSION)) {
    const output = resume?.prior.find((p) => p.stepId === lastAgentStep.id)?.output ?? "";
    sessions.set(AGENT_SESSION, { label: restartedAgent, output, timeoutSec: lastAgentStep.timeoutSec });
  }

  const onCancel = () => {
    stepAbort?.abort();
    pending.cancelAll();
  };
  signal.addEventListener("abort", onCancel, { once: true });
  const checkCancelled = () => {
    if (signal.aborted) throw new Error("Cancelled");
  };

  /** Runs `argv` in the sandbox at the workspace; throws with its stderr tail unless it exits 0. */
  const execChecked = async (argv: string[]): Promise<void> => {
    const proc = sandbox!.exec(argv, workspace!.hostPath);
    void proc.stdin.close();
    const [, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    if (code !== 0) throw new Error(`${argv[0]} exited with code ${code}: ${stderr.trim().slice(-500)}`);
  };
  /** Gateway providers and models the config files are rendered with, listed once before the sandbox starts. */
  let gatewayModels: { url: string; providers: string[]; models: ModelEntry[] } | null = null;
  /**
   * Keeps the role models of `written` listed in every later config rewrite: a session can still run on a replaced
   * model (a main model it could not switch to live), and omp cannot `session/load` it into a restarted process
   * (`Could not restore model`) once `models.yml` no longer lists it.
   */
  const keepRoutable = (written: HarnessModels) => {
    for (const id of harnessRoleModels(written).values()) {
      if (!gatewayModels!.models.some((m) => m.id === id)) gatewayModels!.models.push({ id, name: id });
    }
  };
  let modelsChain: Promise<unknown> = Promise.resolve();
  /** Runs `fn` after every model change and harness (re)start queued before it, so none of them interleave. */
  const serialized = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = modelsChain.then(fn);
    modelsChain = next.catch(() => {});
    return next;
  };
  /**
   * Brings the sandbox in line with the wanted models: rewrites the config files (every new harness process reads
   * them) and switches the ACP session's main model live. A restart of the ACP process (another role changed, or
   * a main model its session does not offer) waits for `phase: "turn"`, the start of its next agent turn: a turn in
   * flight is never interrupted. `now` reports models not reported yet as a `run.models` event.
   */
  const applyModels = (phase: "now" | "turn") =>
    serialized(async (): Promise<JobSetModelsResult["applied"]> => {
      const state = models.state;
      // Read once: a switch arriving while this one awaits moves `state.current`, and queues its own apply.
      const target = state.current;
      const offered = (id: string) => harness?.offersModel(id) ?? false;
      if (state.plan(offered, target).files && sandbox && gatewayModels) {
        try {
          await sandbox.writeFiles(adapter.files(run, target, gatewayModels));
          const sync = adapter.syncFilesArgv();
          if (sync) await execChecked(sync);
        } catch (err) {
          state.filesFailed();
          throw err;
        }
        state.filesWritten(target);
        keepRoutable(target);
      }
      // Also records the main model for sessions the harness starts later (fresh-session steps, restarts).
      if (harness && (await harness.setModel(target.model))) state.defaultSwitched(target.model);
      let restart = state.plan(offered, target).restart;
      if (phase === "turn" && restart && harness) {
        const prepare = (sessionId: string) => {
          const argv = adapter.prepareLoadArgv(sessionId);
          return argv ? execChecked(argv) : Promise.resolve();
        };
        try {
          await harness.restart(prepare);
        } catch (err) {
          throw new Error(`Harness restart for model switch failed: ${errorText(err)}`);
        }
        // The restart applied `target`: the new process read its files and the loaded session got its main model when
        // offered (a model it does not offer even now runs as the files' default, which another restart cannot change).
        state.processStarted(target.model);
        restart = false;
      }
      const applied = restart ? "restart" : "live";
      if (phase === "now" && !sameModels(target, models.reported)) {
        models.reported = target;
        emit({ type: "run.models", payload: { models: target, applied } }, currentStepId);
      }
      return applied;
    });
  models.apply = () => applyModels("now");

  const sink: McpRunSink = {
    submitOutput(value) {
      if (!activeStep) return "No active step";
      const spec = activeStep.spec;
      if (spec) {
        // The only check of the fields: the tool's schema is the same for every step and accepts any JSON value.
        if (!value || typeof value !== "object" || Array.isArray(value)) {
          const got = value === null ? "null" : Array.isArray(value) ? "an array" : `a ${typeof value}`;
          return `submit_output must be called with a JSON object of the step's structured fields, not ${got}. Call submit_output again with \`output\` set to an object containing at least: ${spec.fields.map((f) => `${f.name} (${f.description})`).join(", ")}.`;
        }
        // `Object.hasOwn` (not `in`) keeps prototype names like `constructor` out.
        const missing = spec.fields.filter((f) => !Object.hasOwn(value, f.name));
        if (missing.length) {
          return `Missing structured field${missing.length > 1 ? "s" : ""}: ${missing.map((f) => `${f.name} (${f.description})`).join(", ")}. Call submit_output again with an object containing at least: ${spec.fields.map((f) => f.name).join(", ")}.`;
        }
      }
      activeStep.structured = value;
      return null;
    },
    reportFinding(f) {
      if (!activeStep) return "No active step";
      emit({ type: "finding", payload: f }, activeStep.id);
      return null;
    },
    // Manager runs only: every scoped orchestrator tool call goes to the server as `manager.tool`
    // RPC, which authorizes it against the run's task. Errors surface as tool errors to the agent.
    ...(run.manager
      ? {
          managerTool: (call: ManagerToolCall) =>
            deps.rpc<unknown>("manager.tool", { runId, call }).catch((err: unknown) => {
              throw new Error(errorText(err));
            }),
        }
      : {}),
    // Assistant runs only: the server sent the tools and runs them as the conversation's user.
    ...(run.assistant
      ? {
          serverTools: {
            defs: run.assistant.tools,
            call: async (name: string, args: unknown) =>
              (await deps.rpc<AssistantToolResult>("assistant.tool", { runId, name, args }, ASSISTANT_TOOL_TIMEOUT_MS)).text,
          },
        }
      : {}),
  };

  const onPermission = async (req: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> => {
    const options = req.options.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind }));
    if (def.approval === "auto") {
      const pick = options.find((o) => o.kind === "allow_once") ?? options.find((o) => o.kind === "allow_always") ?? options[0];
      return { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } };
    }
    const requestId = ulid();
    const stepId = currentStepId;
    emit({ type: "acp.permission_request", payload: { requestId, toolCall: req.toolCall, options } }, stepId);
    const answer = await pending.wait(requestId, ANSWER_TIMEOUT_MS);
    const chosen = answer && "optionId" in answer ? answer.optionId : null;
    const optionId = options.some((o) => o.optionId === chosen) ? chosen : null;
    emit({ type: "acp.permission_resolved", payload: { requestId, optionId } }, stepId);
    return { outcome: optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" } };
  };

  const onElicitation = async (req: { message: string; requestedSchema: unknown }): Promise<acp.CreateElicitationResponse> => {
    if (def.approval !== "ask") return { action: "decline" };
    const requestId = ulid();
    const stepId = currentStepId;
    emit({ type: "acp.elicitation_request", payload: { requestId, message: req.message, requestedSchema: req.requestedSchema } }, stepId);
    const answer = await pending.wait(requestId, ANSWER_TIMEOUT_MS);
    const action: ElicitationAction = answer && "action" in answer && "content" in answer ? answer.action : "cancel";
    emit({ type: "acp.elicitation_resolved", payload: { requestId, action } }, stepId);
    if (action === "accept" && answer && "action" in answer && "content" in answer) return { action, content: elicitationContent(answer.content) ?? {} };
    return { action };
  };

  const agentPrompt = (step: AgentStep): string => {
    const base =
      step.kind === "prompt"
        ? renderTemplate(step.prompt, ctx)
        : step.kind === "skill"
          ? (() => {
              const skill = deps.library.getSkill(step.skill);
              const lines = [
                `Apply the skill "${skill.name}" now. Follow its instructions exactly.`,
                `<skill name="${skill.name}">`,
                skill.body.trim(),
                "</skill>",
                `[Skill directory: /orch/skills/${skillDirName(skill.name)}]`,
              ];
              if (step.args) lines.push(`Arguments: ${renderTemplate(step.args, ctx)}`);
              return lines.join("\n");
            })()
        : (() => {
            const command = deps.library.getCommand(step.command);
            return command.body.replaceAll("$ARGUMENTS", renderTemplate(step.args ?? "", ctx));
          })();
    if (!step.structured) return base;
    const fields = step.structured.fields;
    return [
      base,
      "",
      "Before you finish, call the submit_output tool once with a JSON object containing these fields:",
      ...fields.map((f) => `- ${f.name}: ${f.description}`),
      "Every field is required (use any JSON value; omit nothing). Finish your turn only after submit_output succeeds.",
    ].join("\n");
  };

  /** One prompt turn in the current ACP session; updates stream under `eventStepId`, MCP output goes to `outputStepId`. */
  const agentTurn = async (
    text: string,
    eventStepId: string,
    outputStepId: string,
    abort: AbortSignal,
    spec?: StructuredOutput,
    /**
     * For callers that need to know how far a turn got that throws. `sent`: the prompt goes out; a turn aborted before
     * that never reached the agent. `output`: the whole text so far.
     */
    watch?: { sent(): void; output(text: string): void },
  ): Promise<StepOutcome> => {
    const h = harness!;
    // A model switch that needs a fresh harness process takes effect here, between turns.
    await rejectWhenAborted(applyModels("turn"), abort);
    activeStep = { id: outputStepId, ...(spec ? { spec } : {}) };
    let output = "";
    let afterToolCall = false;
    let grace: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      void h.cancel();
      // Agent ignored the cancel: tear the sandbox down, which ends the prompt turn.
      grace = setTimeout(() => {
        harnessClosed = true;
        void h.close();
        void sandbox?.destroy();
      }, deps.cancelGraceMs ?? CANCEL_GRACE_MS);
    };
    abort.addEventListener("abort", onAbort, { once: true });
    try {
      watch?.sent();
      const { stopReason } = await h.prompt(text, (update) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          // Text resumed after a tool call starts a new paragraph instead of running on.
          if (afterToolCall && output) output += "\n\n";
          afterToolCall = false;
          output += update.content.text;
          watch?.output(output);
        } else if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          afterToolCall = true;
        }
        emitUpdate(update, eventStepId);
      });
      const structured = activeStep.structured;
      if (abort.aborted) return { status: "cancelled", output };
      if (stopReason === "end_turn") {
        if (spec && structured === undefined) {
          return {
            status: "failed",
            output,
            error: `Step finished without calling submit_output: it must submit a JSON object with at least these fields: ${spec.fields.map((f) => f.name).join(", ")}.`,
          };
        }
        return { status: "succeeded", output, ...(structured !== undefined ? { structured } : {}) };
      }
      if (stopReason === "cancelled") return { status: "cancelled", output };
      return { status: "failed", output, error: `Agent stopped: ${stopReason}` };
    } finally {
      abort.removeEventListener("abort", onAbort);
      clearTimeout(grace);
      activeStep = null;
    }
  };

  const runAgentStep = async (step: AgentStep, abort: AbortSignal): Promise<StepOutcome> => {
    const freshContext = !sessionPrompted || step.freshSession;
    // Each session's first prompt carries the untrusted-data preamble (covers the first agent step).
    const text = run.trust === "untrusted" && freshContext ? `${UNTRUSTED_PREAMBLE}\n\n${agentPrompt(step)}` : agentPrompt(step);
    // Only arguments that are in `text`: a command without `$ARGUMENTS` drops them.
    const usesArgs = step.kind === "skill" || (step.kind === "command" && deps.library.getCommand(step.command).body.includes("$ARGUMENTS"));
    const args = usesArgs && step.args ? renderTemplate(step.args, ctx) : undefined;
    if (step.freshSession && sessionPrompted) await harness!.newSession();
    sessionPrompted = true;
    emitInput(step.id, { prompt: text, args });
    const outcome = await agentTurn(text, step.id, step.id, abort, step.structured);
    sessions.set(AGENT_SESSION, { label: `Agent session (last step: ${step.name})`, output: outcome.output ?? "", timeoutSec: step.timeoutSec });
    return outcome;
  };

  /**
   * Lets the user chat with the run's sessions: each `message` answer sends its text verbatim to the
   * chosen session (replies stream under the gate), then the gate asks again. `continue` passes the
   * chosen session's latest result on as the gate output. On a gate with `choices`, `continue` must name
   * one of them: the pick becomes the structured output `{ choice }` that condition steps branch on (a
   * gate inside a loop asks on every pass). `ask` loop gates also offer `repeat` (when `repeat` is set):
   * the outcome then carries `repeat: true` and the loop jumps back.
   */
  const runInterventionStep = async (
    step: Extract<Step, { kind: "intervention" }> | LoopStep,
    previous: Step | undefined,
    abort: AbortSignal,
    repeat?: { toStepId: string; iteration: number; maxIterations: number },
  ): Promise<StepOutcome & { repeat?: true }> => {
    const template = step.kind === "intervention" ? step.message : step.stop.when === "ask" ? step.stop.message : undefined;
    const message = template ? renderTemplate(template, ctx) : "";
    if (template) emitInput(step.id, { message });
    const choices = step.kind === "intervention" ? step.choices : undefined;
    // Preselect the session that produced the previous step's result.
    const previousSession = previous && isAgentStep(previous) ? AGENT_SESSION : previous?.kind === "slash" ? `slash:${previous.id}` : undefined;
    let selected = previousSession !== undefined && sessions.has(previousSession) ? previousSession : undefined;
    let error: string | undefined;
    for (;;) {
      const requestId = ulid();
      emit(
        {
          type: "intervention.request",
          payload: {
            requestId,
            message,
            sessions: [...sessions].map(([id, s]) => ({ id, label: s.label, output: s.output })),
            ...(selected !== undefined ? { session: selected } : {}),
            ...(error !== undefined ? { error } : {}),
            ...(repeat !== undefined ? { repeat } : {}),
            ...(choices !== undefined ? { choices } : {}),
          },
        },
        step.id,
      );
      emit({ type: "run.status", payload: { status: "awaiting_input" } });
      const waitMs = step.timeoutSec ? step.timeoutSec * 1000 : undefined;
      const answer = await pending.wait(requestId, waitMs);
      if (!answer || !("action" in answer) || answer.action === "cancel") {
        emit({ type: "intervention.resolved", payload: { requestId, action: "cancel" } }, step.id);
        // A null answer without a run cancel is the per-wait timeout.
        return !answer && !abort.aborted && waitMs !== undefined ? { status: "failed", error: `No answer within ${step.timeoutSec}s` } : { status: "cancelled" };
      }
      const { action, session: id = selected, text, choice } = answer as InterventionAnswer;
      // A `choice` on a gate without choices (or with another action) is ignored; the server rejects it anyway.
      const picked = action === "continue" ? choices?.find((c) => c.id === choice) : undefined;
      emit({ type: "intervention.resolved", payload: { requestId, action, ...(picked ? { choice: picked.id } : {}) } }, step.id);
      const chat = id === undefined ? undefined : sessions.get(id);
      if (action === "continue") {
        if (choices && !picked) {
          error = `Pick one of: ${choices.map((c) => c.label).join(", ")}.`;
          continue;
        }
        emit({ type: "run.status", payload: { status: "running" } });
        return { status: "succeeded", output: chat?.output ?? "", ...(picked ? { structured: { choice: picked.id } } : {}) };
      }
      if (action === "repeat") {
        if (repeat === undefined) {
          error = "Repeat is not available here.";
          continue;
        }
        emit({ type: "run.status", payload: { status: "running" } });
        return { status: "succeeded", output: chat?.output ?? "", repeat: true };
      }

      if (!chat || !text?.trim()) {
        error = chat ? "The message is empty." : `Unknown session "${id ?? ""}".`;
        continue;
      }
      selected = id;
      emit({ type: "run.status", payload: { status: "running" } });
      emit({ type: "acp.update", payload: { update: { sessionUpdate: "user_message_chunk", content: { type: "text", text } } } }, step.id);
      const turnAbort = new AbortController();
      const onAbort = () => turnAbort.abort();
      abort.addEventListener("abort", onAbort, { once: true });
      let timedOut = false;
      const timer = chat.timeoutSec ? setTimeout(() => {
        timedOut = true;
        turnAbort.abort();
      }, chat.timeoutSec * 1000) : undefined;
      let outcome: StepOutcome & { sessionId?: string };
      try {
        if (id === AGENT_SESSION) {
          // On a retried run this can be the fresh ACP session's first prompt.
          const agentText = run.trust === "untrusted" && !sessionPrompted ? `${UNTRUSTED_PREAMBLE}\n\n${text}` : text;
          sessionPrompted = true;
          outcome = await agentTurn(agentText, step.id, step.id, turnAbort.signal);
        } else {
          outcome = await slashRun(text, step.id, turnAbort.signal, chat.resume);
        }
      } catch (err) {
        outcome = { status: "failed", error: errorText(err) };
      } finally {
        clearTimeout(timer);
        abort.removeEventListener("abort", onAbort);
      }
      if (abort.aborted) return { status: "cancelled" };
      if (outcome.sessionId !== undefined) chat.resume = outcome.sessionId;
      // A turn that only ran tools keeps the previous result.
      if (outcome.status === "succeeded" && outcome.output?.trim()) chat.output = outcome.output;
      error = outcome.status === "succeeded" ? undefined : timedOut && chat.timeoutSec ? `No reply within ${chat.timeoutSec}s` : (outcome.error ?? "The turn failed.");
    }
  };

  /**
   * One headless `omp -p` run inside the sandbox (fresh, or resuming session `resume`). omp expands
   * slash commands, runs the prompt through the model (routed via the gateway), and the runner
   * streams its NDJSON progress events as `acp.update`s under `eventStepId` (same rendering as agent
   * steps). The final assistant text is the output; the `session` header gives the id to resume.
   */
  const slashRun = async (prompt: string, eventStepId: string, abort: AbortSignal, resume?: string): Promise<StepOutcome & { sessionId?: string }> => {
    // Config files in line with the wanted models first (a switch in flight finishes, a failed one is undone).
    await rejectWhenAborted(applyModels("now"), abort);
    // `--` stops omp flag parsing so args cannot inject launch flags; the text stays one argv element.
    const proc = sandbox!.exec([...adapter.printArgv(resume), "--", prompt], workspace!.hostPath);
    // Nothing is written to stdin; closing it ends omp's piped-input read so startup can proceed.
    void proc.stdin.close();
    const translator = new OmpJsonTranslator();
    // stdout is NDJSON for the translator, never output itself. It is not logged either: what the UI
    // renders of it arrives as acp.updates, and the raw stream was most of a slash run's stored events.
    // Only stderr is logged and kept (for errors).
    const drain = async (stream: ReadableStream<Uint8Array>, stream2: "stdout" | "stderr"): Promise<string> => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of stream) {
        const part = decoder.decode(chunk, { stream: true });
        if (stream2 === "stdout") {
          // Translate before emitting so text deltas and tool cards stream like agent steps do.
          for (const update of translator.push(part)) emitUpdate(update, eventStepId);
        } else {
          text += part;
          emit({ type: "sandbox.log", payload: { stream: stream2, text: part } }, eventStepId);
        }
      }
      return text;
    };
    try {
      const [, stderr, exitCode] = await rejectWhenAborted(
        Promise.all([drain(proc.stdout, "stdout"), drain(proc.stderr, "stderr"), proc.exited]),
        abort,
      );
      for (const update of translator.end()) emitUpdate(update, eventStepId);
      const output = translator.result();
      const sessionId = translator.sessionId();
      if (abort.aborted) return { status: "cancelled", output };
      if (exitCode !== 0) return { status: "failed", output, error: `omp -p exited with code ${exitCode}: ${stderr.trim().slice(-500)}` };
      return { status: "succeeded", output, ...(sessionId !== undefined ? { sessionId } : {}) };
    } finally {
      // No-op after a normal exit; on abort (cancel, step or revision timeout) it stops the run.
      proc.kill();
    }
  };

  /**
   * Runs a templated shell command as `bash -c <rendered>` inside the sandbox at the workspace path.
   * Stdout is the step output (`{{steps.<id>.output}}`); both streams land in the run log (rendered
   * under the step), stderr's tail is also kept for the failure error. A non-zero exit fails the step.
   * Template values are rendered into the script as environment variables (see `renderShellCommand`)
   * and the stored output is capped at {@link SHELL_OUTPUT_LIMIT} chars so a chatty command cannot
   * balloon the run's `ctx`, events and server payloads.
   */
  const runShellStep = async (step: Extract<Step, { kind: "shell" }>, abort: AbortSignal): Promise<StepOutcome> => {
    const script = renderShellCommand(step.command, ctx);
    emitInput(step.id, { command: script });
    const proc = sandbox!.exec(["bash", "-c", script], workspace!.hostPath);
    // Nothing is written to stdin; closing it so commands reading stdin see EOF instead of hanging.
    void proc.stdin.close();
    const drain = async (stream: ReadableStream<Uint8Array>, stream2: "stdout" | "stderr"): Promise<string> => {
      const decoder = new TextDecoder();
      let text = "";
      for await (const chunk of stream) {
        const part = decoder.decode(chunk, { stream: true });
        text += part;
        emit({ type: "sandbox.log", payload: { stream: stream2, text: part } }, step.id);
      }
      return text;
    };
    try {
      const [stdout, stderr, exitCode] = await rejectWhenAborted(
        Promise.all([drain(proc.stdout, "stdout"), drain(proc.stderr, "stderr"), proc.exited]),
        abort,
      );
      // Log and store at most this much stdout; the sandbox log keeps streaming regardless.
      const kept = stdout.length > SHELL_OUTPUT_LIMIT ? `${stdout.slice(0, SHELL_OUTPUT_LIMIT)}${TRUNCATED_MARK}` : stdout;
      if (abort.aborted) return { status: "cancelled", output: kept };
      if (exitCode !== 0) {
        const tail = stderr.trim().slice(-500);
        return { status: "failed", output: kept, error: `Command exited with code ${exitCode}${tail ? `: ${tail}` : ""}` };
      }
      return { status: "succeeded", output: kept };
    } finally {
      // No-op after a normal exit; on abort (cancel, step or revision timeout) it stops the run.
      proc.kill();
    }
  };

  const runSlashStep = async (step: Extract<Step, { kind: "slash" }>, abort: AbortSignal): Promise<StepOutcome> => {
    const prompt = step.args && step.args.trim() ? `/${step.command} ${renderTemplate(step.args, ctx).trim()}` : `/${step.command}`;
    emitInput(step.id, { prompt });
    const { sessionId, ...outcome } = await slashRun(prompt, step.id, abort);
    if (sessionId !== undefined) {
      sessions.set(`slash:${step.id}`, { label: `/${step.command} (${step.name})`, output: outcome.output ?? "", timeoutSec: step.timeoutSec, resume: sessionId });
    }
    return outcome;
  };

  /** Renders a step's structured field through `renderTemplate` semantics: strings raw, objects as JSON. */
  function renderStructuredValue(value: unknown): string {
    if (typeof value === "string") return value;
    if (value !== null && typeof value === "object") return JSON.stringify(value);
    return String(value);
  }

  /**
   * Resolves a `*From` ref (`id` | `id.output` | `id.structured.<field>`) to its text; empty when unknown.
   * `.structured.<field>` resolves through `renderTemplate` semantics (string raw, object JSON).
   */
  const resolveFromRef = (ref: string, ctx: TemplateContext): string => {
    const [id, ...rest] = ref.split(".");
    const step = ctx.steps[id];
    if (!step) return "";
    if (rest.length === 0) return step.output;
    if (rest.length === 1 && rest[0] === "output") return step.output;
    if (rest.length === 2 && rest[0] === "structured") {
      const structured = step.structured === null || typeof step.structured !== "object" ? undefined : (step.structured as Record<string, unknown>);
      const value = structured && Object.hasOwn(structured, rest[1]!) ? structured[rest[1]!] : undefined;
      return value === undefined ? "" : renderStructuredValue(value);
    }
    return "";
  };

  const runCommentStep = async (step: Extract<Step, { kind: "github_comment" }>, abort: AbortSignal): Promise<StepOutcome> => {
    const body = resolveFromRef(step.bodyFrom, ctx);
    emitInput(step.id, { body });
    if (!body.trim()) throw new Error(`Comment body from step ${step.bodyFrom} is empty`);
    const params: CreateCommentParams = { runId, stepId: step.id, body };
    const comment = await rejectWhenAborted(deps.rpc<CreateCommentResult>("github.createComment", params), abort);
    return { status: "succeeded", output: comment.url };
  };

  /** Tree sha of the workspace when the run began; set before step 0 when the flow has a `git_snapshot` step. */
  let startTree: string | null = null;
  /** Runner-owned repo of the run's snapshots, in the run dir (see `SnapshotStore`). */
  const snapshots = snapshotStore(runDir);
  const snapshotLog = (text: string, stepId?: string) => emit({ type: "sandbox.log", payload: { stream: "stderr", text: `${text}\n` } }, stepId);

  /**
   * The run's start snapshot: a fresh run records the workspace now. A retry reads the first attempt's, so
   * `since: "start"` keeps meaning the run's start, except a retry from step 0 of a worktree or `github_repo` run:
   * `prepareWorkspace` resets the worktree to its base (recreates the run repo), so the run starts over. A `direct`
   * workspace is never reset, so even a retry from step 0 still holds the first attempt's edits, which the start
   * must not absorb.
   */
  const takeStartSnapshot = async (): Promise<string> => {
    const ws = workspace!;
    const file = join(runDir, SNAPSHOT_START_FILE);
    const startsOver = fromStepIdx === 0 && (def.workspace.kind === "github_repo" || (def.workspace.kind === "local_path" && def.workspace.isolation === "worktree"));
    if (resume && !startsOver) {
      const saved = (await readFile(file, "utf8").catch(() => "")).trim();
      if (saved && (await treeExists(snapshots, saved, signal))) return saved;
      snapshotLog(
        saved
          ? `git_snapshot: the run's start snapshot ${saved.slice(0, 12)} is not on this runner; "start" now means the workspace at this retry`
          : `git_snapshot: no start snapshot from the previous attempt; "start" now means the workspace at this retry`,
      );
    }
    const tree = await snapshotTree(snapshots, ws.hostPath, signal);
    await writeFile(file, `${tree}\n`);
    return tree;
  };

  /**
   * Snapshots the workspace as a tree (the user's repo untouched) and writes the diff from its base to
   * `<runDir>/context/<id>.diff`, mounted at `snapshotDiffPath(id)`. `previous` reads this step's own tree from its
   * last pass (kept across loop repeats, restored on retry); without one, or when it is not on this runner, it diffs
   * from start.
   */
  const runSnapshotStep = async (step: GitSnapshotStep, abort: AbortSignal): Promise<StepOutcome> => {
    const ws = workspace!;
    let since: SnapshotOutput["since"] = "start";
    let base = startTree!;
    if (step.since === "previous") {
      const last = ctx.steps[step.id]?.structured;
      const prev = last !== null && typeof last === "object" ? (last as Partial<SnapshotOutput>).tree : undefined;
      if (typeof prev === "string" && (await treeExists(snapshots, prev, abort))) {
        since = "previous";
        base = prev;
      } else if (prev !== undefined) {
        snapshotLog(`git_snapshot: previous snapshot ${String(prev).slice(0, 12)} is not on this runner; diffing from the run start`, step.id);
      }
    }
    const tree = await snapshotTree(snapshots, ws.hostPath, abort);
    const contextDir = join(runDir, "context");
    await mkdir(contextDir, { recursive: true });
    // Patch, paths and stat are all capped: a huge change set must not exhaust the runner's memory or disk.
    const limits = { patchBytes: SNAPSHOT_DIFF_MAX_BYTES, files: SNAPSHOT_FILES_LIMIT, fileChars: SNAPSHOT_FILES_CHARS };
    const { files, fileCount, stat, patchTruncated } = await diffTrees(snapshots, base, tree, join(contextDir, `${step.id}.diff`), limits, abort);
    const structured: SnapshotOutput = { tree, base, since, diffPath: snapshotDiffPath(step.id), files, fileCount, changed: fileCount > 0 };
    const summary = [
      `${fileCount} file${fileCount === 1 ? "" : "s"} changed since ${base.slice(0, 12)} (${since === "previous" ? "previous snapshot" : "run start"})`,
      patchTruncated ? `; the diff file is truncated at ${SNAPSHOT_DIFF_MAX_BYTES / 1024 / 1024} MiB` : "",
    ].join("");
    const text = stat ? `${summary}\n\n${stat}` : summary;
    const output = text.length > SHELL_OUTPUT_LIMIT ? `${text.slice(0, SHELL_OUTPUT_LIMIT)}${TRUNCATED_MARK}` : text;
    return { status: "succeeded", output, structured };
  };

  const runActionStep = async (
    step: Exclude<
      Step,
      AgentStep | { kind: "slash" } | { kind: "shell" } | { kind: "intervention" } | { kind: "github_comment" } | { kind: "loop" } | { kind: "condition" } | GitSnapshotStep
    >,
    abort: AbortSignal,
  ): Promise<StepOutcome> => {
    const ws = workspace!;
    if (step.kind === "git_commit") {
      const message = plainText(resolveFromRef(step.messageFrom, ctx));
      emitInput(step.id, { message });
      if (!message) throw new Error(`Commit message from step ${step.messageFrom} is empty`);
      if (ws.commitInSandbox) {
        const identity = await commitIdentity(deps.config.git);
        return { status: "succeeded", output: await commitInSandbox(sandbox!, ws.hostPath, `${message}\n`, identity, abort) };
      }
      const file = join(runDir, "commit-msg");
      await writeFile(file, `${message}\n`);
      return { status: "succeeded", output: await commitAll(ws.hostPath, file, deps.config.git, abort) };
    }
    if (!ws.repo) throw new Error("No GitHub origin remote");
    const gitea = ws.giteaUrl !== undefined;
    if (!ws.branch) throw new Error(`${step.kind} requires worktree isolation`);
    const repo = `${ws.repo.owner}/${ws.repo.name}`;
    if (step.kind === "git_push") {
      const params: GitHubTokenParams | GiteaTokenParams = { runId, repo, access: "write" };
      let token: string;
      let baseUrl = deps.githubGitUrl ?? GITHUB_GIT_URL;
      if (gitea) {
        const res = await rejectWhenAborted(deps.rpc<GiteaTokenResult>("gitea.token", params), abort);
        if (giteaBaseUrl(res.url) !== ws.giteaUrl) {
          throw new Error("The server's Gitea URL changed since this run cloned the repository; retry from the first step");
        }
        token = res.token;
        baseUrl = deps.giteaGitUrl ?? ws.giteaUrl!;
      } else {
        ({ token } = await rejectWhenAborted(deps.rpc<GitHubTokenResult>("github.token", params), abort));
      }
      // Task overrides: push to `pushBranch` instead of the worktree branch; `forcePush` refuses to
      // overwrite remote work this run has not seen (lease against the push target as this run found it, kept
      // host-only in the run dir, or an empty expected value when it recorded none = the branch must not exist).
      const target = run.overrides?.pushBranch ?? ws.branch;
      emitInput(step.id, { branch: target });
      if (ws.pushInSandbox) {
        // The run repo's git dir is sandbox-writable: export a bundle from inside, then let host git read only
        // that bundle in a host-owned quarantine repo. A normal run-branch push leases against the commit this
        // run last pushed (host-only record, or the server's when that attempt ran elsewhere), so a retry from
        // step 0 replaces its own recreated branch but no one else's work; the first push requires the branch not
        // to exist. An overridden push target keeps the normal fast-forward-only push unless `forcePush` explicitly
        // asks for a lease.
        const ownBranch = target === ws.branch;
        const lease = run.overrides?.forcePush
          ? await forcePushLease(runDir)
          : ownBranch
            ? await ownBranchPushLease(runDir, `${baseUrl}/${repo}.git`, target, token, run.pushedHead, { signal: abort, gitea })
            : undefined;
        const bundleFile = join(runDir, PUSH_BUNDLE_FILE);
        const { cacheObjects, fetched } = ws.pushInSandbox;
        await bundleInSandbox(sandbox!, ws.hostPath, bundleFile, fetched.map((f) => f.sha), abort);
        const sha = await pushBundle({
          runDir,
          bundleFile,
          repo: ws.repo,
          branch: target,
          token,
          baseUrl,
          gitea,
          cacheObjects,
          fetched,
          leaseSha: lease,
          log: (text) => emit({ type: "sandbox.log", payload: { stream: "stderr", text } }, step.id),
          signal: abort,
        });
        if (ownBranch && !run.overrides?.forcePush) {
          await recordPushedBranch(runDir, target, sha);
          emit({ type: "run.pushed", payload: { branch: target, sha } });
        }
      } else {
        const lease = run.overrides?.forcePush ? await forcePushLease(runDir) : undefined;
        await pushBranch(ws.hostPath, ws.repo, target, token, abort, lease, baseUrl, ws.gitEnv);
      }
      pushed = true;
      return { status: "succeeded", output: target };
    }
    if (!pushed) throw new Error(`${step.kind} requires an earlier git_push`);
    const title = firstLine(plainText(resolveFromRef(step.titleFrom, ctx)));
    const body = resolveFromRef(step.bodyFrom, ctx);
    const base = run.overrides?.prBase ?? step.base;
    emitInput(step.id, { title, body, base });
    if (!title) throw new Error(`PR title from step ${step.titleFrom} is empty`);
    const params: CreatePullRequestParams = {
      runId,
      repo,
      head: run.overrides?.pushBranch ?? ws.branch,
      base: base ?? null,
      title,
      body,
      draft: step.draft,
    };
    const method = step.kind === "gitea_pr" ? "gitea.createPullRequest" : "github.createPullRequest";
    const pr = await rejectWhenAborted(deps.rpc<CreatePullRequestResult>(method, params), abort);
    return { status: "succeeded", output: pr.url };
  };

  /**
   * Decides whether loop step `step` repeats its body: `repeat: true` jumps back to `to`, any other outcome
   * ends the loop. Reaching the step means no `value` stop fired during this pass; once `maxIterations`
   * passes ran, `onExhausted` decides between moving on and failing. An `ask` loop's stop condition is the
   * person's `continue`, so it never exhausts: its last pass still asks, just without offering repeat.
   */
  const runLoopStep = async (step: LoopStep, previous: Step | undefined, abort: AbortSignal): Promise<StepOutcome & { repeat?: true }> => {
    const k = iterations.get(step.id) ?? 1;
    const max = step.maxIterations;
    // `rejectReason` validated the flow, so every loop step has a body.
    const target = def.steps[ranges.get(def.steps.indexOf(step))!]!;
    const repeat = { status: "succeeded", output: `Repeating from ${target.name} (iteration ${k + 1} of ${max})`, repeat: true } as const;
    if (step.stop.when === "max") return k < max ? repeat : { status: "succeeded", output: `Reached ${max} iterations` };
    if (step.stop.when === "value") {
      if (k < max) return repeat;
      return step.onExhausted === "fail"
        ? { status: "failed", error: `Loop "${step.name}" reached maxIterations (${max}) without meeting its stop condition` }
        : { status: "succeeded", output: `Reached ${max} iterations without meeting the stop condition` };
    }
    const offer = k < max ? { toStepId: target.id, iteration: k + 1, maxIterations: max } : undefined;
    const answer = await runInterventionStep(step, previous, abort, offer);
    if (answer.status !== "succeeded") return answer;
    return answer.repeat ? repeat : { status: "succeeded", output: `Stopped: continued at iteration ${k} of ${max}` };
  };

  /**
   * Evaluates condition step `step`: the branch it takes is the outcome's `branch` and its structured
   * `{ branch }` (a retry past the condition reads it back). An absent value (an optional input left out,
   * a structured field never submitted) counts as empty / falsy instead of failing the step.
   */
  const runConditionStep = (step: ConditionStep): StepOutcome & { branch: "then" | "else" } => {
    let actual: unknown;
    try {
      // PR/issue title and body arrive wrapped in `<untrusted_pr_text>`: compare the text itself. The value
      // only decides the branch and never reaches a prompt.
      const value = resolveRef(ctx, step.ref);
      actual = typeof value === "string" ? unwrapUntrustedText(value) : value;
    } catch (err) {
      if (!(err instanceof TemplateError)) throw err;
    }
    emitInput(step.id, { value: actual === undefined ? "" : renderStructuredValue(actual) });
    const branch = conditionHolds(step.op, actual, step.value) ? "then" : "else";
    const test = `${step.ref} ${step.op}${step.value !== undefined ? ` ${JSON.stringify(step.value)}` : ""}`;
    const result = branch === "then" ? "true → then branch" : step.elseEnd !== undefined ? "false → else branch" : "false → then branch skipped";
    const shown = actual === undefined ? "(absent)" : JSON.stringify(actual);
    const value = shown.length > 200 ? `${shown.slice(0, 200)}…` : shown;
    return { status: "succeeded", output: `${test}: ${result}\nValue: ${value}`, structured: { branch }, branch };
  };

  /** `previous` is the last step that ran before `step`, not counting loop and condition steps (an intervention gate reviews it). */
  const runStep = async (step: Step, previous: Step | undefined): Promise<StepOutcome & { repeat?: true; branch?: "then" | "else" }> => {
    const abort = new AbortController();
    stepAbort = abort;
    let timedOut = false;
    // Gates cap each wait for an answer themselves (revisions run under the reviewed step's timeout);
    // loop steps decide at once or wait on an `ask` gate, conditions decide at once; `timeoutSec: 0` runs without a cap.
    const timer =
      step.kind === "intervention" || step.kind === "loop" || step.kind === "condition" || step.timeoutSec === 0
        ? undefined
        : setTimeout(() => {
            timedOut = true;
            abort.abort();
          }, step.timeoutSec * 1000);
    if (signal.aborted) abort.abort();
    const interrupted = (output?: string): StepOutcome =>
      timedOut && !signal.aborted
        ? { status: "failed", output, error: `Step timed out after ${step.timeoutSec}s` }
        : { status: "cancelled", output };
    try {
      const outcome = isAgentStep(step)
        ? await runAgentStep(step, abort.signal)
        : step.kind === "slash"
          ? await runSlashStep(step, abort.signal)
          : step.kind === "shell"
            ? await runShellStep(step, abort.signal)
            : step.kind === "intervention"
              ? await runInterventionStep(step, previous, abort.signal)
              : step.kind === "loop"
                ? await runLoopStep(step, previous, abort.signal)
                : step.kind === "condition"
                  ? runConditionStep(step)
                  : step.kind === "github_comment"
                    ? await runCommentStep(step, abort.signal)
                    : step.kind === "git_snapshot"
                      ? await runSnapshotStep(step, abort.signal)
                      : await runActionStep(step, abort.signal);
      return outcome.status === "cancelled" && abort.signal.aborted ? interrupted(outcome.output) : outcome;
    } catch (err) {
      return abort.signal.aborted ? interrupted() : { status: "failed", error: errorText(err) };
    } finally {
      clearTimeout(timer);
      stepAbort = null;
    }
  };

  try {
    try {
      workspace = await prepareWorkspace(run, deps.config, {
        runDir,
        rpc: (method, params) => rejectWhenAborted(deps.rpc(method, params), signal),
        gitUrl: deps.githubGitUrl ?? GITHUB_GIT_URL,
        giteaGitUrl: deps.giteaGitUrl,
        log: (text) => emit({ type: "sandbox.log", payload: { stream: "stderr", text } }),
        signal,
      });
      emit({
        type: "run.status",
        payload: {
          status: "running",
          workspace: {
            path: workspace.hostPath,
            ...(workspace.branch ? { branch: workspace.branch } : {}),
            ...(workspace.repo ? { repo: `${workspace.repo.owner}/${workspace.repo.name}` } : {}),
          },
        },
      });
      checkCancelled();
      if (def.steps.some((s) => s.kind === "git_snapshot")) {
        startTree = await takeStartSnapshot();
        checkCancelled();
      }

      const sessionsDir = join(runDir, "sessions");
      await mkdir(sessionsDir, { recursive: true });
      const roles = harnessRoleModels(models.state.current);
      const providerFallback = [...new Set([...roles.values()].map((m) => modelProvider(m)).filter((p): p is string => p !== null))];
      const modelFallback = [...new Set(roles.values())].map((id) => {
        const i = id.indexOf("/");
        return { id, name: i > 0 ? id.slice(i + 1) : id };
      });
      const [providers, gwModels] = await Promise.all([
        deps.gateway.listGatewayProviders(providerFallback),
        deps.gateway.listGatewayModels(modelFallback),
      ]);
      // A copy: switches append the models they wrote (`keepRoutable`).
      gatewayModels = { url: hostUrl(deps.sandboxes.sandboxHost, deps.config.ports.gateway), providers, models: [...gwModels] };
      const skillMounts: Mount[] = [];
      for (const step of def.steps) {
        if (step.kind !== "skill") continue;
        const skill = deps.library.getSkill(step.skill);
        const containerPath = `/orch/skills/${skillDirName(skill.name)}`;
        if (!skillMounts.some((m) => m.containerPath === containerPath)) {
          skillMounts.push({ hostPath: skill.dir, containerPath, readonly: true });
        }
      }
      // Models switched while the sandbox starts land in `models.state.current`; `applyModels` below catches up.
      const initialModels = models.state.current;
      const defaultResources = deps.config.sandbox.resources[run.manager || run.assistant ? "manager" : "sandbox"];
      sandbox = await deps.sandboxes.create({
        runId,
        image: def.sandbox.image,
        mounts: [...workspace.mounts, ...adapter.mounts(run, runDir), ...skillMounts],
        files: adapter.files(run, initialModels, gatewayModels),
        env: adapter.env({ token: deps.gateway.token }),
        network: def.sandbox.network,
        cpus: def.sandbox.cpus ?? defaultResources.cpus,
        memoryMb: def.sandbox.memoryMb ?? defaultResources.memoryMb,
        log: (text) => emit({ type: "sandbox.log", payload: { stream: "stderr", text: `${text}\n` } }),
      });
      if (workspace.branchMigration) {
        await migrateLegacyBranchInSandbox(sandbox, workspace.hostPath, workspace.branchMigration, signal);
        workspace.branchMigration = undefined;
      }
      models.state.filesWritten(initialModels);
      keepRoutable(initialModels);
      checkCancelled();
      await rejectWhenAborted(applyModels("now"), signal);

      // Agent naming: the assigned runner owns the model gateway, so it names the run before step 1.
      // Failure or timeout only skips the name; the run proceeds (and may be named on a later retry).
      if (run.namePrompt && sandbox && workspace) {
        const nameTimeoutMs = deps.nameTimeoutMs ?? NAME_TIMEOUT_MS;
        const name = await nameRun(run.namePrompt, sandbox, adapter, workspace.hostPath, signal, nameTimeoutMs);
        if (name) emit({ type: "run.name", payload: { name } });
        else console.warn(`[job ${runId}] naming skipped (no name within ${nameTimeoutMs / 1000}s or omp -p failed)`);
        checkCancelled();
      }

      tail = new SubagentTail(sessionsDir, (e) => emit(e, currentStepId), { fromEnd: resume !== undefined });
      tail.start();
      const mcp = deps.mcp.registerRun(runId, sink);
      mcpRegistered = true;
      // Slash-only flows never prompt the ACP harness; `omp -p` runs handle them inside the sandbox.
      if (def.steps.some(isAgentStep)) {
        const h = new AcpHarness({
          approval: def.approval,
          mcpServer: { type: "http", name: "orchestrator", url: mcp.url, headers: [{ name: "Authorization", value: `Bearer ${mcp.secret}` }] },
          onPermission,
          onElicitation,
          onLog: (stream, text) => emit({ type: "sandbox.log", payload: { stream, text } }, currentStepId),
        });
        harness = h;
        // Serialized with model switches: the process must read config files no switch is rewriting.
        const started = serialized(async () => {
          await h.setModel(models.state.current.model);
          await h.start(sandbox!, adapter.acpArgv(run), workspace!.hostPath);
          await h.newSession();
          models.state.processStarted(h.sessionModel);
        });
        await rejectWhenAborted(started, signal);
      }

      /** The normal step loop; manager and assistant runs replace it with the inbox loop below. */
      const runStepLoop = async (): Promise<void> => {
      /** Loop step indexes whose body `[start, end)` contains `idx`, innermost first (nested bodies end earlier). */
      const enclosingLoops = (idx: number): number[] =>
        [...ranges]
          .filter(([end, start]) => start <= idx && idx < end)
          .map(([end]) => end)
          .sort((a, b) => a - b);
      /** Restarts the counters of loops whose step lies in `[from, to)` (their bodies run anew). */
      const resetLoopsIn = (from: number, to: number) => {
        for (const end of ranges.keys()) if (from <= end && end < to) iterations.delete(def.steps[end]!.id);
      };
      /**
       * `step.started` of `idx`: the pass of its innermost enclosing loop that has repeated (only those have
       * a counter). An inner loop restarted by an outer repeat still gets the outer pass, so every re-run of
       * a body step opens with a transcript divider.
       */
      const started = (idx: number) => {
        const loop = enclosingLoops(idx).find((end) => iterations.has(def.steps[end]!.id));
        currentStepId = def.steps[idx]!.id;
        emit({ type: "step.started", payload: loop === undefined ? {} : { iteration: iterations.get(def.steps[loop]!.id)! } }, def.steps[idx]!.id);
      };
      /** Raw value of a `value` stop ref (`<id>.output` | `<id>.structured.<field>`), for `isTruthyValue`. */
      const stopValue = (ref: string): unknown => {
        const [id, kind, field] = ref.split(".");
        const entry = ctx.steps[id!];
        if (kind === "output") return entry?.output;
        const structured = entry?.structured;
        return structured !== null && typeof structured === "object" && Object.hasOwn(structured, field!)
          ? (structured as Record<string, unknown>)[field!]
          : undefined;
      };
      // Written even when empty so every finished step replaces any snapshot an older attempt left.
      // Copies: gate chats mutate sessions in place, which must not rewrite earlier snapshots.
      const snapshotSessions = async (stepIds: string[]) => {
        for (const id of stepIds) chatSnapshots[id] = Object.fromEntries([...sessions].map(([sid, s]) => [sid, { ...s }]));
        await writeFile(join(runDir, CHAT_SESSIONS_FILE), JSON.stringify(chatSnapshots)).catch((err) =>
          console.error(`[job ${runId}] chat sessions snapshot: ${errorText(err)}`),
        );
      };
      /**
       * Marks the steps `[from, to]` of a branch not taken `skipped`; loops inside it start over when next reached.
       * Steps that ran before (an earlier loop pass) keep their values in the event, as the server stores what it
       * carries: a retry must still see them (e.g. a `git_snapshot`'s previous tree).
       */
      const skipBranch = async (from: number, to: number) => {
        const skipped = def.steps.slice(from, to + 1);
        for (const s of skipped) {
          const prev = ctx.steps[s.id];
          const kept = prev ? { output: prev.output, ...(prev.structured !== undefined ? { structured: prev.structured } : {}) } : {};
          emit({ type: "step.finished", payload: { status: "skipped", ...kept } }, s.id);
        }
        resetLoopsIn(from, to + 1);
        await snapshotSessions(skipped.map((s) => s.id));
      };
      // The step an intervention gate reviews: the last step that ran, not counting loop and condition steps
      // (a gate after a loop still preselects the session that produced the loop's last result).
      let lastRan = def.steps.slice(0, fromStepIdx).findLast((s) => s.kind !== "loop" && s.kind !== "condition");

      let i = fromStepIdx;
      while (i < def.steps.length) {
        const step = def.steps[i]!;
        if (signal.aborted) {
          status = "cancelled";
          break;
        }
        // Reaching an else-block whose condition took the then branch: the then-block just ended, skip past the else.
        const elseOf = elseStarts.get(i);
        if (elseOf !== undefined && taken.get(elseOf) === "then") {
          const end = branches.get(elseOf)!.elseEnd!;
          await skipBranch(i, end);
          i = end + 1;
          continue;
        }
        started(i);
        const { repeat, branch, ...outcome } = await runStep(step, lastRan);
        if (step.kind !== "loop" && step.kind !== "condition") {
          lastRan = step;
          ctx.steps[step.id] = { output: outcome.output ?? "", ...(outcome.structured !== undefined ? { structured: outcome.structured } : {}) };
        }
        emit({ type: "step.finished", payload: outcome }, step.id);
        if (outcome.status === "succeeded") await snapshotSessions([step.id]);
        if (outcome.status !== "succeeded") {
          status = outcome.status;
          error = outcome.error;
          break;
        }

        if (step.kind === "condition") {
          // `rejectReason` validated the flow, so every condition step has its branches.
          const thenEnd = branches.get(i)!.thenEnd;
          taken.set(i, branch!);
          if (branch === "else") {
            await skipBranch(i + 1, thenEnd);
            i = thenEnd + 1;
          } else {
            i++;
          }
          continue;
        }

        if (step.kind === "loop") {
          const start = ranges.get(i)!;
          if (repeat) {
            const iteration = (iterations.get(step.id) ?? 1) + 1;
            const stepIds = def.steps.slice(start, i).map((s) => s.id);
            emit({ type: "loop.repeat", payload: { toStepId: def.steps[start]!.id, iteration, maxIterations: step.maxIterations, stepIds } }, step.id);
            iterations.set(step.id, iteration);
            resetLoopsIn(start, i);
            i = start;
          } else {
            iterations.delete(step.id);
            i++;
          }
          continue;
        }

        // A `value` stop on this step ends its loop mid-body: the rest of the body is skipped (keeping
        // the previous pass's values for later templates) and the run continues after the loop step.
        const stopIdx = enclosingLoops(i).find((end) => {
          const loop = def.steps[end] as LoopStep;
          return loop.stop.when === "value" && loop.stop.ref.split(".")[0] === step.id && isTruthyValue(stopValue(loop.stop.ref)) === (loop.stop.is === "truthy");
        });
        if (stopIdx === undefined) {
          i++;
          continue;
        }
        const loop = def.steps[stopIdx] as LoopStep;
        const stop = loop.stop as Extract<LoopStep["stop"], { when: "value" }>;
        const skipped = def.steps.slice(i + 1, stopIdx);
        for (const s of skipped) {
          const prev = ctx.steps[s.id];
          emit(
            {
              type: "step.finished",
              payload: { status: "skipped", output: prev?.output ?? "", ...(prev?.structured !== undefined ? { structured: prev.structured } : {}) },
            },
            s.id,
          );
        }
        resetLoopsIn(i + 1, stopIdx);
        started(stopIdx);
        const k = iterations.get(loop.id) ?? 1;
        emit(
          { type: "step.finished", payload: { status: "succeeded", output: `Stopped: ${stop.ref} is ${stop.is} (iteration ${k} of ${loop.maxIterations})` } },
          loop.id,
        );
        await snapshotSessions([...skipped.map((s) => s.id), loop.id]);
        iterations.delete(loop.id);
        i = stopIdx + 1;
      }
      };

      // Manager and assistant runs replace the step loop: every turn reuses `agentTurn` (model switches, cancel
      // handling and transcript streaming keep working), driven by inbox batches instead of steps.
      if (run.manager || run.assistant) {
        // `rejectReason` checked that this is the only step.
        const step = def.steps[0]!;
        if (step.kind !== "prompt") throw new Error("Run has no prompt step");
        currentStepId = step.id;
        let firstTurn = true;
        const host: InboxLoopHost = {
          emit: (body) => emit(body as EventBody, step.id),
          // A failed turn (agent error, not a cancel) fails the run: the server keeps its items unconsumed.
          turn: async (text, stop) => {
            let sent = false;
            let output = "";
            const watch = {
              sent: () => {
                sent = true;
                // Only the first turn is the step's input: later ones carry new inbox items, which the chat shows.
                if (firstTurn) emitInput(step.id, { prompt: text });
                firstTurn = false;
              },
              output: (soFar: string) => {
                output = soFar;
              },
            };
            let o: StepOutcome;
            try {
              o = await agentTurn(text, step.id, step.id, AbortSignal.any([signal, stop]), undefined, watch);
            } catch (err) {
              // Stopped before the prompt went out, or by closing an agent that ignored it (`harnessClosed`).
              if (!stop.aborted || signal.aborted) throw err;
              if (!sent) return { text: "", cancelled: false, unsent: true };
              o = { status: "cancelled", output };
            }
            if (stop.aborted && !signal.aborted) return { text: o.output ?? "", cancelled: false, ended: harnessClosed };
            if (o.status === "failed") throw new Error(o.error ?? "Agent turn failed");
            return { text: o.output ?? "", cancelled: o.status === "cancelled" };
          },
          signal,
        };
        const loop = { systemPrompt: renderTemplate(step.prompt, ctx), idleMs: deps.inboxIdleMs ?? INBOX_IDLE_MS };
        // JobManager feeds the same inbox: items delivered before the loop starts are buffered and drained into the
        // first turn. Direct `runJob` calls start with an empty one.
        const outcome = run.assistant
          ? await runInboxLoop(
              { ...loop, brief: run.assistant.brief, inbox: deps.assistantInbox ?? new RunInbox<AssistantInboxItem>(), render: renderAssistantInbox, waitForFirst: true },
              host,
            )
          : await runInboxLoop({ ...loop, brief: run.manager!.context.brief, inbox: deps.inbox ?? new RunInbox<TaskMessage>(), render: renderInbox }, host);
        if (outcome.status === "failed") throw new Error(outcome.error);
        status = outcome.status;
      } else {
        await runStepLoop();
      }
    } catch (err) {
      if (err instanceof SandboxLeftError) sandboxGone = false;
      status = signal.aborted ? "cancelled" : "failed";
      error = signal.aborted ? undefined : errorText(err);
    }

    if (tail) {
      await tail.stop();
      await tail.poll();
    }
    emit({ type: "run.status", payload: { status, ...(error !== undefined ? { error } : {}) } });
    deps.flushEvents();
    deps.send({ t: "job.finished", runId, status, ...(error !== undefined ? { error } : {}) });
  } finally {
    signal.removeEventListener("abort", onCancel);
    // The sandbox is going away: later switches only record the models (the server stores them for a retry).
    models.apply = null;
    pending.cancelAll();
    await (harness as AcpHarness | null)?.close().catch(() => {});
    if (sandbox) {
      sandboxGone = await sandbox.destroy().catch((err) => {
        console.error(`[job ${runId}] sandbox destroy: ${errorText(err)}`);
        return false;
      });
    }
    if (mcpRegistered) deps.mcp.unregisterRun(runId);
    if (def.workspace.kind === "github_checkout") {
      await rm(checkoutDir(deps.config, runId), { recursive: true, force: true }).catch((err) =>
        console.error(`[job ${runId}] checkout cleanup: ${errorText(err)}`),
      );
    }
    // The whole run dir, not only the workspace in it: it holds the chat's session files, and nothing retries the run.
    if (run.assistant) {
      if (sandboxGone) await removeEmptyWorkspace(deps.config, runId);
      else console.error(`[job ${runId}] the sandbox may still be alive; its workspace stays until a later runner start`);
    }
    // Other run repos stay for a retry; a manager is never retried, and its task starts a new one after every idle exit.
    if (run.manager && def.workspace.kind === "github_repo") {
      await rm(join(deps.config.dataDir, "worktrees", runId), { recursive: true, force: true }).catch((err) =>
        console.error(`[job ${runId}] manager run repo cleanup: ${errorText(err)}`),
      );
    }
  }
}

/** Runs with slots of their own: managers and assistants live as long as their chat, and must never block jobs. */
type JobKind = "job" | "manager" | "assistant";
const jobKind = (run: AssignedRun): JobKind => (run.assistant ? "assistant" : run.manager ? "manager" : "job");

/**
 * Inboxes of the live runs that have one, by runId, alive from `open` (assign) until `close` (the job leaves the map).
 * Items delivered before the assignment (assignment/replay race) are kept in `early` and drained into it.
 */
class Inboxes<T extends { seq: number }> {
  private readonly live = new Map<string, RunInbox<T>>();
  private readonly early = new Map<string, T[]>();

  open(runId: string): RunInbox<T> {
    const inbox = new RunInbox<T>();
    inbox.push(this.early.get(runId) ?? []);
    this.early.delete(runId);
    this.live.set(runId, inbox);
    return inbox;
  }

  get(runId: string): RunInbox<T> | undefined {
    return this.live.get(runId);
  }

  close(runId: string, inbox: RunInbox<T> | undefined): void {
    if (this.live.get(runId) === inbox) this.live.delete(runId);
  }

  deliver(runId: string, items: T[]): void {
    const live = this.live.get(runId);
    if (live) live.push(items);
    else this.early.set(runId, [...(this.early.get(runId) ?? []), ...items]);
  }

  dropEarly(runId: string): void {
    this.early.delete(runId);
  }
  retainEarly(keep: (runId: string) => boolean): void {
    for (const runId of this.early.keys()) if (!keep(runId)) this.early.delete(runId);
  }
}

export class JobManager {
  /**
   * `superseded`: the job's emits, messages and rpcs are dropped: a retry of the same run took over, or the
   * server already ended the run (`reconcileHeld`).
   */
  private readonly jobs = new Map<
    string,
    {
      abort: AbortController;
      pending: PendingRequests;
      models: JobModels;
      superseded: boolean;
      done: Promise<void>;
      kind: JobKind;
      /** `job.finished`/`job.rejected` was sent: only sandbox cleanup is left, so the job no longer takes a slot. */
      reported: boolean;
    }
  >();
  private readonly managerInboxes = new Inboxes<TaskMessage>();
  private readonly assistantInboxes = new Inboxes<AssistantInboxItem>();
  /**
   * Runs `assign` refused for lack of a slot. The server sends an inbox right behind its `job.assign`, so
   * those items would otherwise be kept as early ones for good; they are dropped instead (the server re-queues the run
   * and sends the inbox again behind its next `job.assign`). Cleared on every `welcome` (`reconcileHeld`).
   */
  private readonly refused = new Set<string>();

  constructor(private readonly deps: JobDeps) {}

  /**
   * Validates, sends job.accepted | job.rejected, and runs the job in the background. A retry for a
   * run whose previous attempt is still here supersedes it: the old attempt is silenced (its events,
   * messages and rpcs would land on the retried run), aborted, and the retry takes over its slot once
   * it is done, so the outbox seed drops whatever the old attempt had queued.
   */
  assign(run: AssignedRun): void {
    const previous = this.jobs.get(run.runId);
    this.refused.delete(run.runId);
    // Each kind counts against its own cap: a manager waits on its child runs for its whole life and would deadlock on
    // a shared one-slot cap, and no job or task may keep a user from the assistant. Jobs that already
    // reported their end only clean up: the server counts the slot free (and may respawn a manager into it) as
    // soon as it sees the terminal status, so they must not count here either.
    const kind = jobKind(run);
    const used = [...this.jobs.values()].filter((j) => !j.reported && j.kind === kind).length;
    const { maxConcurrentJobs, maxManagers, maxAssistants } = this.deps.config;
    const cap = { job: maxConcurrentJobs, manager: maxManagers, assistant: maxAssistants }[kind];
    if (!previous && used >= cap) {
      this.dropEarlyItems(run.runId);
      this.refused.add(run.runId);
      // Retryable: the server may count a slot free that a job it already ended still holds while winding down.
      this.deps.send({ t: "job.rejected", runId: run.runId, reason: "Runner at capacity", retryable: true });
      return;
    }
    if (previous) {
      previous.superseded = true;
      previous.abort.abort();
    }
    const abort = new AbortController();
    const pending = new PendingRequests();
    const models = new JobModels(run.definition.harness);
    // Items delivered before the loop starts buffer here, then drain in the first turn.
    const inbox = kind === "manager" ? this.managerInboxes.open(run.runId) : undefined;
    const assistantInbox = kind === "assistant" ? this.assistantInboxes.open(run.runId) : undefined;
    const job = { abort, pending, models, superseded: false, done: Promise.resolve(), kind, reported: false };
    const deps: JobDeps = {
      ...this.deps,
      ...(inbox ? { inbox } : {}),
      ...(assistantInbox ? { assistantInbox } : {}),
      emit: (draft) => {
        if (!job.superseded) this.deps.emit(draft);
      },
      send: (msg) => {
        // Before sending: from the moment the server can see the end, a respawn into this slot must be accepted.
        // Set even for a superseded job: its slot is the retry's now, and only its cleanup remains.
        if (msg.t === "job.finished" || msg.t === "job.rejected") job.reported = true;
        if (!job.superseded) this.deps.send(msg);
      },
      rpc: <T>(method: RunnerRpcMethod, params: unknown, timeoutMs?: number) =>
        job.superseded ? Promise.reject<T>(new Error("Superseded by a retry")) : this.deps.rpc<T>(method, params, timeoutMs),
    };
    const start = async () => {
      await previous?.done;
      if (run.seqFrom !== undefined) this.deps.seedOutbox(run.runId, run.seqFrom);
      if (abort.signal.aborted) {
        // Cancelled while waiting for the previous attempt: never started. Its end still goes through the outbox
        // like any run's, as a `run.status` event: `job.finished` alone only flips the server's row, and the
        // task layer, run view and task stream learn about a run's end from its events.
        deps.emit({ runId: run.runId, ts: Date.now(), type: "run.status", payload: { status: "cancelled" } });
        deps.flushEvents();
        deps.send({ t: "job.finished", runId: run.runId, status: "cancelled" });
        return;
      }
      await runJob(run, deps, abort.signal, pending, models);
    };
    job.done = start()
      .catch((err) => console.error(`[job ${run.runId}] crashed: ${errorText(err)}`))
      .finally(() => {
        if (this.jobs.get(run.runId) === job) this.jobs.delete(run.runId);
        this.managerInboxes.close(run.runId, inbox);
        this.assistantInboxes.close(run.runId, assistantInbox);
      });
    this.jobs.set(run.runId, job);
  }

  private dropEarlyItems(runId: string): void {
    this.managerInboxes.dropEarly(runId);
    this.assistantInboxes.dropEarly(runId);
  }

  cancel(runId: string): void {
    this.dropEarlyItems(runId);
    const job = this.jobs.get(runId);
    if (job) {
      job.abort.abort();
      return;
    }
    // No job here: either it already ended (its terminal `run.status` is in the durable outbox) or this process
    // never had it (restarted; the `welcome` reconcile reports it). A bare `job.finished` would end the run on the
    // server without any event; the server's cancel grace timeout closes it with one if nothing else does.
  }

  /**
   * `welcome`: `heldRunIds` are the runs the server still has on this runner; both directions are reconciled.
   * - Held here without a job: lost (the runner process restarted: jobs are in-memory, agent sessions never
   *   resume), and a runner back within `RUNNER_LOST_MS` never trips the server's lost-runner timeout. Each is
   *   reported as `job.rejected`: unlike `job.finished` (no event, the runner's final events may still be in
   *   flight), the server ends it with a `run.status` event, which the task layer sees (a lost manager makes room
   *   for a new one, a lost child is a `run_finished` for its manager). Items buffered for it are dropped.
   * - A job here the server no longer holds (it ended the run: `runner_lost` after a long disconnect, the cancel
   *   grace timeout) that has not reported its end: an orphan. It is silenced (its events would land on a finished
   *   run), aborted, and its slot freed at once, so a replacement (e.g. the task's next manager) is accepted.
   *   No assignment can be on this connection yet (the server assigns only after `replayed`), so every job here
   *   predates the server's list.
   */
  reconcileHeld(heldRunIds: string[]): void {
    const held = new Set(heldRunIds);
    for (const runId of held) {
      if (this.jobs.has(runId)) continue;
      this.deps.send({ t: "job.rejected", runId, reason: "runner_restarted" });
    }
    // Items buffered for runs that never became a job here are stale: the server sends the inbox again behind
    // every `job.assign`, and the runs above are ended.
    this.managerInboxes.retainEarly((runId) => this.jobs.has(runId));
    this.assistantInboxes.retainEarly((runId) => this.jobs.has(runId));
    this.refused.clear();
    for (const [runId, job] of this.jobs) {
      if (held.has(runId) || job.reported) continue;
      console.warn(`[job ${runId}] the server no longer holds this run; aborting it`);
      job.superseded = true;
      job.reported = true;
      job.abort.abort();
    }
  }

  /**
   * `manager.inbox`: queues items for manager run `runId`. Items arriving before the run is assigned
   * here (assignment and replay race) are buffered and handed to the loop when it is; items for runs
   * that are not manager runs are dropped (a retry replays the unacked inbox from the server anyway).
   */
  deliverInbox(runId: string, items: TaskMessage[]): void {
    if (!this.refused.has(runId)) this.managerInboxes.deliver(runId, items);
  }

  /** `assistant.inbox`: the same for assistant run `runId`. */
  deliverAssistantInbox(runId: string, items: AssistantInboxItem[]): void {
    if (!this.refused.has(runId)) this.assistantInboxes.deliver(runId, items);
  }

  /** `assistant.stop`: ends the current reply; what the user wrote up to `upToSeq` is only context now, outcomes of actions stay. */
  stopReply(runId: string, stop: InboxStop): void {
    this.assistantInboxes.get(runId)?.stop(stop, (item) => item.kind === "user");
  }

  /**
   * `job.setModels`: switches the models of run `runId`, which must be running here. Resolves once the change is
   * in effect or, for a harness restart, scheduled for the next agent turn (see `runJob`'s `applyModels`).
   */
  async setModels(runId: string, models: HarnessModels): Promise<JobSetModelsResult> {
    const job = this.jobs.get(runId);
    if (!job || job.superseded) throw new Error(`Run ${runId} is not running on this runner`);
    const errors = harnessModelErrors(models, "");
    if (errors.length) throw new Error(errors.join("; "));
    return job.models.set(models);
  }

  respondPermission(runId: string, requestId: string, optionId: string | null): void {
    this.jobs.get(runId)?.pending.settle(requestId, { optionId });
  }

  respondElicitation(runId: string, requestId: string, action: ElicitationAction, content?: Record<string, unknown>): void {
    this.jobs.get(runId)?.pending.settle(requestId, { action, ...(content ? { content } : {}) });
  }

  respondIntervention(runId: string, requestId: string, msg: InterventionAnswer): void {
    this.jobs.get(runId)?.pending.settle(requestId, {
      action: msg.action,
      ...(msg.session !== undefined ? { session: msg.session } : {}),
      ...(msg.text !== undefined ? { text: msg.text } : {}),
      ...(msg.choice !== undefined ? { choice: msg.choice } : {}),
    });
  }

  activeCount(): number {
    return this.jobs.size;
  }

  async shutdown(): Promise<void> {
    const jobs = [...this.jobs.values()];
    for (const job of jobs) job.abort.abort();
    await Promise.allSettled(jobs.map((j) => j.done));
  }
}
