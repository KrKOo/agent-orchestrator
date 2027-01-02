// The live `!dashboard` message: one for the whole bot, edited whenever something it shows changes. Edits go out from a
// timer of their own, never through the rooms' send queues, so they cannot delay a reply. At most one is in flight;
// changes only mark the view as stale, and the next edit reads the state as it is then, so the last change of a burst
// is always shown. The record in `matrix_state` lets a restarted server go on with the message.
import type { RunEvent } from "@orch/protocol";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { schema, type Tx } from "./db";
import type { AppDeps } from "./deps";
import { REQUEST_TYPES, RESOLVED_TYPES } from "./manager";
import { errorText, MatrixError, reconnectDelayMs } from "./matrix-client";
import { dashboardData } from "./matrix-data";
import type { MessageChunk } from "./matrix-format";
import { DASHBOARD_CLOSED, dashboardView } from "./matrix-view";

const { matrixState } = schema;

/** `matrix_state` key of the live message, of replaced ones whose last edit is still due, and of posts without an answer yet. */
const DASHBOARD_KEY = "dashboard";
const Target = z.object({ roomId: z.string(), eventId: z.string() });
type Target = z.infer<typeof Target>;
/** A `!dashboard` call whose message may or may not be in the room. `replaced`: a newer call was posted before it. */
const PendingPost = z.object({ roomId: z.string(), txnId: z.string(), replaced: z.boolean() });
/** `pending`: oldest call first. */
const DashboardState = z.object({ live: Target.nullable(), closing: z.array(Target), pending: z.array(PendingPost) });
type DashboardState = z.infer<typeof DashboardState>;

/** Changes within this time after the first one go into the same edit. */
export const COALESCE_MS = 1_000;
/**
 * Pause after every edit, and between two looks at the state. Homeservers limit how often a user may send (Synapse by
 * default to one event per 5 s on average), and the bot's replies count against the same limit.
 */
export const EDIT_INTERVAL_MS = 10_000;
/** Longest backoff between tries of a failing edit or post. */
const RETRY_MAX_MS = 2 * 60_000;
/** `setTimeout` fires at once for longer delays; the timer is then set again. */
const TIMER_MAX_MS = 2 ** 31 - 1;

/** The run events that can change what the dashboard shows. Not `loop.repeat`: it resets finished steps, and `step.started` follows. */
const SHOWN_EVENTS: ReadonlySet<RunEvent["type"]> = new Set([
  "run.status",
  "run.name",
  "step.started",
  "step.finished",
  ...REQUEST_TYPES,
  ...RESOLVED_TYPES,
]);

export interface Clock {
  /** Epoch ms, for what is shown. */
  now(): number;
  /** Ms since some fixed point, for deadlines: goes on evenly when the host's clock is set. */
  monotonic(): number;
  /** Calls `fn` once after `ms`; returns the function that cancels it. */
  after(ms: number, fn: () => void): () => void;
}

export const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  monotonic: () => performance.now(),
  after(ms, fn) {
    const timer = setTimeout(fn, Math.min(ms, TIMER_MAX_MS));
    return () => clearTimeout(timer);
  },
};

/** A replaced message whose last edit is due at `dueAt`. */
interface Closing extends Target {
  tries: number;
  dueAt: number;
}

interface Pending extends z.infer<typeof PendingPost> {
  /** Its room's send queue still has it; else the timer posts it at `dueAt`. */
  queued: boolean;
  tries: number;
  dueAt: number;
}

/** One try each; both reject with the client's error. */
export interface Messenger {
  /** Resolves to the event id, of the earlier message when `txnId` was used before. */
  post(roomId: string, message: MessageChunk, txnId: string): Promise<string>;
  /** Replaces the text of a message. */
  edit(target: Target, message: MessageChunk): Promise<unknown>;
}

/**
 * Whether the homeserver refuses the message for good: the edited one is unknown, or the bot left the room or may not
 * write there. A 401 is about the access token and `M_RESOURCE_LIMIT_EXCEEDED` (a 403) about a limit of the whole
 * homeserver: an admin can fix both, and neither is about the message. An answer without a Matrix error code comes from
 * a proxy, for example while the homeserver restarts.
 */
export function isRefused(err: unknown): boolean {
  return refusal(err) && err.errcode !== undefined && err.errcode !== "M_RESOURCE_LIMIT_EXCEEDED";
}

