// Manager runs (task agents, issue #34) and assistant runs: inbox queue + turn-prompt rendering + the loop over it.
// The loop reuses runJob's `agentTurn` for every turn (via `InboxLoopHost.turn`), so model switches,
// cancel handling and transcript streaming keep working; it replaces only the step loop. Inbox items
// arrive at-least-once (`manager.inbox`/`assistant.inbox` are re-sent until `manager.consumed`), so everything is
// deduped by seq.
import { type AssistantInboxItem, escapeTags, ORCH_EVENT_TAG, STOPPED_MESSAGE_TAG, type TaskMessage } from "@orch/protocol";

/** Idle exit: the run ends `succeeded` after this long without inbox items; the server respawns it. */
export const INBOX_IDLE_MS = 30 * 60_000;

/** The events the loop emits; job.ts envelopes them with runId/ts and the stepId of the run's one step. */
export type InboxLoopEvent =
  | { type: "step.started"; payload: { iteration?: number } }
  | { type: "step.finished"; payload: { status: "succeeded" | "failed" | "cancelled"; output?: string; error?: string } }
  | { type: "manager.reply"; payload: { text: string } }
  | { type: "manager.consumed"; payload: { upToSeq: number } };

/** What one agent turn reports back to the loop. */
export interface InboxTurn {
  text: string;
  /** The run was cancelled during the turn. */
  cancelled: boolean;
  /** The turn was stopped and took the agent with it: no further turn is possible. */
  ended?: boolean;
  /** The turn was stopped before its prompt went out: the agent knows nothing of it. */
  unsent?: boolean;
}

/** Callbacks the loop needs from runJob. */
export interface InboxLoopHost {
  /** Emits under the run's step (runId/ts/stepId envelopes already applied). */
  emit(body: InboxLoopEvent): void;
  /**
   * One prompt turn in the run's ACP session. Throws on failure; `cancelled` on a run cancel. When `stop` aborts, only
   * the turn ends: it returns the text so far.
   */
  turn(prompt: string, stop: AbortSignal): Promise<InboxTurn>;
  /** Run cancel signal. */
  signal: AbortSignal;
}

/** What the inbox needs to know of an item. */
export interface InboxItem {
  seq: number;
  /** Set by `RunInbox` on what the user stopped before the agent got it: context for the next turn, never a reason for one. */
  stopped?: boolean;
}

/** A stop of the current turn; see `assistant.stop` in the wire protocol. */
export interface InboxStop {
  stopId: string;
  upToSeq: number;
  ackedSeq?: number;
}

/**
 * Per-run inbox. `push` buffers items even before the loop starts (at-least-once delivery: the
 * server may send the inbox ahead of or during setup); `drain` empties it, stopped items first, else in seq order.
 */
export class RunInbox<T extends InboxItem> {
  private queued: T[] = [];
  private highest = 0;
  private wake: (() => void) | null = null;
  private currentTurn: { abort: AbortController; items: T[] } | null = null;
  /** Highest seq a finished turn acked. */
  private consumed = 0;
  private lastStopId: string | null = null;
  /** What the last `stop` covers, whenever it arrives. */
  private covered: (item: T) => boolean = () => false;

  /** Queues `items`, dropping every `seq` already seen, including repeats within this same batch. */
  push(items: T[]): void {
    const fresh: T[] = [];
    const accepted = new Set<number>();
    for (const m of items) {
      if (m.seq <= this.highest || accepted.has(m.seq)) continue;
      accepted.add(m.seq);
      fresh.push(m);
    }
    if (fresh.length === 0) return;
    this.enqueue(fresh);
    // Raised to the max seen seq, past any gaps: the server re-sends unconsumed items, so a skipped
    // seq must not wedge the dedupe (a resent backlog arrives complete).
    this.highest = Math.max(this.highest, ...accepted);
    if (!this.hasWork()) return;
    this.wake?.();
    this.wake = null;
  }

  private enqueue(items: T[]): void {
    this.queued = [...this.queued, ...items].map((m) => (!m.stopped && this.covered(m) ? { ...m, stopped: true } : m)).sort((a, b) => a.seq - b.seq);
  }

  /** Whether something is queued that a turn has to answer. */
  private hasWork(): boolean {
    return this.queued.some((m) => !m.stopped);
  }

  /** Runs one turn over `items` that `stop` can end; `fn` gets its signal. */
  async stoppable<R>(items: T[], fn: (stop: AbortSignal) => Promise<R>): Promise<R> {
    const abort = new AbortController();
    this.currentTurn = { abort, items };
    try {
      return await fn(abort.signal);
    } finally {
      this.currentTurn = null;
    }
  }

  /**
   * Marks the items up to `upToSeq` that `covers` picks as stopped, queued or still to come, and ends the current turn, if
   * any. A stop applies once; a repeated one that arrives for the first time spares a turn that began after the stopped
   * one, unless it answers stopped items itself.
   */
  stop({ stopId, upToSeq, ackedSeq }: InboxStop, covers: (item: T) => boolean): void {
    if (stopId === this.lastStopId) return;
    this.lastStopId = stopId;
    this.covered = (m) => m.seq <= upToSeq && covers(m);
    this.enqueue([]);
    const answersStopped = this.currentTurn?.items.some((m) => !m.stopped && this.covered(m));
    if (ackedSeq === undefined || this.consumed <= ackedSeq || answersStopped) this.currentTurn?.abort.abort();
  }

  /** Records what a finished turn consumed. */
  ack(upToSeq: number): void {
    this.consumed = Math.max(this.consumed, upToSeq);
  }

  /** Puts the drained items of a turn that never reached the agent back. */
  requeue(items: T[]): void {
    this.enqueue(items);
  }

