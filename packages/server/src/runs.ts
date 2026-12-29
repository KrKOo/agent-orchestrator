import {
  branchBlocks,
  conditionBranches,
  type HarnessModels,
  RETRYABLE_STATUSES,
  TERMINAL_STATUSES,
  type RunEvent,
  type RunStatus,
  workspaceHeldByRunner,
} from "@orch/protocol";
import { and, eq, gte, isNull, lt, max } from "drizzle-orm";
import { schema, type Db, type Tx } from "./db";
import type { Hub } from "./hub";

const { runs, runSteps, runEvents, findings } = schema;

type RunRecord = typeof schema.runs.$inferSelect;

export const isTerminal = (s: RunStatus): boolean => TERMINAL_STATUSES.includes(s);

export type CancelOutcome = "not_found" | "already_terminal" | "cancelled" | "requested";

/** How long a runner gets to report a requested cancel before the server marks the run cancelled itself. */
export const CANCEL_GRACE_MS = 30_000;

export type RetryOutcome =
  | { ok: true; error?: undefined }
  | { ok: false; error: "not_found" | "not_retryable" | "bad_step" | "unfinished_steps" | "mid_skipped_branch" };

/** Persistence + projection of run events, and server-side run state changes. */
export class RunService {
  private readonly cancelTimers = new Map<string, Timer>();
  /** Per run: tail of its serialized model switches (task updates and run-page switches share one order). */
  private readonly modelSwitchChains = new Map<string, Promise<unknown>>();
  /** Decides whether a `run.models` event may update the stored definition (task-level manager switches gate it). */
  private modelEventGate: ((runId: string, models: HarnessModels) => boolean) | null = null;
  /** Called after `finish` marks a run terminal without a `run.status` event (task model-switch cleanup). */
  private finishListener: ((runId: string) => void) | null = null;

  constructor(
    readonly db: Db,
    readonly hub: Hub,
  ) {}

  /** Wired by app.ts so a task-level model switch's RPC outcome, not an early event, owns the manager definition. */
  setModelEventGate(fn: (runId: string, models: HarnessModels) => boolean): void {
    this.modelEventGate = fn;
  }

  /** Wired by app.ts so a manager ended only by `job.finished` drops its pending task model-switch state. */
  setFinishListener(fn: (runId: string) => void): void {
    this.finishListener = fn;
  }