/** Whether a proxy refuses the message: it may only be busy, or reject this content every time. */
export function isBlocked(err: unknown): boolean {
  return refusal(err) && err.errcode === undefined;
}

function refusal(err: unknown): err is MatrixError {
  return err instanceof MatrixError && err.status >= 400 && err.status < 500 && ![401, 408, 429].includes(err.status);
}

/** The wait after `failures` earlier failures in a row and `err`. */
function retryDelayMs(err: unknown, failures: number): number {
  return reconnectDelayMs(err, Math.min(EDIT_INTERVAL_MS * 2 ** failures, RETRY_MAX_MS));
}

export class MatrixDashboard {
  private live: Target | null = null;
  private closing: Closing[] = [];
  /** Oldest call first. */
  private pending: Pending[] = [];
  /** What the live message shows (`dashboardView`'s key); null when unknown, for example after an edit that may have landed. */
  private shown: string | null = null;
  /** When to compare the live message with the current state; null while nothing changed. */
  private refreshAt: number | null = null;
  /**
   * No change is looked at before this. Reading the state blocks the server while it goes through the events of all
   * running runs, so it is limited also when nothing shown changed and no edit follows.
   */
  private readableAt = 0;
  /** Failed edits of the live message since the last one that worked. */
  private failures = 0;
  /** No edit or repeated post starts before this, whatever it is about. */
  private notBefore = 0;
  private busy = false;
  private stopped = false;
  private cancelTimer: (() => void) | null = null;
  private unlisten: (() => void) | null = null;

  constructor(
    private readonly deps: Pick<AppDeps, "db" | "hub" | "tasks" | "manager">,
    private readonly messenger: Messenger,
    private readonly clock: Clock = SYSTEM_CLOCK,
  ) {}

  /** Goes on with the message of an earlier process: it is edited at once, since what it shows is unknown. */
  start(): void {
    this.stopped = false;
    const saved = this.load();
    const now = this.clock.monotonic();
    this.live = saved.live;
    this.closing = saved.closing.map((t) => ({ ...t, tries: 0, dueAt: now }));
    this.pending = saved.pending.map((p) => ({ ...p, queued: false, tries: 0, dueAt: now }));
    this.shown = null;
    this.failures = 0;
    this.refreshAt = this.live ? now : null;
    this.listen();
    this.schedule();
  }

  stop(): void {
    this.stopped = true;
    this.cancelTimer?.();
    this.cancelTimer = null;
    this.unlisten?.();
    this.unlisten = null;
  }

  /**
   * `!dashboard` in `roomId`; `record` commits with the pending post. The returned function posts the message with `post`
   * (which may retry, always with the given `txnId` and the message as of that try); the caller queues it like any reply.
   * Only once it is posted does it replace the live one. When it is unclear whether it was, the timer goes on trying,
   * outside the room's queue. Calls in several rooms may be posted out of order: the newest call wins.
   */
  open(roomId: string, post: (message: () => MessageChunk, txnId: string) => Promise<string>, record: (tx: Tx) => void): () => Promise<void> {
    const call: Pending = { roomId, txnId: ulid(), replaced: false, queued: true, tries: 0, dueAt: 0 };
    const pending = [...this.pending, call];
    this.deps.db.transaction((tx) => {
      this.write(tx, { live: this.live, closing: this.closing, pending });
      record(tx);
    });
    this.pending = pending;
    return async () => {
      // Stopped before its turn: the next start posts it.
      if (this.stopped || !this.pending.includes(call)) return;
      let key: string;
      let eventId: string;
      try {
        const next = this.render();
        key = next.key;
        eventId = await post(() => (call.replaced ? DASHBOARD_CLOSED : next.message), call.txnId);
      } catch (err) {
        return this.postFailed(call, err);
      }
      this.posted(call, eventId, key);
    };
  }

  /** The homeserver told the bot to send nothing for `waitMs`. The reply that waits for it goes first. */
  limited(waitMs: number): void {
    this.holdUntil(this.clock.monotonic() + waitMs + COALESCE_MS);
    this.schedule();
  }

  /** The message `eventId` was removed from its room. */
  redacted(roomId: string, eventId: string): void {
    const isTarget = (t: Target): boolean => t.roomId === roomId && t.eventId === eventId;
    if (this.live && isTarget(this.live)) this.forget("the message was removed");
    if (this.closing.some(isTarget)) this.setTargets(this.live, this.closing.filter((c) => !isTarget(c)));
  }

