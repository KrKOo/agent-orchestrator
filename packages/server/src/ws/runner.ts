import {
  type GiteaTokenResult,
  integrationBranch,
  type RepoRef,
  RunnerMessage,
  type RpcResult,
  type RunnerRpcCall,
  sameRepo,
  type ServerMessage,
  taskRepoRef,
} from "@orch/protocol";
import { and, eq, inArray, max } from "drizzle-orm";
import type { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import { schema } from "../db";
import type { GiteaConfig } from "../config";
import type { AppDeps } from "../deps";
import { GITEA_NOT_CONFIGURED, giteaWorkspaceError, isTaskScratchWorkspace } from "../gitea/workspace";
import { dispatchManagerTool, ManagerToolError } from "../manager-tools";
import { neutralizeClosingKeywords, neutralizeMentions } from "../github/sanitize";
import type { RunnerLink } from "../hub";
import { ensurePullRequest, repoApi } from "../repo-api";
import { isTerminal } from "../runs";
import { ACTIVE_STATUSES } from "../scheduler";
import { hashToken } from "../token-hash";

export { hashToken } from "../token-hash";

const { runners, runs, runEvents } = schema;

/** GitHub caps comment bodies at 65 536 chars; stay well below. */
const MAX_COMMENT_CHARS = 60_000;

/** Resolves `Authorization: Bearer <token>` to a registered runner id. */
export function authenticateRunner(deps: Pick<AppDeps, "db">, authorization: string | undefined): string | null {
  const m = /^Bearer\s+(\S+)$/i.exec(authorization ?? "");
  if (!m) return null;
  const row = deps.db.select({ id: runners.id }).from(runners).where(eq(runners.tokenHash, hashToken(m[1]!))).get();
  return row?.id ?? null;
}

/**
 * The Gitea config for a live run that may access `repo` there, or null (forbidden): owner runs, only the workspace's
 * own repository inside the configured organization (for a task run, only when that is one of its own task's Gitea
 * repositories or the task's scratch repository), and `write` only with workspace access `rw`. Throws when the run is
 * entitled but the server has no Gitea configured.
 */
function giteaAccess(deps: AppDeps, run: typeof runs.$inferSelect, repo: string, access: "read" | "write"): GiteaConfig | null {
  const ws = run.definition.workspace;
  if (run.trust !== "owner") return null;
  if (ws.kind !== "github_repo" || ws.host !== "gitea" || repo.toLowerCase() !== ws.repo.toLowerCase()) return null;
  if (run.taskId !== null) {
    const task = deps.tasks.get(run.taskId);
    if (!task) return null;
    if (!isTaskScratchWorkspace(task, ws) && !task.settings.repos.some((r) => sameRepo(taskRepoRef(r), ws))) return null;
  }
  if (access === "write" && ws.access !== "rw") return null;
  const config = deps.config.gitea;
  if (!config || !deps.gitea) throw new Error(GITEA_NOT_CONFIGURED);
  // Checked when the run was created too, but the server config may have changed since.
  return giteaWorkspaceError(config, ws) === null ? config : null;
}

/**
 * Answers a runner-initiated RPC; only the runner holding the (non-terminal) run may call.
 * - `github.token` `read`: owner runs, or untrusted runs for their own PR repository.
 * - `github.token` `write` and `github.createPullRequest`: owner runs only.
 * - Task runs (`runs.taskId`): `github.token` and `github.createPullRequest` only for the task's repos. The runner
 *   derives the repo from the clone's `origin`, so a workspace that is some other clone inside a task repo path
 *   must not reach outside the task (and around the manager's merge rules).
 * - `github_repo` runs: `github.token` and `github.createPullRequest` only for the workspace's own repository, and
 *   no `write` token when its access is `ro`; neither at all when the workspace is on Gitea.
 * - `gitea.token` and `gitea.createPullRequest`: only for the Gitea workspace of the run, which for a task run must be
 *   one of its task's repositories or the task's scratch repository (`giteaAccess`).
 * - `github.createComment`: a `github_comment` step of the run; the target issue/PR comes from the run's stored inputs.
 *   An issue on Gitea takes an owner run.
 * - `assistant.tool`: a user tool call of an assistant run, as the user of its stored conversation (`AssistantService`).
 * - `manager.tool`: a manager run's tool call, authorized and dispatched by `manager-tools.ts`.
 * Everything else gets `forbidden`.
 */
export async function handleRunnerRpc(deps: AppDeps, runnerId: string, call: RunnerRpcCall): Promise<RpcResult> {
  const { rpcId } = call;
  const forbidden: RpcResult = { t: "rpc.result", rpcId, ok: false, error: "forbidden" };
  const run = deps.runs.get(call.params.runId);
  if (!run || run.runnerId !== runnerId || isTerminal(run.status)) return forbidden;
  // An assistant works on no repository: whatever it does goes through the user tools, their policy and confirmations.
  if (run.role === "assistant" && call.method !== "assistant.tool") return forbidden;
  const gh = run.github;
  // Null for runs outside any task; a task that is gone leaves no repo allowed.
  const taskRepos = run.taskId === null ? null : (deps.tasks.get(run.taskId)?.settings.repos ?? []);
  const taskAllows = (ref: RepoRef) => taskRepos === null || taskRepos.some((r) => sameRepo(taskRepoRef(r), ref));
  // The `github.*` calls name a GitHub repository: a Gitea task repository of the same name allows nothing there.
  const repoAllowed = (repo: string) => taskAllows({ host: "github", repo });
  const ws = run.definition.workspace;
  // A `github_repo` run works on one repository: GitHub tokens and PRs for any other are out of its scope, and so is
  // the GitHub repository that happens to share its Gitea repository's name.
  const workspaceRepoAllowed = (repo: string) =>
    ws.kind !== "github_repo" || sameRepo(ws, { host: "github", repo });
  try {
    switch (call.method) {
      case "manager.tool": {
        try {
          const result = await dispatchManagerTool(deps, call.params.runId, call.params.call);
          return { t: "rpc.result", rpcId, ok: true, result };
        } catch (err) {
          if (!(err instanceof ManagerToolError)) throw err;
          return { t: "rpc.result", rpcId, ok: false, error: err.message };
        }
      }
      case "assistant.tool": {
        const out = await deps.assistant.callTool(run.id, call.params.name, call.params.args);
        if (!out) return forbidden;
        return out.ok ? { t: "rpc.result", rpcId, ok: true, result: { text: out.text } } : { t: "rpc.result", rpcId, ok: false, error: out.error };
      }
      case "github.token": {
        const { repo, access } = call.params;
        const ownRepo = gh !== null && repo.toLowerCase() === gh.repo.toLowerCase();
        const allowed = run.trust === "owner" || (access === "read" && ownRepo);
        if (!allowed || !repoAllowed(repo) || !workspaceRepoAllowed(repo)) return forbidden;
        if (ws.kind === "github_repo" && ws.access === "ro" && access !== "read") return forbidden;
        const token = await deps.credentials.tokenFor(repo, access, ownRepo ? gh?.installationId : undefined);
        return { t: "rpc.result", rpcId, ok: true, result: { token } };
      }
      case "github.createPullRequest": {
        if (run.trust !== "owner") return forbidden;
        const { repo, head, base, title, body, draft } = call.params;
        if (!repoAllowed(repo) || !workspaceRepoAllowed(repo)) return forbidden;
        if (ws.kind === "github_repo" && ws.access === "ro") return forbidden;
        const api = await repoApi(deps, { host: "github", repo }, "write");
        const result = await ensurePullRequest(api, { head, base, title, body, draft });
        return { t: "rpc.result", rpcId, ok: true, result };
      }
      case "github.createComment": {
        const step = run.definition.steps.find((s) => s.id === call.params.stepId);
        if (step?.kind !== "github_comment") return forbidden;
        const def = run.definition.inputs.find((i) => i.key === step.target);
        const target = run.inputs[step.target] as (RepoRef & { number: number }) | null | undefined;
        if (!def || !target) throw new Error(`Input "${step.target}" has no issue or pull request`);
        if (!taskAllows(target)) return forbidden;
        const text = call.params.body.trim();
        if (target.host === "gitea") {
          if (run.trust !== "owner") return forbidden;
          const api = await repoApi(deps, target, "comment");
          // The target may be a pull request, whose comments may close issues on its merge like its body does.
          const body = neutralizeMentions(run.taskId !== null ? neutralizeClosingKeywords(text) : text, MAX_COMMENT_CHARS);
          return { t: "rpc.result", rpcId, ok: true, result: await api.createIssueComment(target.number, body) };
        }
        const body = neutralizeMentions(text, MAX_COMMENT_CHARS);
        const ownRepo = gh !== null && target.repo.toLowerCase() === gh.repo.toLowerCase();
        // PR conversations take pull_requests write (the reporting token); issues need issues write.
        const access = def.type === "github_pull_request" ? "report" : "comment";
        const token = await deps.credentials.tokenFor(target.repo, access, ownRepo ? gh?.installationId : undefined);
        const result = await deps.github.createIssueComment(token, target.repo, target.number, body);
        return { t: "rpc.result", rpcId, ok: true, result };
      }
      case "gitea.token": {
        const { repo, access } = call.params;
        const gitea = giteaAccess(deps, run, repo, access);
        if (!gitea) return forbidden;
        // Gitea tokens cannot be limited to a repository: this one reaches everything its Gitea user can, for `read`
        // calls too. Only the checks above tie it to the run, so the runner must keep it out of the sandbox.
        const result: GiteaTokenResult = { token: gitea.token, url: gitea.url };
        return { t: "rpc.result", rpcId, ok: true, result };
      }
      case "gitea.createPullRequest": {
        const { repo, head, base, title, body, draft } = call.params;
        if (!giteaAccess(deps, run, repo, "write")) return forbidden;
        const api = await repoApi(deps, { host: "gitea", repo }, "write");
        // Gitea closes the issues a pull request names on a merge into any branch: on the integration branch that is
        // before the final pull request, which names them itself (`open_final_pr`), is reviewed.
        const text = run.taskId !== null && base === integrationBranch(run.taskId) ? neutralizeClosingKeywords : (s: string) => s;
        const result = await ensurePullRequest(api, { head, base, title: text(title), body: text(body), draft });
        return { t: "rpc.result", rpcId, ok: true, result };
      }
    }
  } catch (err) {
    return { t: "rpc.result", rpcId, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** One authenticated runner connection. Transport-agnostic so tests can drive it directly. */
export class RunnerSession {
  private attached = false;

  constructor(
    private readonly deps: AppDeps,
    readonly runnerId: string,
    private readonly link: RunnerLink,
  ) {}

  private send(msg: ServerMessage): void {
    this.link.send(msg);
  }

  private touch(): void {
    this.deps.db.update(runners).set({ lastSeenAt: Date.now() }).where(eq(runners.id, this.runnerId)).run();
  }

  /** Per non-terminal run held by this runner: highest persisted seq (0 when none). */
  lastAckedSeq(): Record<string, number> {
    const rows = this.deps.db
      .select({ runId: runs.id, seq: max(runEvents.seq) })
      .from(runs)
      .leftJoin(runEvents, eq(runEvents.runId, runs.id))
      .where(and(eq(runs.runnerId, this.runnerId), inArray(runs.status, [...ACTIVE_STATUSES])))
      .groupBy(runs.id)
      .all();
    return Object.fromEntries(rows.map((r) => [r.runId, r.seq ?? 0]));
  }

  /** Parses and dispatches one text frame. Invalid frames are logged and dropped. */
  async handle(raw: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      console.warn(`[runner ${this.runnerId}] dropped non-JSON frame`);
      return;
    }
    const parsed = RunnerMessage.safeParse(json);
    if (!parsed.success) {
      const t = (json as { t?: unknown } | null)?.t;
      console.warn(`[runner ${this.runnerId}] dropped invalid ${String(t)} message: ${parsed.error.issues[0]?.message}`);
      return;
    }
    await this.dispatch(parsed.data);
  }

  async dispatch(msg: RunnerMessage): Promise<void> {
    const { deps } = this;
    switch (msg.t) {
      case "hello": {
        if (msg.runnerId !== this.runnerId) {
          console.warn(`[runner ${this.runnerId}] hello.runnerId "${msg.runnerId}" differs from the token's runner id`);
        }
        const row = deps.db
          .update(runners)
          .set({ capabilities: msg.capabilities, lastSeenAt: Date.now() })
          .where(eq(runners.id, this.runnerId))
          .returning({ id: runners.id })
          .all();
        // The runner was deleted after this socket authenticated: don't let the stale link sit in the hub.
        if (row.length === 0) {
          this.close();
          this.link.close(4401, "unauthorized");
          return;
        }
        if (!this.attached) {
          deps.hub.attachRunner(this.runnerId, this.link);
          this.attached = true;
        }
        // No jobs until the runner has replayed its outbox in answer to this welcome (`replayed`).
        deps.hub.setReplayed(this.link, false);
        this.send({ t: "welcome", lastAckedSeq: this.lastAckedSeq() });
        console.log(`[runner ${this.runnerId}] hello v${msg.version}, labels=${msg.capabilities.labels.join(",") || "-"}`);
        return;
      }
      case "replayed":
        if (!this.attached) return;
        deps.hub.setReplayed(this.link, true);
        // Re-send the unacked inbox of every manager and assistant run this runner holds (at-least-once delivery).
        deps.manager.onRunnerReplayed(this.runnerId);
        deps.assistant.onRunnerReplayed(this.runnerId);
        deps.scheduler.kick();
        return;
      case "ping":
        this.touch();
        this.send({ t: "pong" });
        return;
      case "job.accepted":
        console.log(`[runner ${this.runnerId}] accepted run ${msg.runId}`);
        return;
      case "job.rejected": {
        if (!this.holds(msg.runId)) return;
        console.warn(`[runner ${this.runnerId}] rejected run ${msg.runId}: ${msg.reason}`);
        if (msg.retryable) {
          // No slot on the runner yet (a job the server already ended is still winding down there): back to the
          // queue, not failed. No kick: the periodic one (or the runner's `job.finished` freeing the slot) retries,
          // so a busy runner is not asked again in a tight loop.
          const requeued = deps.db
            .update(runs)
            .set({ status: "queued", runnerId: null })
            .where(and(eq(runs.id, msg.runId), eq(runs.runnerId, this.runnerId), eq(runs.status, "assigned")))
            .returning({ id: runs.id })
            .all();
          if (requeued.length > 0) {
            deps.hub.publishRunChange(msg.runId);
            return;
          }
        }
        deps.runs.terminate(msg.runId, "failed", msg.reason);
        deps.scheduler.kick();
        return;
      }
      case "job.events": {
        const events = msg.events.filter((e) => e.runId === msg.runId);
        if (events.length === 0) return;
        // Events for runs this runner does not hold are acked (so the outbox drains) but not stored.
        if (!this.holds(msg.runId)) {
          this.send({ t: "job.ack", runId: msg.runId, seq: events.reduce((m, e) => Math.max(m, e.seq), 0) });
          return;
        }
        deps.manager.ackConsumed(msg.runId, events);
        deps.assistant.ackConsumed(msg.runId, events);
        this.send({ t: "job.ack", runId: msg.runId, seq: deps.runs.ingest(msg.runId, events) });
        return;
      }
      case "job.finished": {
        if (!this.holds(msg.runId)) return;
        deps.runs.finish(msg.runId, msg.status, msg.error);
        deps.scheduler.kick();
        return;
      }
      case "rpc.result": {
        deps.hub.resolveRpc(this.runnerId, msg.rpcId, msg.ok ? { ok: true, result: msg.result } : { ok: false, error: msg.error });
        return;
      }
      case "rpc.call": {
        this.send(await handleRunnerRpc(deps, this.runnerId, msg));
        return;
      }
    }
  }

  private holds(runId: string): boolean {
    const run = this.deps.runs.get(runId);
    if (run?.runnerId === this.runnerId) return true;
    console.warn(`[runner ${this.runnerId}] message for run ${runId} it does not hold`);
    return false;
  }

  close(): void {
    if (this.attached) this.deps.hub.detachRunner(this.runnerId, this.link);
    this.attached = false;
  }
}

export function registerRunnerWs(app: Hono, deps: AppDeps): void {
  app.get(
    "/runner/ws",
    upgradeWebSocket((c) => {
      const runnerId = authenticateRunner(deps, c.req.header("authorization"));
      let session: RunnerSession | null = null;
      return {
        onOpen(_evt, ws) {
          if (!runnerId) {
            ws.close(4401, "unauthorized");
            return;
          }
          session = new RunnerSession(deps, runnerId, {
            send: (msg) => ws.send(JSON.stringify(msg)),
            close: (code, reason) => ws.close(code, reason),
          });
          console.log(`[runner ${runnerId}] connected`);
        },
        onMessage(evt) {
          if (!session || typeof evt.data !== "string") return;
          session.handle(evt.data).catch((err) => console.error(`[runner ${runnerId}] handler failed:`, err));
        },
        onClose() {
          if (!session) return;
          session.close();
          console.log(`[runner ${runnerId}] disconnected`);
        },
      };
    }),
  );
}
