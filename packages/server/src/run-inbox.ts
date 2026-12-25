// What the runs behind a chat (a task's manager, a user's assistant) share: an inbox delivered at least once until the
// runner reports `manager.consumed`, and an end that must be handled once. Where the items come from, and when a run is
// started again, is up to `TaskService` and `AssistantService`.
import type { RunEvent, ServerMessage } from "@orch/protocol";
import { and, eq, gt, lt, max, sql } from "drizzle-orm";
import { schema, type Db } from "./db";
import type { Hub } from "./hub";

const { runEvents } = schema;

/** Statuses of a manager or assistant run that may still consume inbox items. */
export const INBOX_RUN_STATUSES = ["queued", "assigned", "running", "awaiting_input"] as const;

/**
 * Serialized size cap of the items in one inbox frame: Bun's WebSocket rejects frames over 16 MiB, and a
 * backlog in one frame past that would never be delivered (nor acked, so it would only grow).
 */
export const INBOX_FRAME_BYTES = 4 * 1024 * 1024;

/** `items` (oldest first) split into consecutive batches of at most `INBOX_FRAME_BYTES` serialized. */
function inboxBatches<T>(items: T[]): T[][] {
  const batches: T[][] = [];
  let batch: T[] = [];
  let bytes = 0;
  for (const item of items) {
    const size = Buffer.byteLength(JSON.stringify(item));
    if (batch.length > 0 && bytes + size > INBOX_FRAME_BYTES) {
      batches.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(item);
    bytes += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** Sends `items` to the runner in as many frames as they need; false when it is not connected. */
export function sendInbox<T>(hub: Hub, runnerId: string, items: T[], frame: (items: T[]) => ServerMessage): boolean {
  return inboxBatches(items).every((batch) => hub.sendToRunner(runnerId, frame(batch)));
}

/** The highest seq the `manager.consumed` events among `events` ack; 0 without one. */
export function consumedUpTo(events: RunEvent[]): number {
  let upToSeq = 0;
  for (const ev of events) if (ev.type === "manager.consumed") upToSeq = Math.max(upToSeq, ev.payload.upToSeq);
  return upToSeq;
}

/**
 * Seq of the run's last server `run.status queued` event (a retry starts a new attempt there), else 0. A retry keeps the
 * run id, so this is what tells the attempts apart.
 */
export function attemptStart(db: Db, runId: string): number {
  return (
    db
      .select({ seq: max(runEvents.seq) })
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), eq(runEvents.type, "run.status"), sql`json_extract(${runEvents.payload}, '$.status') = 'queued'`))
      .get()?.seq ?? 0
  );
}

/**
 * True when the stored terminal `run.status` at `seq` is the first of the run's current attempt. A run the server
 * ended itself (`runner_lost`, cancel grace timeout, `job.rejected`) can still get the runner's own terminal event
 * later; acting on it again would repeat the outcome's notice and status change, maybe after a new run started.
 */
export function firstTerminal(db: Db, runId: string, seq: number): boolean {
  const earlier = db
    .select({ n: sql<number>`count(*)` })
    .from(runEvents)
    .where(
      and(
        eq(runEvents.runId, runId),
        eq(runEvents.type, "run.status"),
        gt(runEvents.seq, attemptStart(db, runId)),
        lt(runEvents.seq, seq),
        sql`json_extract(${runEvents.payload}, '$.status') IN ('succeeded', 'failed', 'cancelled')`,
      ),
    )
    .get()!.n;
  return earlier === 0;
}