  /** `key`: what the message shows, null when unknown. */
  private posted(call: Pending, eventId: string, key: string | null): void {
    const at = this.pending.findIndex((p) => p.txnId === call.txnId);
    if (at < 0) return;
    const target: Target = { roomId: call.roomId, eventId };
    const { replaced } = this.pending[at]!;
    const old = replaced ? target : this.live;
    // Older calls may still turn out to be posted.
    for (const older of this.pending.slice(0, at)) older.replaced = true;
    this.pending = this.pending.toSpliced(at, 1);
    if (old) this.closing = [...this.closing, { ...old, tries: 0, dueAt: this.clock.monotonic() }];
    if (!replaced) {
      this.live = target;
      this.shown = key;
      this.failures = 0;
      // Also drops a retry of the replaced message; the state may have changed while the new one was sent.
      this.refreshAt = null;
      this.listen();
      this.touch();
    }
    this.schedule();
    this.save();
  }

  private postFailed(call: Pending, err: unknown): void {
    // The next start posts it.
    if (this.stopped) return;
    if (isRefused(err)) {
      console.warn(`[matrix] posting a dashboard to ${call.roomId} failed: ${errorText(err)}`);
      this.pending = this.pending.filter((p) => p.txnId !== call.txnId);
      this.save();
      return;
    }
    call.queued = false;
    call.dueAt = this.clock.monotonic() + retryDelayMs(err, call.tries++);
    console.warn(`[matrix] posting a dashboard to ${call.roomId} failed, will retry: ${errorText(err)}`);
    this.schedule();
  }

  /** Something shown may have changed. */
  private touch(): void {
    if (!this.live || this.refreshAt !== null) return;
    this.refreshAt = Math.max(this.clock.monotonic() + COALESCE_MS, this.readableAt);
    this.schedule();
  }

  private listen(): void {
    if (this.unlisten || this.stopped || !this.live) return;
    const { hub, tasks } = this.deps;
    // An assistant's run is a private chat: not even its activity shows.
    const shown = (runId: string) => tasks.run(runId)?.role !== "assistant";
    const off = [
      // `manager` items are the live transcript of the manager's turn.
      tasks.onItem((item) => {
        if (item.t !== "manager") this.touch();
      }),
      hub.onEvent((ev) => {
        if (SHOWN_EVENTS.has(ev.type) && shown(ev.runId)) this.touch();
      }),
      hub.onRunChange((runId) => {
        if (shown(runId)) this.touch();
      }),
    ];
    this.unlisten = () => {
      for (const fn of off) fn();
    };
  }

  /** The message as of now. */
  private render(): { key: string; message: MessageChunk } {
    const { tasks, details } = dashboardData(this.deps);
    return dashboardView(tasks, details, this.clock.now());
  }

  // ---- Edits ---------------------------------------------------------------------------------------

  /** What to send next and when it may start. Of those due at the same time, a post goes first: it replaces the live message. */
  private next(): { at: number; send: () => Promise<void> } | null {
    const { live, refreshAt } = this;
    const due = [
      ...this.pending.filter((p) => !p.queued).map((p) => ({ at: p.dueAt, send: () => this.repost(p) })).reverse(),
      ...(live && refreshAt !== null ? [{ at: refreshAt, send: () => this.refresh(live) }] : []),
      ...this.closing.map((c) => ({ at: c.dueAt, send: () => this.close(c) })),
    ].sort((a, b) => a.at - b.at)[0];
    return due ? { at: Math.max(due.at, this.notBefore), send: due.send } : null;
  }

  private schedule(): void {
    this.cancelTimer?.();
    this.cancelTimer = null;
    if (this.stopped || this.busy) return;
    const next = this.next();
    if (!next) return;
    this.cancelTimer = this.clock.after(Math.max(0, next.at - this.clock.monotonic()), () => {
      this.cancelTimer = null;
      void this.run();
    });
  }

  private async run(): Promise<void> {
    const next = this.next();
    if (next && next.at <= this.clock.monotonic()) {
      this.busy = true;
      try {
        await next.send();
      } catch (err) {
        // Not the homeserver: storing the record failed. What is in memory stays right.
        console.error("[matrix] updating the dashboard failed:", err);
      } finally {
        this.busy = false;
      }
    }
    this.schedule();
  }