  /** Runs `fn` after every earlier model switch of `runId` settled, so an older RPC cannot overwrite a newer choice. */
  serializeModelSwitch<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.modelSwitchChains.get(runId) ?? Promise.resolve()).then(fn);
    const tail = next.catch(() => {});
    this.modelSwitchChains.set(runId, tail);
    void tail.then(() => {
      if (this.modelSwitchChains.get(runId) === tail) this.modelSwitchChains.delete(runId);
    });
    return next;
  }

  get(runId: string): RunRecord | undefined {
    return this.db.select().from(runs).where(eq(runs.id, runId)).get();
  }

  maxSeq(runId: string): number {
    const row = this.db.select({ seq: max(runEvents.seq) }).from(runEvents).where(eq(runEvents.runId, runId)).get();
    return row?.seq ?? 0;
  }

  /**
   * Inserts runner events (duplicates by `(runId, seq)` ignored), projects and broadcasts the new ones.
   * A `run.pushed` whose seq a server-made event took (`collidedPush`) is projected without being stored.
   * Returns the highest seq in the batch (persisted either now or earlier), for `job.ack`.
   */
  ingest(runId: string, events: RunEvent[]): number {
    const fresh = this.db.transaction((tx) => {
      const out: RunEvent[] = [];
      for (const ev of [...events].sort((a, b) => a.seq - b.seq)) {
        const inserted = tx
          .insert(runEvents)
          .values({ runId, seq: ev.seq, ts: ev.ts, stepId: ev.stepId ?? null, type: ev.type, payload: ev.payload })
          .onConflictDoNothing()
          .returning({ seq: runEvents.seq })
          .all();
        if (inserted.length === 0) {
          if (this.collidedPush(tx, runId, ev)) this.project(tx, ev);
          continue;
        }
        this.project(tx, ev);
        out.push(ev);
      }
      return out;
    });
    for (const ev of fresh) {
      if (ev.type === "run.status" && isTerminal(ev.payload.status)) this.clearCancelTimer(runId);
      this.hub.publish(ev);
    }
    return events.reduce((m, e) => Math.max(m, e.seq), 0);
  }

  /**
   * Whether `ev`, whose seq is already stored, is a `run.pushed` that was never recorded: a server-made event
   * (`terminate`, e.g. `runner_lost`) takes `maxSeq + 1`, which can be the seq of a push still in the runner's outbox.
   * Dropping it would leave a retry on another runner without the sha it needs to replace the branch. A stored push at
   * this seq makes `ev` a plain duplicate; one at a later seq is newer and must not be undone by a re-sent batch.
   */
  private collidedPush(tx: Tx, runId: string, ev: RunEvent): boolean {
    if (ev.type !== "run.pushed") return false;
    const recorded = tx
      .select({ seq: runEvents.seq })
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), eq(runEvents.type, "run.pushed"), gte(runEvents.seq, ev.seq)))
      .limit(1)
      .get();
    return recorded === undefined;
  }

  /** Server-originated `run.status` for a terminal transition the runner will not report (reject, lost, offline cancel). */
  terminate(runId: string, status: "failed" | "cancelled", error?: string): void {
    this.clearCancelTimer(runId);
    const run = this.get(runId);
    if (!run || isTerminal(run.status)) return;
    const ev: RunEvent = {
      runId,
      seq: this.maxSeq(runId) + 1,
      ts: Date.now(),
      type: "run.status",
      payload: error === undefined ? { status } : { status, error },
    };
    this.ingest(runId, [ev]);
  }

  /** `job.finished`: make the run terminal without inventing an event (the runner's final events may still be in flight). */
  finish(runId: string, status: RunStatus, error?: string): void {
    this.clearCancelTimer(runId);
    const run = this.get(runId);
    if (!run || isTerminal(run.status)) return;
    const final: RunStatus = isTerminal(status) ? status : "failed";
    const err = error ?? (final === status ? undefined : `runner finished with non-terminal status ${status}`);
    this.db.transaction((tx) => this.markTerminal(tx, run, final, Date.now(), err));
    this.hub.publishRunChange(runId);
    this.finishListener?.(runId);
  }

  /**
   * Moves a `failed` or `cancelled` run back to `queued` so the scheduler re-dispatches it: steps `idx >= fromStepIdx`
   * reset to pending, earlier steps keep their outputs, and the step cursor travels with the run.
   * Resuming a runner-held workspace (`local_path`, `github_repo`) past step 1 pins the run to the previous runner
   * (it holds the worktree or run repo).
   * Appends the server-invented `run.status {status: "queued"}` event so the transcript stays one run.
   */
  retry(runId: string, fromStepIdx: number): RetryOutcome {
    const run = this.get(runId);
    if (!run) return { ok: false, error: "not_found" };
    if (!RETRYABLE_STATUSES.includes(run.status)) return { ok: false, error: "not_retryable" };
    if (fromStepIdx < 0 || fromStepIdx >= run.definition.steps.length) return { ok: false, error: "bad_step" };
    const prior = this.db
      .select({ idx: runSteps.idx, status: runSteps.status, structured: runSteps.structured })
      .from(runSteps)
      .where(eq(runSteps.runId, runId))
      .all();
    if (prior.some((s) => s.idx < fromStepIdx && s.status !== "succeeded" && s.status !== "skipped"))
      return { ok: false, error: "unfinished_steps" };
    // A branch the previous attempt did not take never ran: starting past its first step would run the rest
    // of it without the earlier branch steps' outputs (templates would silently read empty values).
    const midSkipped = branchBlocks(conditionBranches(run.definition)).some((b) => {
      if (fromStepIdx <= b.start || fromStepIdx > b.end) return false;
      const taken = (prior.find((s) => s.idx === b.cond)?.structured as { branch?: unknown } | null | undefined)?.branch;
      return taken !== b.branch;
    });
    if (midSkipped) return { ok: false, error: "mid_skipped_branch" };
    const ev: RunEvent = {
      runId,
      seq: this.maxSeq(runId) + 1,
      ts: Date.now(),
      type: "run.status",
      payload: { status: "queued", resumeFromStepId: run.definition.steps[fromStepIdx]!.id },
    };
    this.db.transaction((tx) => {
      tx.update(runSteps)
        .set({ status: "pending", output: null, structured: null, startedAt: null, finishedAt: null })
        .where(and(eq(runSteps.runId, runId), gte(runSteps.idx, fromStepIdx)))
        .run();
      const resumeRunnerId = fromStepIdx > 0 && workspaceHeldByRunner(run.definition.workspace) ? run.runnerId : null;
      tx.update(runs)
        .set({ status: "queued", runnerId: null, error: null, finishedAt: null, resumeFrom: fromStepIdx, resumeRunnerId })
        .where(eq(runs.id, runId))
        .run();
      tx.insert(runEvents).values({ runId, seq: ev.seq, ts: ev.ts, type: ev.type, payload: ev.payload }).run();
      this.project(tx, ev);
    });
    this.hub.publish(ev);
    return { ok: true };
  }

  /**
   * Runs without a live runner are cancelled immediately. Otherwise the holding runner gets `job.cancel`
   * and reports the outcome; if it has not within the grace period, the server marks the run cancelled.
   */
  cancel(runId: string): CancelOutcome {
    const run = this.get(runId);
    if (!run) return "not_found";
    if (isTerminal(run.status)) return "already_terminal";
    if (run.runnerId === null || !this.hub.sendToRunner(run.runnerId, { t: "job.cancel", runId })) {
      this.terminate(runId, "cancelled");
      return "cancelled";
    }
    if (!this.cancelTimers.has(runId)) {
      const timer = setTimeout(() => {
        this.cancelTimers.delete(runId);
        this.terminate(runId, "cancelled", "runner did not confirm cancellation");
      }, CANCEL_GRACE_MS);
      this.cancelTimers.set(runId, timer);
    }
    return "requested";
  }

  private clearCancelTimer(runId: string): void {
    clearTimeout(this.cancelTimers.get(runId));
    this.cancelTimers.delete(runId);
  }

  private project(tx: Tx, ev: RunEvent): void {
    switch (ev.type) {
      case "run.status": {
        const run = tx.select().from(runs).where(eq(runs.id, ev.runId)).get();
        if (!run) return;
        const { status, error, workspace } = ev.payload;
        // The workspace outlives status changes: it is where the modified code sits for review,
        // so late events (after job.finished marked the run terminal) still record it. First one wins.
        if (run.workspace === null && workspace !== undefined) {
          tx.update(runs).set({ workspace }).where(eq(runs.id, run.id)).run();
        }
        if (isTerminal(run.status)) return;
        if (isTerminal(status)) {
          this.markTerminal(tx, run, status, ev.ts, error);
          return;
        }
        tx.update(runs)
          .set({ status, ...(status === "running" && run.startedAt === null ? { startedAt: ev.ts } : {}) })
          .where(eq(runs.id, run.id))
          .run();
        return;
      }
      case "step.started": {
        if (ev.stepId === undefined) return;
        const run = tx.select({ definition: runs.definition }).from(runs).where(eq(runs.id, ev.runId)).get();
        const idx = run ? run.definition.steps.findIndex((s) => s.id === ev.stepId) : -1;
        const fields = { status: "running" as const, startedAt: ev.ts };
        tx.insert(runSteps)
          .values({ runId: ev.runId, stepId: ev.stepId, idx, ...fields, output: null, structured: null, finishedAt: null })
          .onConflictDoUpdate({
            target: [runSteps.runId, runSteps.stepId],
            // A re-run inside a loop starts over: clear the previous attempt's output, not just the status.
            set: { ...fields, output: null, structured: null, finishedAt: null },
          })
          .run();
        return;
      }
      case "step.finished": {
        if (ev.stepId === undefined) return;
        const run = tx.select({ definition: runs.definition }).from(runs).where(eq(runs.id, ev.runId)).get();
        const idx = run ? run.definition.steps.findIndex((s) => s.id === ev.stepId) : -1;
        const fields = {
          status: ev.payload.status,
          output: ev.payload.output ?? null,
          structured: ev.payload.structured ?? null,
          finishedAt: ev.ts,
        };
        tx.insert(runSteps)
          .values({ runId: ev.runId, stepId: ev.stepId, idx, ...fields })
          .onConflictDoUpdate({ target: [runSteps.runId, runSteps.stepId], set: fields })
          .run();
        return;
      }
      case "loop.repeat": {
        // The loop jumps back to `to`: body rows from `to` up to (not including) the loop step go
        // pending again for the new iteration. Ids resolve against the run's own run_steps rows;
        // ignore when either endpoint is missing (unknown step id or no rows for this run yet).
        const rows = tx
          .select({ stepId: runSteps.stepId, idx: runSteps.idx })
          .from(runSteps)
          .where(eq(runSteps.runId, ev.runId))
          .all();
        const toIdx = rows.find((r) => r.stepId === ev.payload.toStepId)?.idx;
        const loopIdx = ev.stepId === undefined ? undefined : rows.find((r) => r.stepId === ev.stepId)?.idx;
        if (toIdx === undefined || loopIdx === undefined) return;
        tx.update(runSteps)
          .set({ status: "pending", output: null, structured: null, startedAt: null, finishedAt: null })
          .where(and(eq(runSteps.runId, ev.runId), gte(runSteps.idx, toIdx), lt(runSteps.idx, loopIdx)))
          .run();
        return;
      }
      case "finding": {
        const f = ev.payload;
        tx.insert(findings)
          .values({
            runId: ev.runId,
            stepId: ev.stepId ?? "",
            file: f.file,
            line: f.line,
            endLine: f.endLine ?? null,
            severity: f.severity,
            message: f.message,
            ruleId: f.ruleId ?? null,
          })
          .run();
        return;
      }
      case "run.name": {
        // First write wins: manual names are never overwritten, duplicate events are no-ops.
        tx.update(runs).set({ name: ev.payload.name }).where(and(eq(runs.id, ev.runId), isNull(runs.name))).run();
        return;
      }
      case "run.models": {
        // The runner's record of a switch it applied: the stored models follow even when the API call that asked for
        // it timed out or lost the runner after sending. Replaces the whole set, so replays and duplicates are no-ops.
        // A finished run keeps its models: a late or replayed event must not undo a switch saved for its retry.
        // A task-level switch gates this while its RPC is in flight and for models of a failed switch: the RPC outcome
        // writes the definition on success, and an error leaves the previous definition unchanged.
        if (this.modelEventGate && !this.modelEventGate(ev.runId, ev.payload.models)) return;
        const run = tx.select({ definition: runs.definition, status: runs.status }).from(runs).where(eq(runs.id, ev.runId)).get();
        if (!run || isTerminal(run.status)) return;
        const harness = { id: run.definition.harness.id, ...ev.payload.models };
        tx.update(runs).set({ definition: { ...run.definition, harness } }).where(eq(runs.id, ev.runId)).run();
        return;
      }
      case "run.pushed":
        // Latest wins, on a finished run too: the push happened, and a retry needs the sha to replace that branch.
        tx.update(runs).set({ pushedHead: ev.payload }).where(eq(runs.id, ev.runId)).run();
        return;
      default:
        return;
    }
  }

  private markTerminal(tx: Tx, run: RunRecord, status: RunStatus, ts: number, error: string | undefined): void {
    tx.update(runs)
      .set({ status, finishedAt: ts, resumeFrom: null, resumeRunnerId: null, ...(error === undefined ? {} : { error }) })
      .where(eq(runs.id, run.id))
      .run();
    // A step still marked running was interrupted. Late `step.finished` events from the runner still overwrite this.
    if (status === "succeeded") return;
    tx.update(runSteps)
      .set({ status: status === "cancelled" ? "cancelled" : "failed", finishedAt: ts })
      .where(and(eq(runSteps.runId, run.id), eq(runSteps.status, "running")))
      .run();
  }
}