  /**
   * Returns and clears the queued items (the caller consumes them by emitting `manager.consumed`), stopped ones in front;
   * nothing while there are only stopped ones.
   */
  drain(): T[] {
    if (!this.hasWork()) return [];
    const items = this.queued.splice(0);
    return [...items.filter((m) => m.stopped), ...items.filter((m) => !m.stopped)];
  }

  /** Resolves when items to answer arrive, after `timeoutMs`, or when `signal` aborts — whichever comes first. */
  async wait(signal: AbortSignal, timeoutMs: number): Promise<void> {
    if (this.hasWork() || signal.aborted) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const timer = setTimeout(resolve, timeoutMs);
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    // Assigned before the re-check below: a push landing in between must not be lost.
    this.wake = resolve;
    if (this.hasWork()) resolve();
    try {
      await promise;
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      this.wake = null;
    }
  }
}

/**
 * Renders one turn's inbox batch: user text verbatim (choice answers as a pick line), events as one
 * compact element each. The manager's own (`manager`) messages are never re-fed into its prompt.
 */
export function renderInbox(items: TaskMessage[]): string {
  const parts: string[] = [];
  for (const m of items) {
    if (m.role === "user") {
      parts.push(m.answerTo !== undefined ? `User picked "${m.choice ?? ""}" for question #${m.answerTo}` : m.text);
    } else if (m.role === "event") {
      const run = m.runId !== undefined ? ` run="${m.runId}"` : "";
      // Event text quotes child runs: an `</orch_event>` inside it must not end the element early (what followed
      // would read as the manager's own instructions). The server already neutralised it inside untrusted parts.
      const text = escapeTags(m.text, [ORCH_EVENT_TAG]);
      parts.push(`<${ORCH_EVENT_TAG} seq="${m.seq}" kind="${m.event ?? "note"}"${run}>${text}</${ORCH_EVENT_TAG}>`);
    }
  }
  return parts.join("\n\n");
}

/** One turn's batch of an assistant: the server rendered every item already and escaped the tags in it, this one too. */
export function renderAssistantInbox(items: (AssistantInboxItem & InboxItem)[]): string {
  return items.map((m) => (m.stopped ? `<${STOPPED_MESSAGE_TAG}>${m.text}</${STOPPED_MESSAGE_TAG}>` : m.text)).join("\n\n");
}

export interface InboxLoopResult {
  status: "succeeded" | "failed" | "cancelled";
  error?: string;
}

export interface InboxLoopOptions<T extends InboxItem> {
  systemPrompt: string;
  brief: string;
  inbox: RunInbox<T>;
  /** One turn's prompt from its batch. */
  render(items: T[]): string;
  idleMs: number;
  /** Take no turn before the first item. Without it, the first turn runs on the brief alone when nothing is queued. */
  waitForFirst?: boolean;
}

/**
 * Runs the loop: a first turn rehydrating from the system prompt + brief + anything already
 * buffered, then one turn per inbox batch until the batch is empty after `idleMs` (idle exit) or the
 * run is cancelled. Emits `manager.reply` (non-empty replies) and `manager.consumed` (the batch's
 * highest seq, so the server stops re-sending) after every turn.
 */
export async function runInboxLoop<T extends InboxItem>(
  { systemPrompt, brief, inbox, render, idleMs, waitForFirst = false }: InboxLoopOptions<T>,
  host: InboxLoopHost,
): Promise<InboxLoopResult> {
  const { emit } = host;
  emit({ type: "step.started", payload: {} });

  const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
  /**
   * One turn over `items`; `upToSeq` 0 for the itemless first turn (nothing is being acked). Only a completed
   * turn acks its items: a cancelled one did not act on them, so they stay in the server's inbox for the next manager.
   * One that never reached the agent leaves its items to the next turn.
   */
  const turnOnce = async (text: string, items: T[]): Promise<InboxTurn> => {
    const res = await inbox.stoppable(items, (stop) => host.turn(text, stop));
    if (res.unsent) {
      inbox.requeue(items);
      return res;
    }
    if (res.text.trim()) emit({ type: "manager.reply", payload: { text: res.text } });
    if (!res.cancelled) {
      const upToSeq = items.reduce((max, m) => Math.max(max, m.seq), 0);
      inbox.ack(upToSeq);
      emit({ type: "manager.consumed", payload: { upToSeq } });
    }
    return res;
  };

  let error: string | undefined;
  let cancelled = false;
  let lastReply = "";
  try {
    let first = true;
    for (;;) {
      const waits = !first || waitForFirst;
      if (waits) await inbox.wait(host.signal, idleMs);
      if (waits && host.signal.aborted) {
        cancelled = true;
        break;
      }
      const items = inbox.drain();
      if (waits && items.length === 0) break; // idle timeout: the server respawns on the next inbox item
      const batch = items.length > 0 ? render(items) : "";
      const turn = await turnOnce(first ? `${systemPrompt}\n\n${brief}${batch ? `\n\n${batch}` : ""}` : batch, items);
      // The system prompt, brief and history go out with the first prompt that does.
      if (turn.unsent) continue;
      first = false;
      lastReply = turn.text;
      if (turn.cancelled) {
        cancelled = true;
        break;
      }
      if (turn.ended) break;
    }
  } catch (err) {
    if (host.signal.aborted) cancelled = true;
    else error = errorText(err);
  }

  if (error !== undefined) {
    emit({ type: "step.finished", payload: { status: "failed", error } });
    return { status: "failed", error };
  }
  if (cancelled) {
    emit({ type: "step.finished", payload: { status: "cancelled" } });
    return { status: "cancelled" };
  }
  emit({ type: "step.finished", payload: { status: "succeeded", ...(lastReply.trim() ? { output: lastReply } : {}) } });
  return { status: "succeeded" };
}