  private async refresh(live: Target): Promise<void> {
    // Before the state is read: a change from here on asks for another edit.
    this.refreshAt = null;
    this.readableAt = this.clock.monotonic() + EDIT_INTERVAL_MS;
    let key: string;
    try {
      const next = this.render();
      key = next.key;
      if (key === this.shown) return;
      await this.send(() => this.messenger.edit(live, next.message));
    } catch (err) {
      // Replaced meanwhile: its last edit follows. Stopped: the next start edits it again.
      if (this.live !== live || this.stopped) return;
      if (isRefused(err)) return this.forget(errorText(err));
      // Only a 429 surely changed nothing.
      if (!(err instanceof MatrixError && err.status === 429)) this.shown = null;
      this.refreshAt = this.clock.monotonic() + retryDelayMs(err, this.failures++);
      console.warn(`[matrix] updating the dashboard failed, will retry: ${errorText(err)}`);
      return;
    }
    if (this.live !== live) return;
    this.shown = key;
    this.failures = 0;
  }

  /** The last edit of a replaced message. */
  private async close(target: Closing): Promise<void> {
    try {
      await this.send(() => this.messenger.edit(target, DASHBOARD_CLOSED));
    } catch (err) {
      if (this.stopped) return;
      const refused = isRefused(err);
      console.warn(`[matrix] the last edit of a replaced dashboard failed${refused ? "" : ", will retry"}: ${errorText(err)}`);
      if (!refused) {
        target.dueAt = this.clock.monotonic() + retryDelayMs(err, target.tries++);
        return;
      }
    }
    this.setTargets(this.live, this.closing.filter((c) => c !== target));
  }

  /**
   * Posts a message that may have been posted already: with the same `txnId` the homeserver then only returns its id. So
   * a replaced call gets its last edit in any case, although what is posted for it now says the same.
   */
  private async repost(call: Pending): Promise<void> {
    let eventId: string;
    try {
      const message = call.replaced ? DASHBOARD_CLOSED : this.render().message;
      eventId = await this.send(() => this.messenger.post(call.roomId, message, call.txnId));
    } catch (err) {
      return this.postFailed(call, err);
    }
    this.posted(call, eventId, null);
  }

  private async send<T>(request: () => Promise<T>): Promise<T> {
    let wait = EDIT_INTERVAL_MS;
    try {
      return await request();
    } catch (err) {
      // The limit is the bot's, so it holds for every message.
      wait = reconnectDelayMs(err, EDIT_INTERVAL_MS);
      throw err;
    } finally {
      this.holdUntil(this.clock.monotonic() + wait);
    }
  }

  /** Never earlier than before: a reply's 429 may have come while an edit was in flight. */
  private holdUntil(at: number): void {
    this.notBefore = Math.max(this.notBefore, at);
  }

  // ---- Record --------------------------------------------------------------------------------------

  private forget(reason: string): void {
    console.warn(`[matrix] the dashboard is no longer updated: ${reason}`);
    this.refreshAt = null;
    this.shown = null;
    this.unlisten?.();
    this.unlisten = null;
    this.setTargets(null, this.closing);
  }

  private setTargets(live: Target | null, closing: Closing[]): void {
    this.live = live;
    this.closing = closing;
    this.save();
  }

  private save(): void {
    const { live, closing, pending } = this;
    this.deps.db.transaction((tx) => this.write(tx, { live, closing, pending }));
  }

  private write(tx: Tx, state: DashboardState): void {
    // Parsed to store only the fields of the record.
    const value = JSON.stringify(DashboardState.parse(state));
    tx.insert(matrixState).values({ key: DASHBOARD_KEY, value }).onConflictDoUpdate({ target: matrixState.key, set: { value } }).run();
  }

  /** The saved record; a malformed one counts as none. */
  private load(): DashboardState {
    const row = this.deps.db.select().from(matrixState).where(eq(matrixState.key, DASHBOARD_KEY)).get();
    let raw: unknown;
    try {
      raw = JSON.parse(row?.value ?? "null");
    } catch {
      raw = undefined;
    }
    const saved = DashboardState.safeParse(raw);
    return saved.success ? saved.data : { live: null, closing: [], pending: [] };
  }
}
