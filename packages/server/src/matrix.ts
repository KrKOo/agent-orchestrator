// Matrix room bridge (issue #66): a bot that relays task chats into Matrix rooms and takes commands and messages
// from there. Rooms are bound to tasks (`matrix_rooms`); manager replies and status changes of a task go to every
// room bound to it, and plain text in a bound room becomes a user message of the task. One room may show the assistant's
// chat instead (`matrix-assistant.ts`). Only `allowedUsers` count.
import {
  CreateTaskBody,
  INTERVENTION_MESSAGE_ISSUE,
  InterventionAnswer,
  interventionMessageValid,
  PostTaskMessageBody,
  RETRYABLE_STATUSES,
  RUN_NAME_MAX,
  RunStatus,
  TASK_TITLE_MAX,
  type TaskEventKind,
  type TaskMessage,
  type TaskStatus,
  type TaskStreamItem,
} from "@orch/protocol";
import { and, eq, like, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import type { MatrixConfig } from "./config";
import { schema, type Tx } from "./db";
import type { AppDeps } from "./deps";
import { errorText, MatrixClient, MatrixError, type MatrixInvite, type MatrixMessage, reconnectDelayMs } from "./matrix-client";
import { safeSlice } from "./github/sanitize";
import { type Clock, MatrixDashboard, SYSTEM_CLOCK } from "./matrix-dashboard";
import { MatrixAssistant, TYPING_TIMEOUT_MS } from "./matrix-assistant";
import { runOverviews, taskOverviews, taskRunStates } from "./matrix-data";
import { createdWith, MatrixDrafts, matrixTaskOwner, NO_TASK_SETTINGS } from "./matrix-draft";
import { balanceFences, type Block, joinChunks, type MessageChunk, richChunks, type RichText, sendChunks, type Span } from "./matrix-format";
import {
  choiceLines,
  clip,
  code,
  defaultAllow,
  gateSession,
  HELP_VIEW,
  isShownLabel,
  labelText,
  line,
  orderRuns,
  orderTasks,
  questionView,
  requestBlock,
  requestRef,
  RUN_LABELS,
  runBlock,
  runLabel,
  type RunOverview,
  RUNS_SHOWN_MAX,
  runsView,
  safe,
  shortRunId,
  shortTaskId,
  statusNotice,
  statusView,
  TASK_LABELS,
  taskSelector,
  tasksView,
  toolCallText,
  usage,
  utcTime,
  withoutCardMark,
} from "./matrix-view";
import type { OpenRequest } from "./manager";
import { type OpError, opErrorMessage } from "./ops";
import { approveRun, cancelRun, respondIntervention, respondPermission, retryRun } from "./run-ops";
import { publicRun } from "./run-queries";
import { isTerminal } from "./runs";
import { openQuestion, TaskError } from "./tasks";

const { matrixRooms, matrixState } = schema;

type TaskRecord = typeof schema.tasks.$inferSelect;
type RunRecord = typeof schema.runs.$inferSelect;
type PermissionRequest = Extract<OpenRequest, { type: "acp.permission_request" }>;
type InterventionRequest = Extract<OpenRequest, { type: "intervention.request" }>;
type Choice = { id: string; label: string };

/** Long-poll timeout of one `/sync`. */
const SYNC_TIMEOUT_MS = 30_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/**
 * `!history` page caps: at most this many entries, and entries are added (newest first) only while the page stays
 * within `HISTORY_PAGE_CHARS` (one entry always fits). Below `CHUNK_MAX`, so a page is usually one Matrix event, and
 * a command's output stays bounded however long the task's log is.
 */
export const HISTORY_PAGE_MAX = 20;
export const HISTORY_PAGE_CHARS = 10_000;
/** Characters of a user or manager message's text in history; a long manager reply would fill the page alone. */
export const HISTORY_ENTRY_MAX = 1_500;
/** Characters of an event's summary line in history: events are one-liners, their detail (child-run output) never shown. */
const HISTORY_EVENT_MAX = 300;
/** What an event that is no `run_finished` says about its run in history. */
const HISTORY_EVENTS: Partial<Record<TaskEventKind, string>> = {
  permission: "asked for permission",
  intervention: "asked a question",
  awaiting_user: "waited for you",
};
const HISTORY_CUT_MARKER = "… (cut; full text in the web UI)";
/** Characters of a note to the manager in a notice: its sentence names two repositories, and the error comes last. */
const NOTE_MAX = 600;
/** Characters of an error quoted in a reply. */
const ERROR_MAX = 300;
/** Tries per sent chunk; only 429s, 5xx and network failures/timeouts are retried. */
const SEND_ATTEMPTS = 5;
/**
 * Tries per invite (backoff 1s doubling to 30s, so about two and a half minutes); same retryable errors as sends. Counted per
 * process: a restart gives a pending join its full tries again.
 */
const JOIN_ATTEMPTS = 10;
/** `matrix_state` key of the last `/sync` `next_batch`. */
const SYNC_SINCE = "sync_since";
/**
 * `matrix_state` key of the invites whose join failed for a retryable reason. A later sync does not report an invite
 * again, so these are kept (and saved before `sync_since` moves past them) until a join succeeds or fails for good.
 */
const PENDING_JOINS = "pending_joins";
const PendingJoinsState = z.array(z.object({ roomId: z.string(), inviter: z.string() }));
/**
 * `matrix_state` keys `event:["<room id>","<event id>"]` (value: epoch ms) record handled events, so an event delivered
 * again (a batch redelivered after a crash, see `syncLoop`) is skipped. Kept a day: a batch is only redelivered
 * until its `sync_since` is stored.
 */
const EVENT_KEY_PREFIX = "event:";
const EVENT_RETENTION_MS = 24 * 60 * 60 * 1000;
/** Tries per inbound event whose handling throws unexpectedly (counted per process; see `handleMessage`). */
const EVENT_ATTEMPTS = 3;

function eventKey(roomId: string, eventId: string): string {
  return EVENT_KEY_PREFIX + JSON.stringify([roomId, eventId]);
}

/** Answers sent from Matrix pass the same schema as REST and the manager tools. */
const GateAnswer = InterventionAnswer.refine(interventionMessageValid, INTERVENTION_MESSAGE_ISSUE);

/** Failures worth another try: rate limits, server errors, network failures and timeouts (status 0). */
function isRetryable(err: unknown): boolean {
  return err instanceof MatrixError && (err.status === 0 || err.status === 429 || err.status >= 500);
}

/** Resolves after `ms`, or as soon as `signal` aborts (`Bun.sleep` cannot be cancelled, so `stop()` would wait). */
export function sleep(ms: number, signal?: AbortSignal, clock: Clock = SYSTEM_CLOCK): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    resolve();
    return promise;
  }
  const done = (): void => {
    cancel();
    signal?.removeEventListener("abort", done);
    resolve();
  };
  const cancel = clock.after(ms, done);
  signal?.addEventListener("abort", done, { once: true });
  return promise;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/** What a room followed before it was bound to a task. */
type Previous = { task: string | undefined; assistant: boolean };
type Resolved = { task: TaskRecord } | { error: RichText };
/** A resolved `[task/]run` argument; `ref` is how replies name the run (task part only outside the task's rooms). */
type ResolvedRun = { task: TaskRecord; run: RunRecord; ref: string } | { error: RichText };

/**
 * The server-built head of an event's text (`ManagerService.event`): `<kind> for run <id> "<name>" (flow <id>): `, and
 * for `run_finished` the `status <s>` its detail starts with. Everything after the head is detail (request ids, tool
 * input, choice labels, outputs) and never shown. The lazy name stops at the first `" (flow …): `, so a match ends at
 * or before the real head's end, never inside the detail.
 */
const EVENT_HEAD_RE = /^\S+ for run \S+ "([\s\S]*?)" \(flow [^)\s]*\): (?:status (\w+))?/;

/**
 * One history entry, from the message's own fields only (never current run state), so a replay always reads the
 * same. Events show only the run name and finish status (see `EVENT_HEAD_RE`). Questions list their choices without
 * the `!pick` hint, stale on old ones.
 */
function historyEntry(m: TaskMessage): string {
  if (m.role === "event") {
    const head = EVENT_HEAD_RE.exec(m.text);
    const status = RunStatus.safeParse(head?.[2]);
    const what = status.success ? labelText(RUN_LABELS[status.data]) : m.event && HISTORY_EVENTS[m.event];
    const who = m.runId ? `run ${shortRunId(m.runId)}` : m.event === "note" ? "note to the manager" : "event";
    return clip(`[#${m.seq} ${who}] ${[head && `"${safe(head[1]!, RUN_NAME_MAX)}"`, what].filter(Boolean).join(" ")}`, HISTORY_EVENT_MAX);
  }
  let text = m.text;
  const cut = text.length > HISTORY_ENTRY_MAX;
  if (cut) {
    text = safeSlice(text, HISTORY_ENTRY_MAX);
    // Back up to a line break only near the limit: one early in the text would leave little more than its first line.
    const nl = text.lastIndexOf("\n");
    if (nl >= HISTORY_ENTRY_MAX / 2) text = text.slice(0, nl);
  }
  // Balanced with the header on: a message starting with a fence line loses it to the header's line. The marker and
  // the choices line follow the closing fence, and each is one line (`clip`) not starting with "```", so it is never a
  // fence line itself.
  const lines = [balanceFences(`[#${m.seq} ${m.role} ${utcTime(m.ts)}] ${text}`)];
  if (cut) lines.push(HISTORY_CUT_MARKER);
  if (m.choices?.length) lines.push(clip(`choices: ${m.choices.map((c, i) => `${i + 1}. ${safe(c.label)} (${c.id})`).join(" · ")}`, HISTORY_ENTRY_MAX));
  return lines.join("\n");
}

/**
 * One `!history` page of `messages` (the task's whole log, `seq` order): the newest entries below `before` (all
 * without it), capped by `HISTORY_PAGE_MAX` and `HISTORY_PAGE_CHARS`, oldest first. `seq` cursors keep a page the same
 * when newer messages arrive. `undefined` when the task has no messages at all.
 */
export function historyPage(task: { id: string; title: string }, messages: TaskMessage[], before?: number): string | undefined {
  if (messages.length === 0) return undefined;
  const older = before === undefined ? messages : messages.filter((m) => m.seq < before);
  if (older.length === 0) return `No messages before #${before}.`;
  const entries: string[] = [];
  let chars = 0;
  let start = older.length;
  while (start > 0 && entries.length < HISTORY_PAGE_MAX) {
    const entry = historyEntry(older[start - 1]!);
    if (entries.length > 0 && chars + 1 + entry.length > HISTORY_PAGE_CHARS) break;
    entries.push(entry);
    chars += (entries.length > 1 ? 1 : 0) + entry.length;
    start--;
  }
  entries.reverse();
  const first = older[start]!.seq;
  // The title on one line: a line break in it could start a fence line that swallows the entries below.
  const title = safe(task.title, TASK_TITLE_MAX);
  const lines = [`History of "${title}" (${shortTaskId(task.id)}): #${first}–#${older.at(-1)!.seq}`, ...entries];
  lines.push(start > 0 ? `Older: !history ${first}` : "Start of history.");
  if (before === undefined) {
    const q = openQuestion(messages);
    if (q) lines.push(`Open question #${q.seq} — !pick <n|choice>`);
  }
  return lines.join("\n");
}

/** `arg` split into its first word and the (trimmed) rest. */
function splitFirst(arg: string): [string, string] {
  const m = /^(\S*)\s*([\s\S]*)$/.exec(arg)!;
  return [m[1]!, m[2]!.trim()];
}

/** A choice by 1-based number, id or label (case-insensitive, also copied as the bot shows it), as `!pick` and `!continue` take it. */
function matchChoice<C extends Choice>(choices: C[], arg: string, assistantRoom = false): C | undefined {
  const n = /^\d+$/.test(arg) ? Number(arg) : NaN;
  const lower = arg.toLowerCase();
  const byRef = (n >= 1 && n <= choices.length ? choices[n - 1] : undefined) ?? choices.find((c) => c.id === lower);
  if (byRef) return byRef;
  if (!assistantRoom) {
    const exact = choices.find((c) => c.label.toLowerCase() === lower);
    if (exact) return exact;
  }
  // An exact raw label must not win over another choice displayed with that label in the assistant's room.
  const shown = choices.filter((c) => isShownLabel(c.label, arg, assistantRoom) || (assistantRoom && c.label.toLowerCase() === lower));
  return shown.length === 1 ? shown[0] : undefined;
}

const taskName = (task: { title: string }): Span => ({ bold: safe(task.title, TASK_TITLE_MAX) });
const NOT_BOUND: RichText = [
  [["This room does not follow a task yet."], [code("!tasks"), " lists the tasks, ", code("!use <n>"), " follows one here."]],
];

const NO_TASK: Span[] = ["This room shows the assistant's chat, so it has no task of its own."];
const NO_TASK_HERE: Block = [
  NO_TASK,
  ["Name the task in the command, as ", code("!tasks"), " lists them, or follow one here instead with ", code("!use <n>"), "."],
];
/** For commands that take no task. */
const FOLLOW_ONE: Block = [NO_TASK, ["To follow one here instead, send ", code("!use <n>"), " with its number in ", code("!tasks"), "."]];

/** Why the task did not take a message or an answer. */
const postError = (task: TaskRecord, err: TaskError): string | RichText =>
  err.code === "archived" ? line(taskName(task), " is archived. Send ", code("!reopen"), " first.") : err.message;

const isPermission = (e: OpenRequest): e is PermissionRequest => e.type === "acp.permission_request";
const isIntervention = (e: OpenRequest): e is InterventionRequest => e.type === "intervention.request";

/**
 * The Matrix bridge. `TaskService.publish` calls subscribers synchronously inside task writes, so every send goes
 * through a per-room background queue (`sendChains`); a failed send is logged, never thrown into the publisher.
 */
export class MatrixService {
  private readonly cfg: MatrixConfig | null;
  private readonly client: MatrixClient | null;
  private readonly allowed: Set<string>;
  private botUserId: string | undefined;
  /** Whether `botUserId` is what the homeserver says, or there is no use in asking again. */
  private identified = false;
  private abort: AbortController | null = null;
  /** One task stream subscription per task with at least one bound room. */
  private readonly subs = new Map<string, () => void>();
  /** Per subscribed task: its last seen status (`task` items fire on every row change, not only status ones). */
  private readonly lastStatus = new Map<string, TaskStatus>();
  /**
   * `taskId roomId` keys of Matrix-initiated task writes in progress (see `withMute`): their status changes post no
   * notice to the room that made them; other rooms bound to the task still get it.
   */
  private readonly muted = new Map<string, number>();
  private readonly sendChains = new Map<string, Promise<void>>();
  /** Per room: task ids of its last `!tasks` listing, for `<n>` arguments. In memory: lost on restart. */
  private readonly listings = new Map<string, string[]>();
  /** Invites still to join (see `PENDING_JOINS`): tries so far and when the next one is due (epoch ms). */
  private readonly pendingJoins = new Map<string, { inviter: string; attempts: number; dueAt: number }>();
  /** Per inbound event (`eventKey`) whose handling threw: failed tries so far. */
  private readonly eventFailures = new Map<string, number>();
  private readonly retryMs: number;
  private readonly clock: Clock;
  private readonly drafts: MatrixDrafts;
  private readonly assistant: MatrixAssistant;
  /** Typing notices, one after the other: a late "is typing" must not follow the one that clears it. */
  private typingChain: Promise<void> = Promise.resolve();
  private readonly dashboard: MatrixDashboard | null;

  /**
   * No I/O here: `start()` begins syncing. `retryMs`: first retry delay of a failed send or join (tests shorten it);
   * `clock`: times the dashboard's edits and the retries of sends.
   */
  constructor(
    private readonly deps: AppDeps,
    opts: { fetch?: typeof fetch; retryMs?: number; clock?: Clock } = {},
  ) {
    this.cfg = deps.config.matrix;
    this.client = this.cfg
      ? new MatrixClient({
          homeserverUrl: this.cfg.homeserverUrl,
          accessToken: this.cfg.accessToken,
          ...(this.cfg.userId !== undefined ? { userId: this.cfg.userId } : {}),
          ...(opts.fetch ? { fetch: opts.fetch } : {}),
        })
      : null;
    this.allowed = new Set(this.cfg?.allowedUsers ?? []);
    this.botUserId = this.cfg?.userId;
    this.retryMs = opts.retryMs ?? BACKOFF_MIN_MS;
    this.clock = opts.clock ?? SYSTEM_CLOCK;
    this.drafts = new MatrixDrafts(deps);
    this.assistant = new MatrixAssistant(
      deps,
      {
        reply: (roomId, text, canSend) => this.reply(roomId, text, canSend),
        enqueue: (roomId, job) => this.enqueue(roomId, job),
        // Without a client nothing starts the bridge, so nothing is ever posted.
        send: (roomId, message, txnId, canSend) => this.sendWithRetry(this.client!, roomId, () => message, txnId, canSend),
        typing: (roomId, typing) => this.typing(roomId, typing),
      },
      this.clock,
      // The backoff of sends has grown to its cap by then.
      Math.min(this.retryMs * 2 ** SEND_ATTEMPTS, BACKOFF_MAX_MS),
    );
    const client = this.client;
    this.dashboard = client
      ? new MatrixDashboard(
          deps,
          {
            post: (roomId, message, txnId) => client.sendText(roomId, { ...this.unmarked(roomId, message), notice: true }, { txnId, signal: this.abort?.signal }),
            edit: ({ roomId, eventId }, message) =>
              client.sendText(roomId, { ...this.unmarked(roomId, message), notice: true, replaces: eventId }, { signal: this.abort?.signal }),
          },
          this.clock,
        )
      : null;
  }

  /** Runs the sync loop until `stop()`; resolves at once without a `matrix` config (or when already started). */
  start(): Promise<void> {
    const client = this.client;
    if (!client || this.abort) return Promise.resolve();
    const ac = new AbortController();
    this.abort = ac;
    return this.syncLoop(client, ac.signal).catch((err: unknown) => {
      console.error(`[matrix] sync loop stopped: ${errorText(err)}`);
    });
  }

  stop(): void {
    this.abort?.abort();
    this.assistant.stop();
    this.abort = null;
    this.dashboard?.stop();
    for (const unsubscribe of this.subs.values()) unsubscribe();
    this.subs.clear();
    this.lastStatus.clear();
  }

  /** Waits until every queued send (including those queued meanwhile) has finished; edits of the dashboard are not queued. */
  async flush(): Promise<void> {
    while (this.sendChains.size > 0) await Promise.all(this.sendChains.values());
  }

  private async syncLoop(client: MatrixClient, signal: AbortSignal): Promise<void> {
    let backoff = BACKOFF_MIN_MS;
    const failed = async (what: string, err: unknown): Promise<void> => {
      // `MatrixError` messages carry no token (the client redacts server text).
      console.warn(`[matrix] ${what} failed: ${errorText(err)}`);
      await sleep(reconnectDelayMs(err, backoff), signal);
      backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
    };
    while (this.botUserId === undefined) {
      if (signal.aborted) return;
      try {
        this.botUserId = await client.whoami(signal);
        this.identified = true;
      } catch (err) {
        if (signal.aborted) return;
        await failed("whoami", err);
      }
    }
    // Stopped during `whoami`: `stop()` already dropped the subscriptions, so none may be added now.
    if (signal.aborted) return;
    backoff = BACKOFF_MIN_MS;
    this.restoreBindings();
    this.assistant.restore();
    this.loadPendingJoins();
    this.dashboard?.start();
    let since = this.getState(SYNC_SINCE);
    while (!signal.aborted) {
      try {
        if (!this.identified) await this.checkUserId(client, signal);
        await this.retryDueJoins();
        // The first sync ever only joins pending invites: replaying the rooms' history would re-send old messages.
        const initial = since === undefined;
        const res = await client.sync({ ...(initial ? {} : { since }), timeoutMs: initial ? 0 : this.syncTimeoutMs(), signal });
        // Once stopped, nothing more is handled and `sync_since` stays: the rest of the batch comes again after the next start.
        if (!res || signal.aborted) return;
        this.assistant.checkOwner();
        // A join failing for a retryable reason is saved as pending here, before `sync_since` moves past its invite.
        for (const invite of res.invites) {
          await this.handleInvite(invite);
          if (signal.aborted) return;
        }
        for (const { roomId, eventId } of res.redacted) this.dashboard?.redacted(roomId, eventId);
        if (!initial) {
          for (const roomId of res.truncated) {
            this.reply(roomId, "I was offline for a long time and missed the oldest messages here; resend anything still needed.");
            this.assistant.timelineGap(roomId);
          }
          for (const message of res.messages) {
            await this.handleMessage(message);
            if (signal.aborted) return;
          }
        }
        // Stored only after the batch is handled: a crash mid-batch redelivers it rather than losing it. Events handled
        // before the crash are recorded (`markProcessed`), so the redelivery skips them.
        this.setState(SYNC_SINCE, res.nextBatch);
        this.pruneProcessed();
        this.drafts.prune();
        since = res.nextBatch;
        backoff = BACKOFF_MIN_MS;
      } catch (err) {
        if (signal.aborted) return;
        await failed("sync", err);
      }
    }
  }

  /**
   * Replaces a configured `userId` that is not the account's: with it the bot would not know its own messages. The bot
   * works without an answer too; after a failure that may pass, the next round asks again.
   */
  private async checkUserId(client: MatrixClient, signal: AbortSignal): Promise<void> {
    try {
      const id = await client.whoami(signal);
      if (id !== this.botUserId) {
        console.warn(`[matrix] matrix.userId is ${this.botUserId}, but the access token belongs to ${id}: using ${id}. Correct the setting or remove it.`);
      }
      this.botUserId = id;
      this.identified = true;
    } catch (err) {
      if (signal.aborted) return;
      console.warn(`[matrix] checking matrix.userId failed: ${errorText(err)}`);
      this.identified = !isRetryable(err);
    }
  }

  /** Subscribes every bound task again; bindings to tasks that no longer exist are dropped. */
  private restoreBindings(): void {
    for (const row of this.deps.db.select().from(matrixRooms).all()) {
      if (this.deps.tasks.get(row.taskId)) this.subscribe(row.taskId);
      else this.deps.db.delete(matrixRooms).where(eq(matrixRooms.roomId, row.roomId)).run();
    }
  }

  private getState(key: string): string | undefined {
    return this.deps.db.select().from(matrixState).where(eq(matrixState.key, key)).get()?.value;
  }

  private setState(key: string, value: string): void {
    this.deps.db.insert(matrixState).values({ key, value }).onConflictDoUpdate({ target: matrixState.key, set: { value } }).run();
  }

  private isProcessed(roomId: string, eventId: string): boolean {
    return this.getState(eventKey(roomId, eventId)) !== undefined;
  }

  /** Records a handled event; called inside the transaction of the task write it caused, if any. */
  private markProcessed(tx: Tx, roomId: string, eventId: string): void {
    tx.insert(matrixState).values({ key: eventKey(roomId, eventId), value: String(Date.now()) }).onConflictDoNothing().run();
  }

  private pruneProcessed(): void {
    const cutoff = Date.now() - EVENT_RETENTION_MS;
    this.deps.db
      .delete(matrixState)
      .where(and(like(matrixState.key, `${EVENT_KEY_PREFIX}%`), sql`cast(${matrixState.value} as integer) < ${cutoff}`))
      .run();
  }

  /** Pending joins saved by an earlier process; each is due at once. A malformed value counts as none. */
  private loadPendingJoins(): void {
    const raw = this.getState(PENDING_JOINS);
    if (raw === undefined) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = undefined;
    }
    const saved = PendingJoinsState.safeParse(parsed);
    if (!saved.success) return;
    for (const { roomId, inviter } of saved.data) {
      if (!this.pendingJoins.has(roomId)) this.pendingJoins.set(roomId, { inviter, attempts: 0, dueAt: 0 });
    }
  }

  private savePendingJoins(): void {
    this.setState(PENDING_JOINS, JSON.stringify([...this.pendingJoins].map(([roomId, p]) => ({ roomId, inviter: p.inviter }))));
  }

  private async retryDueJoins(): Promise<void> {
    const now = Date.now();
    for (const [roomId, p] of [...this.pendingJoins]) {
      if (p.dueAt <= now) await this.join(roomId, p.inviter, p.attempts);
    }
  }

  /** The long poll ends in time for the next due join retry. */
  private syncTimeoutMs(): number {
    let ms = SYNC_TIMEOUT_MS;
    for (const p of this.pendingJoins.values()) ms = Math.min(ms, Math.max(0, p.dueAt - Date.now()));
    return ms;
  }

  // ---- Inbound -----------------------------------------------------------------------------------

  /** Joins rooms only on invites from allowed users. */
  async handleInvite(invite: MatrixInvite): Promise<void> {
    if (!this.client) return;
    if (!this.allowed.has(invite.inviter)) {
      console.warn(`[matrix] ignoring invite to ${invite.roomId} from ${invite.inviter}`);
      return;
    }
    await this.join(invite.roomId, invite.inviter, this.pendingJoins.get(invite.roomId)?.attempts ?? 0);
  }

  /**
   * One join try. A retryable failure keeps (or puts) the room in `pendingJoins` with its next try scheduled; a
   * permanent one, or the last try, drops it. Stopping mid-join keeps it pending for the next start.
   */
  private async join(roomId: string, inviter: string, attempts: number): Promise<void> {
    const client = this.client;
    if (!client) return;
    const signal = this.abort?.signal;
    try {
      await client.join(roomId, signal);
    } catch (err) {
      if (signal?.aborted) {
        this.pendingJoins.set(roomId, { inviter, attempts, dueAt: 0 });
        this.savePendingJoins();
        return;
      }
      const tries = attempts + 1;
      if (isRetryable(err) && tries < JOIN_ATTEMPTS) {
        const backoff = Math.min(this.retryMs * 2 ** attempts, BACKOFF_MAX_MS);
        this.pendingJoins.set(roomId, { inviter, attempts: tries, dueAt: Date.now() + reconnectDelayMs(err, backoff) });
        this.savePendingJoins();
        console.warn(`[matrix] joining ${roomId} failed (try ${tries} of ${JOIN_ATTEMPTS}), will retry: ${errorText(err)}`);
        return;
      }
      console.warn(`[matrix] joining ${roomId} failed: ${errorText(err)}`);
      if (this.pendingJoins.delete(roomId)) this.savePendingJoins();
      return;
    }
    if (this.pendingJoins.delete(roomId)) this.savePendingJoins();
    this.reply(roomId, "Hi! Send !help for the commands.");
  }

  /**
   * A command (`!name args`) or a plain message; the bot's own messages, other senders and events already handled are
   * ignored. Delivery is at-least-once (see `syncLoop`): a task write records the event in its own transaction, so a
   * crash cannot apply one without the other; anything else is recorded once handled (a redelivered read-only
   * command would only answer twice). An unexpected failure is not recorded: it rethrows, so the sync loop retries
   * the batch without advancing `sync_since`. After `EVENT_ATTEMPTS` failures the event is given up on (recorded,
   * with a reply saying so), so one bad message cannot stall the bot.
   */
  async handleMessage(m: MatrixMessage): Promise<void> {
    if (m.sender === this.botUserId) return this.assistant.echoed(m.roomId, m.eventId);
    if (!this.allowed.has(m.sender)) return;
    if (this.isProcessed(m.roomId, m.eventId)) return;
    const text = m.body.trim();
    if (text === "") return;
    this.assistant.checkOwner();
    const key = eventKey(m.roomId, m.eventId);
    try {
      const cmd = /^!(\S+)\s*([\s\S]*)$/.exec(text);
      if (cmd) this.command(m.roomId, m.eventId, m.sender, cmd[1]!.toLowerCase(), cmd[2]!.trim());
      else this.plainText(m.roomId, m.eventId, text);
    } catch (err) {
      const tries = (this.eventFailures.get(key) ?? 0) + 1;
      console.error(`[matrix] handling a message in ${m.roomId} failed (try ${tries} of ${EVENT_ATTEMPTS}):`, err);
      if (tries < EVENT_ATTEMPTS) {
        this.eventFailures.set(key, tries);
        throw err;
      }
      this.reply(m.roomId, line(`That failed: ${safe(errorText(err), ERROR_MAX)}`));
    }
    this.eventFailures.delete(key);
    this.deps.db.transaction((tx) => this.markProcessed(tx, m.roomId, m.eventId));
  }

  private command(roomId: string, eventId: string, sender: string, name: string, arg: string): void {
    switch (name) {
      case "help":
        return this.reply(roomId, HELP_VIEW);
      case "tasks":
      case "managers":
        return this.listTasks(roomId);
      case "dashboard":
        return this.openDashboard(roomId, eventId);
      case "use": {
        if (arg === "") return this.reply(roomId, usage("!use <n|id>"));
        return this.withTask(roomId, arg, (task) => {
          this.bind(roomId, task.id);
          // Read after `bind` subscribed: writes are synchronous, so every later message has a higher seq and comes
          // once through the live relay.
          const page = historyPage(task, this.deps.tasks.messages(task.id));
          if (page !== undefined) this.reply(roomId, page);
        });
      }
      case "history": {
        if (arg !== "" && !/^[1-9]\d*$/.test(arg)) return this.reply(roomId, usage("!history [seq]"));
        const task = this.boundTask(roomId);
        if (!task) return this.reply(roomId, this.noTask(roomId, FOLLOW_ONE));
        const messages = this.deps.tasks.messages(task.id);
        const page = historyPage(task, messages, arg === "" ? undefined : Number(arg));
        return this.reply(roomId, page ?? line(taskName(task), " has no messages yet."));
      }
      case "leave": {
        const ended = this.assistant.hasEnded(roomId);
        const shown = this.deps.db.transaction((tx) => {
          const released = this.assistant.release(tx, roomId);
          if (released || ended) this.markProcessed(tx, roomId, eventId);
          return released;
        });
        if (shown) {
          this.assistant.released(roomId);
          return this.reply(roomId, "This room no longer shows the assistant's chat. The chat itself goes on in the web UI.");
        }
        if (ended) return this.reply(roomId, "This room follows nothing now.");
        const task = this.boundTask(roomId);
        if (!task) return this.reply(roomId, "This room does not follow a task.");
        this.unbind(roomId);
        return this.reply(roomId, line("This room no longer follows ", taskName(task), "."));
      }
      case "new":
        return this.reply(roomId, this.drafts.open(roomId, arg, this.assistant.follows(roomId) ? "assistant" : this.boundTask(roomId), (tx) => this.markProcessed(tx, roomId, eventId)));
      case "skip":
        return this.reply(roomId, this.drafts.skip(roomId, (tx) => this.markProcessed(tx, roomId, eventId)));
      case "back":
        return this.reply(roomId, this.drafts.back(roomId, (tx) => this.markProcessed(tx, roomId, eventId)));
      case "create":
        return this.createFromDraft(roomId, eventId, arg);
      case "discard":
        return this.reply(roomId, this.drafts.discard(roomId, (tx) => this.markProcessed(tx, roomId, eventId)));
      case "status":
        return this.withTask(roomId, arg, (task) => this.reply(roomId, this.statusText(roomId, task)));
      case "runs":
        return this.withTask(roomId, arg, (task) => this.reply(roomId, this.runsText(roomId, task)));
      case "done":
      case "archive":
      case "reopen": {
        const status = name === "done" ? "done" : name === "archive" ? "archived" : "active";
        return this.withTask(roomId, arg, (task) => {
          this.withMute(task.id, roomId, () => this.deps.tasks.update(task.id, { status }));
          const { icon, word } = TASK_LABELS[status];
          this.reply(roomId, line(`${icon} `, taskName(task), ` is ${word}${status === "active" ? " again" : ""}.`));
        });
      }
      case "assistant":
        return this.openAssistant(roomId, eventId, arg);
      case "confirm":
      case "reject":
        return this.assistant.decide(roomId, name, arg, (tx) => this.markProcessed(tx, roomId, eventId));
      case "newchat":
        return this.assistant.newChat(roomId, arg, (tx) => this.markProcessed(tx, roomId, eventId));
      case "stopreply":
        return this.assistant.stopReply(roomId, (tx) => this.markProcessed(tx, roomId, eventId));
      case "model":
        return this.assistant.model(roomId, arg);
      case "stop":
        if (arg === "" && this.assistant.follows(roomId)) {
          return this.reply(roomId, [NO_TASK_HERE, [["To stop the assistant's reply, send ", code("!stopreply"), "."]]]);
        }
        return this.withTask(roomId, arg, (task) => {
          const run = this.deps.tasks.liveManagerRun(task);
          if (!run) return this.reply(roomId, line("The manager of ", taskName(task), " is not running."));
          const out = cancelRun(this.deps, run.id);
          if (!out.ok) return this.reply(roomId, line(`That did not work: ${safe(opErrorMessage(out), ERROR_MAX)}`));
          this.reply(roomId, line("Stopping the manager of ", taskName(task), "."));
        });
      case "pick":
        return this.pick(roomId, eventId, arg);
      case "requests":
        return this.withTask(roomId, arg, (task) => this.reply(roomId, this.requestsText(roomId, task)));
      case "allow":
        return this.allow(roomId, arg);
      case "deny":
        return this.deny(roomId, arg);
      case "answer":
        return this.answer(roomId, arg);
      case "continue":
        return this.continueGate(roomId, arg);
      case "repeat":
        return this.repeat(roomId, arg);
      case "retry":
        return this.withChildRun(roomId, arg, "!retry [task/]run [step]", ({ task, run, ref }, step) => {
          const out = retryRun(this.deps, run.id, step === "" ? undefined : step);
          if (out.ok) return this.reply(roomId, line("Retrying run ", code(ref), step === "" ? "." : ` from step ${safe(step)}.`));
          if (RETRYABLE_STATUSES.includes(run.status)) return this.runError(roomId, ref, out);
          this.reply(roomId, line("Only failed or cancelled runs can be retried. Run ", code(ref), ` is ${this.runWords(task, run)}.`));
        });
      case "cancel":
        return this.withChildRun(roomId, arg, "!cancel [task/]run", ({ task, run, ref }) => {
          const out = cancelRun(this.deps, run.id);
          if (out.ok) return this.reply(roomId, line("Cancelling run ", code(ref), "."));
          if (!isTerminal(run.status)) return this.runError(roomId, ref, out);
          this.reply(roomId, line("Run ", code(ref), ` already ended: ${this.runWords(task, run)}.`));
        });
      case "approve":
        return this.withChildRun(roomId, arg, "!approve [task/]run", ({ task, run, ref }) => {
          const out = approveRun(this.deps, run.id, `matrix ${sender}`);
          if (out.ok) return this.reply(roomId, line("Approved run ", code(ref), `. It is ${RUN_LABELS.queued.word} now.`));
          if (run.status === "awaiting_approval") return this.runError(roomId, ref, out);
          this.reply(roomId, line("Run ", code(ref), ` does not need approval. It is ${this.runWords(task, run)}.`));
        });
      default:
        return this.reply(roomId, line("Unknown command ", code(`!${safe(name, 40)}`), ". ", code("!help"), " lists the commands."));
    }
  }

  private plainText(roomId: string, eventId: string, text: string): void {
    const answered = this.drafts.answer(roomId, text, (tx) => this.markProcessed(tx, roomId, eventId));
    if (answered !== null) return this.reply(roomId, answered);
    if (this.assistant.follows(roomId)) return this.assistant.say(roomId, text, (tx) => this.markProcessed(tx, roomId, eventId));
    const task = this.boundTask(roomId);
    if (task) {
      const body = PostTaskMessageBody.safeParse({ text });
      if (!body.success) return this.reply(roomId, `Your message was not sent: ${body.error.issues.map((i) => i.message).join("; ")}`);
      try {
        this.withMute(task.id, roomId, () =>
          this.deps.tasks.postMessage(task.id, body.data, { inTx: (tx) => this.markProcessed(tx, roomId, eventId) }),
        );
      } catch (err) {
        if (!(err instanceof TaskError)) throw err;
        this.reply(roomId, postError(task, err));
      }
      return;
    }
    if (this.assistant.hasEnded(roomId)) return this.assistant.refuse(roomId);
    if (this.cfg?.taskSettings) return this.createTask(roomId, eventId, text);
    this.reply(roomId, [...NOT_BOUND, [[NO_TASK_SETTINGS]]]);
  }

  /** `!assistant`: binds the room to the assistant's chat, in place of a task. */
  private openAssistant(roomId: string, eventId: string, arg: string): void {
    if (arg !== "") return this.reply(roomId, usage("!assistant"));
    if (this.assistant.follows(roomId)) return this.assistant.show(roomId);
    const task = this.boundTask(roomId);
    const bound = this.assistant.bind(roomId, { task: task?.title, draft: this.drafts.isOpen(roomId) }, (tx) => {
      this.markProcessed(tx, roomId, eventId);
      tx.delete(matrixRooms).where(eq(matrixRooms.roomId, roomId)).run();
    });
    if (bound && task) this.release(task.id);
  }

  /** Why a command about the room's task has none; `advice` for the assistant's room. */
  private noTask(roomId: string, advice = NO_TASK_HERE): RichText {
    return this.assistant.follows(roomId) ? [advice] : NOT_BOUND;
  }

  /** `!create`: the draft goes in the transaction that stores its task, so neither a crash nor an error loses it. */
  private createFromDraft(roomId: string, eventId: string, arg: string): void {
    const record = (tx: Tx): void => this.markProcessed(tx, roomId, eventId);
    const draft = this.drafts.taskBody(roomId, arg, record);
    if ("error" in draft) return this.reply(roomId, draft.error);
    try {
      this.storeTask(roomId, eventId, draft.body, createdWith(draft.body.settings), (tx) => this.drafts.remove(tx, roomId));
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      this.reply(roomId, this.drafts.refused(roomId, err.message, record));
    }
  }

  /** The shortcut without a draft: `text`'s first line is the title, the whole text the first message. */
  private createTask(roomId: string, eventId: string, text: string): void {
    const settings = this.cfg?.taskSettings;
    if (!settings) return this.reply(roomId, line(NO_TASK_SETTINGS));
    const body = CreateTaskBody.safeParse({ title: firstLine(text).slice(0, TASK_TITLE_MAX), message: text, settings });
    if (!body.success) {
      return this.reply(roomId, `Task rejected: ${body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    try {
      this.storeTask(roomId, eventId, body.data, [...createdWith(settings), ["To choose these for a task first, send ", code("!new [title]"), "."]]);
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      this.reply(roomId, `Task rejected: ${err.message}`);
    }
  }

  /** Creates the task, binds the room to it and confirms with `details`; `inTx` commits with the task. */
  private storeTask(roomId: string, eventId: string, body: CreateTaskBody, details: Block, inTx?: (tx: Tx) => void): void {
    let prev: Previous = { task: undefined, assistant: false };
    // No mute needed: nothing is subscribed to a task that does not exist yet. The event record and the room's
    // binding commit with the task, so a crash leaves neither a duplicate task nor an unbound one.
    const { id } = this.deps.tasks.create(body, matrixTaskOwner(this.deps.config), {
      inTx: (tx, taskId) => {
        this.markProcessed(tx, roomId, eventId);
        prev = this.writeBinding(tx, roomId, taskId);
        inTx?.(tx);
      },
    });
    this.bound(roomId, id, prev, details);
  }

  private pick(roomId: string, eventId: string, arg: string): void {
    const task = this.boundTask(roomId);
    if (!task) return this.reply(roomId, this.noTask(roomId, FOLLOW_ONE));
    const messages = this.deps.tasks.messages(task.id);
    const q = openQuestion(messages);
    if (!q?.choices) return this.reply(roomId, "The manager has no open question. Just write here to send it a message.");
    if (arg === "") return this.reply(roomId, questionView(q.choices));
    const choice = matchChoice(q.choices, arg);
    if (!choice) return this.reply(roomId, [[["There is no such choice."]], ...questionView(q.choices)]);
    try {
      this.withMute(task.id, roomId, () =>
        this.deps.tasks.postMessage(
          task.id,
          { text: "", choice: choice.id, answerTo: q.seq },
          { inTx: (tx) => this.markProcessed(tx, roomId, eventId) },
        ),
      );
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      return this.reply(roomId, postError(task, err));
    }
    this.reply(roomId, line("Picked ", { bold: safe(choice.label) }, "."));
  }

  private requestsText(roomId: string, task: TaskRecord): RichText {
    const prefix = this.runPrefix(roomId, task);
    // Oldest run first, each run's oldest request first.
    const live = taskRunStates(this.deps, task)
      .filter((r) => !isTerminal(r.status))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
    const open = this.deps.manager.unansweredRequestsOf(live.map((r) => r.id));
    // A run needing approval asks the user something too, although it raised no request.
    const asking = runOverviews(this.deps, live.filter((r) => open.has(r.id) || r.status === "awaiting_approval"));
    const blocks = asking.flatMap((run) => {
      const ref = prefix + shortRunId(run.id);
      if (run.status === "awaiting_approval") return [runBlock(run, ref)];
      return open.get(run.id)!.map((ev) => requestBlock(ref, ev, run));
    });
    if (blocks.length === 0) return line("No open requests in ", taskName(task), ".");
    return [[["Open requests in ", taskName(task)]], ...blocks];
  }

  private allow(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!allow [task/]run[#request] [option]", ({ task, run, ref }, request, optionId) => {
      const req = this.openPermission(roomId, run, ref, request);
      if (!req) return;
      const at = requestRef(ref, req);
      const options = req.payload.options;
      // A named option must be one of the request's allow options: the runner turns an unknown id into a denial, and
      // takes a reject option as one (rejecting is `!deny`'s job, so `!allow` never confirms a denial as allowed).
      const allowOptions = options.filter((o) => o.kind.startsWith("allow"));
      const option = optionId === "" ? defaultAllow(options) : allowOptions.find((o) => o.optionId === optionId);
      if (!option) {
        const block = requestBlock(ref, req, this.runOverview(task, run.id));
        return this.reply(roomId, [[[optionId === "" ? "Name the option to allow." : `There is no option "${safe(optionId)}" to allow.`]], block]);
      }
      const out = respondPermission(this.deps, run.id, req.payload.requestId, option.optionId);
      if (!out.ok) return this.runError(roomId, ref, out);
      this.reply(roomId, [[["Allowed for run ", code(at), `: ${safe(option.name)}`], ["Tool: ", code(toolCallText(req))]]]);
    });
  }

  private deny(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!deny [task/]run[#request]", ({ run, ref }, request, extra) => {
      if (extra !== "") return this.reply(roomId, usage("!deny [task/]run[#request]"));
      const req = this.openPermission(roomId, run, ref, request);
      if (!req) return;
      // No reject option: `null` is a denial too (as the runner treats any answer without a known option).
      const option = req.payload.options.find((o) => o.kind.startsWith("reject"));
      const out = respondPermission(this.deps, run.id, req.payload.requestId, option?.optionId ?? null);
      if (!out.ok) return this.runError(roomId, ref, out);
      const what = option ? `: ${safe(option.name)}` : "";
      this.reply(roomId, [[["Denied for run ", code(requestRef(ref, req)), what], ["Tool: ", code(toolCallText(req))]]]);
    });
  }

  private answer(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!answer [task/]run[#request] <text>", ({ run, ref }, request, text) => {
      if (text === "") return this.reply(roomId, usage("!answer [task/]run[#request] <text>"));
      const gate = this.openGate(roomId, run, ref, request);
      if (!gate) return;
      const session = gateSession(gate);
      if (session === undefined) return this.reply(roomId, line("This run has no agent to reply to. Let it go on with ", code(`!continue ${requestRef(ref, gate)}`), "."));
      const label = gate.payload.sessions.find((s) => s.id === session)?.label ?? session;
      this.answerGate(roomId, run, ref, gate, { action: "message", session, text }, line(`Sent to ${safe(label)} in run `, code(ref), "."));
    });
  }

  private continueGate(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!continue [task/]run[#request] [choice]", ({ run, ref }, request, pick) => {
      const gate = this.openGate(roomId, run, ref, request);
      if (!gate) return;
      const at = requestRef(ref, gate);
      const choices = gate.payload.choices;
      if (!choices) {
        if (pick !== "") return this.reply(roomId, line("This run has no choices. Let it go on with ", code(`!continue ${at}`), "."));
        return this.answerGate(roomId, run, ref, gate, { action: "continue" }, line("Continued run ", code(ref), "."));
      }
      const choice = pick === "" ? undefined : matchChoice(choices, pick, this.assistant.follows(roomId));
      if (!choice) {
        const why = pick === "" ? "This run needs a choice." : "There is no such choice.";
        return this.reply(roomId, [[[why], ...choiceLines(choices), ["Continue: ", code(`!continue ${at} <n>`)]]]);
      }
      const done = line("Continued run ", code(ref), " with ", { bold: safe(choice.label) }, ".");
      this.answerGate(roomId, run, ref, gate, { action: "continue", choice: choice.id }, done);
    });
  }

  private repeat(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!repeat [task/]run[#request]", ({ run, ref }, request) => {
      const gate = this.openGate(roomId, run, ref, request);
      if (!gate) return;
      const r = gate.payload.repeat;
      if (!r) return this.reply(roomId, line("Run ", code(ref), " is not in a loop that can repeat."));
      const done = line("Repeating run ", code(ref), ` from step ${safe(r.toStepId)} (pass ${r.iteration} of ${r.maxIterations}).`);
      this.answerGate(roomId, run, ref, gate, { action: "repeat" }, done);
    });
  }

  /** Sends an answer to `gate`, validated with the schema REST and the manager tools use; replies with `done` or the error. */
  private answerGate(
    roomId: string,
    run: RunRecord,
    ref: string,
    gate: InterventionRequest,
    answer: Omit<InterventionAnswer, "stepId">,
    done: RichText,
  ): void {
    const parsed = GateAnswer.safeParse({ ...answer, stepId: gate.stepId ?? "" });
    if (!parsed.success) return this.reply(roomId, parsed.error.issues.map((i) => i.message).join("; "));
    const out = respondIntervention(this.deps, run.id, gate.payload.requestId, parsed.data);
    if (!out.ok) return this.runError(roomId, ref, out);
    this.reply(roomId, done);
  }

  private runError(roomId: string, ref: string, err: OpError): void {
    this.reply(roomId, line("That did not work for run ", code(ref), `: ${safe(opErrorMessage(err), ERROR_MAX)}`));
  }

  private runOverview(task: TaskRecord, runId: string): RunOverview | undefined {
    return runOverviews(this.deps, taskRunStates(this.deps, task).filter((r) => r.id === runId))[0];
  }

  /** The status of `run` in words, as the listings show it. */
  private runWords(task: TaskRecord, run: RunRecord): string {
    return labelText(runLabel(this.runOverview(task, run.id) ?? { status: run.status, waitsFor: null }));
  }

  /**
   * The run's open permission request `request` names, or replies why there is none. Without `request` the run must
   * have exactly one open: the manager (or the web UI) may answer requests meanwhile, so picking "the oldest" could
   * grant one the user never saw.
   */
  private openPermission(roomId: string, run: RunRecord, ref: string, request: string | undefined): PermissionRequest | undefined {
    const open = this.deps.manager.openRequests(run.id).filter(isPermission);
    return this.pickRequest(roomId, run, ref, request, open, "permission request");
  }

  /** The run's open intervention (a run has one gate open at a time), checked against `request` when given. */
  private openGate(roomId: string, run: RunRecord, ref: string, request: string | undefined): InterventionRequest | undefined {
    const gate = this.deps.manager.openRequests(run.id).findLast(isIntervention);
    return this.pickRequest(roomId, run, ref, request, gate ? [gate] : [], "question");
  }

  private pickRequest<T extends OpenRequest>(
    roomId: string,
    run: RunRecord,
    ref: string,
    request: string | undefined,
    open: T[],
    kind: string,
  ): T | undefined {
    const task = run.taskId === null ? undefined : this.deps.tasks.get(run.taskId);
    if (request !== undefined) {
      // The request's full id or its end (case-insensitive), as `requestRef` shortens it.
      const needle = request.toUpperCase();
      const matches = open.filter((ev) => ev.payload.requestId.toUpperCase().endsWith(needle));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) this.reply(roomId, line(`"${safe(request)}" matches ${matches.length} open requests of run `, code(ref), ". Give more of the id."));
      else {
        const named = code(`${ref}#${safe(request, 40)}`);
        this.reply(roomId, line(named, ` is not an open ${kind}: it was answered or timed out. `, this.taskCommand(roomId, "!requests", task), " lists the open ones."));
      }
      return undefined;
    }
    if (open.length === 1) return open[0];
    if (open.length === 0) this.reply(roomId, line("Run ", code(ref), ` has no open ${kind}.`));
    else {
      const overview = task && this.runOverview(task, run.id);
      this.reply(roomId, [[["Run ", code(ref), ` has ${open.length} open ${kind}s. Name the one you mean:`]], ...open.map((ev) => requestBlock(ref, ev, overview))]);
    }
    return undefined;
  }

  /** `withChildRun` for commands answering a request: the run reference may name it as `[task/]run#request`. */
  private withRequestRun(
    roomId: string,
    arg: string,
    command: string,
    fn: (r: { task: TaskRecord; run: RunRecord; ref: string }, request: string | undefined, rest: string) => void,
  ): void {
    const [ref, rest] = splitFirst(arg);
    const hash = ref.indexOf("#");
    if (hash < 0) return this.withChildRun(roomId, arg, command, (r, rest) => fn(r, undefined, rest));
    const request = ref.slice(hash + 1);
    if (request === "") return this.reply(roomId, usage(command));
    this.withChildRun(roomId, `${ref.slice(0, hash)} ${rest}`, command, (r, rest) => fn(r, request, rest));
  }

  /**
   * Resolves the `[task/]run` first word of `arg` (see `resolveChildRun`) and runs `fn` with it and the rest of
   * `arg`, or replies why it could not (`command`, its usage, without a run).
   */
  private withChildRun(
    roomId: string,
    arg: string,
    command: string,
    fn: (r: { task: TaskRecord; run: RunRecord; ref: string }, rest: string) => void,
  ): void {
    const [ref, rest] = splitFirst(arg);
    if (ref === "") return this.reply(roomId, usage(command));
    const r = this.resolveChildRun(roomId, ref);
    if ("error" in r) return this.reply(roomId, r.error);
    fn(r, rest);
  }

  /**
   * `[task/]run`: the task part as `resolveTask` takes it (none: the room's task); the run part, case-insensitively,
   * the task's worker run with that full id, else the only one starting with it, else the only one ending with it
   * (`!runs` shows id ends: ULID starts are timestamps, shared by runs started together). Manager runs and other
   * tasks' runs never match, so these commands only reach the task's own children.
   */
  private resolveChildRun(roomId: string, ref: string): ResolvedRun {
    const slash = ref.indexOf("/");
    const taskArg = slash < 0 ? "" : ref.slice(0, slash);
    const runArg = slash < 0 ? ref : ref.slice(slash + 1);
    if (runArg === "") return { error: line("Name a run by the 8 characters ", code("!runs"), " shows, for another task as ", code("<n|id>/<run>"), ".") };
    const t = this.resolveTask(roomId, taskArg);
    if ("error" in t) return t;
    const { task } = t;
    const needle = runArg.toUpperCase();
    const workers = this.deps.tasks.taskRuns(task.id).filter((r) => r.role === "worker");
    let matches = workers.filter((r) => r.id === needle);
    if (matches.length === 0) matches = workers.filter((r) => r.id.startsWith(needle));
    if (matches.length === 0) matches = workers.filter((r) => r.id.endsWith(needle));
    if (matches.length > 1) return { error: line(`"${safe(runArg)}" matches ${matches.length} runs of `, taskName(task), ". Give more of the id.") };
    const run = matches[0] ? this.deps.runs.get(matches[0].id) : undefined;
    if (!run) {
      if (needle.length === 26 && publicRun(this.deps, needle)) return { error: line("Run ", code(needle), " does not belong to ", taskName(task), ".") };
      return { error: line("No run of ", taskName(task), ` matches "${safe(runArg)}". `, this.taskCommand(roomId, "!runs", task), " lists the runs.") };
    }
    return { task, run, ref: this.runPrefix(roomId, task) + shortRunId(run.id) };
  }

  /** Prefix that names `task` in a `[task/]run` reference: none in its own rooms, else its `taskSelector`. */
  private runPrefix(roomId: string, task: TaskRecord): string {
    if (this.boundTask(roomId)?.id === task.id) return "";
    return `${taskSelector(task.id, this.deps.tasks.list(true).map((t) => t.id))}/`;
  }

  /** The task as commands from this room name it (empty: the room's own). */
  private selector(roomId: string, task: TaskRecord): string {
    return this.runPrefix(roomId, task).slice(0, -1);
  }

  /** `command` for `task`, as it works from this room. */
  private taskCommand(roomId: string, command: string, task: TaskRecord | undefined): Span {
    const selector = task ? this.selector(roomId, task) : "";
    return code(selector === "" ? command : `${command} ${selector}`);
  }

  private listTasks(roomId: string): void {
    const list = orderTasks(taskOverviews(this.deps, this.deps.tasks.list(false)));
    this.listings.set(
      roomId,
      list.map((t) => t.id),
    );
    const canCreate = this.cfg?.taskSettings !== undefined;
    const view = tasksView(list, this.boundTask(roomId)?.id, canCreate);
    this.reply(roomId, list.length === 0 && !canCreate ? [...view, [[NO_TASK_SETTINGS]]] : view);
  }

  private openDashboard(roomId: string, eventId: string): void {
    const { client, dashboard } = this;
    if (!client || !dashboard) return;
    this.enqueue(
      roomId,
      dashboard.open(
        roomId,
        (message, txnId) => this.sendWithRetry(client, roomId, () => ({ ...this.unmarked(roomId, message()), notice: true }), txnId),
        (tx) => this.markProcessed(tx, roomId, eventId),
      ),
    );
  }

  private statusText(roomId: string, task: TaskRecord): RichText {
    return statusView(taskOverviews(this.deps, [task])[0]!, task.integration, this.selector(roomId, task));
  }

  private runsText(roomId: string, task: TaskRecord): RichText {
    const all = orderRuns(taskRunStates(this.deps, task));
    const shown = runOverviews(this.deps, all.slice(0, RUNS_SHOWN_MAX));
    return runsView(task.title, all, shown, { selector: this.selector(roomId, task), refPrefix: this.runPrefix(roomId, task) });
  }

  /** Resolves `arg` (see `resolveTask`) and runs `fn`, or replies why it could not. */
  private withTask(roomId: string, arg: string, fn: (task: TaskRecord) => void): void {
    const r = this.resolveTask(roomId, arg);
    if ("error" in r) return this.reply(roomId, r.error);
    fn(r.task);
  }

  /**
   * No argument: the room's task. A number: an entry of the room's last `!tasks` listing. Anything else: a
   * case-insensitive id prefix over all tasks, archived ones included (so `!reopen` reaches them).
   */
  private resolveTask(roomId: string, arg: string): Resolved {
    if (arg === "") {
      const task = this.boundTask(roomId);
      return task ? { task } : { error: this.noTask(roomId) };
    }
    if (/^\d+$/.test(arg)) {
      const id = this.listings.get(roomId)?.[Number(arg) - 1];
      if (id === undefined) return { error: line(`There is no task ${clip(arg, 20)} in this room's last listing. Send `, code("!tasks"), " for a new one.") };
      const task = this.deps.tasks.get(id);
      return task ? { task } : { error: line(`Task ${clip(arg, 20)} no longer exists.`) };
    }
    const prefix = arg.toLowerCase();
    const matches = this.deps.tasks.list(true).filter((t) => t.id.toLowerCase().startsWith(prefix));
    if (matches.length === 0) return { error: line(`No task id starts with "${safe(arg)}". `, code("!tasks"), " lists the tasks.") };
    if (matches.length > 1) return { error: line(`"${safe(arg)}" matches ${matches.length} tasks. Give more of the id.`) };
    const task = this.deps.tasks.get(matches[0]!.id);
    return task ? { task } : { error: line(`No task id starts with "${safe(arg)}". `, code("!tasks"), " lists the tasks.") };
  }

  /** The room's bound task; a binding whose task is gone is dropped. */
  private boundTask(roomId: string): TaskRecord | undefined {
    const row = this.deps.db.select().from(matrixRooms).where(eq(matrixRooms.roomId, roomId)).get();
    if (!row) return undefined;
    const task = this.deps.tasks.get(row.taskId);
    if (!task) this.unbind(roomId);
    return task;
  }

  /**
   * Runs a Matrix-initiated task write with the task's status notices muted: `publish` is synchronous, so the mute
   * covers exactly the `task` items this write publishes. The user in the room sees their own change anyway.
   */
  private withMute<T>(taskId: string, roomId: string, fn: () => T): T {
    const key = `${taskId} ${roomId}`;
    this.muted.set(key, (this.muted.get(key) ?? 0) + 1);
    try {
      return fn();
    } finally {
      const n = this.muted.get(key)! - 1;
      if (n === 0) this.muted.delete(key);
      else this.muted.set(key, n);
    }
  }

  // ---- Bindings ----------------------------------------------------------------------------------

  /** Binds `roomId` to `taskId` (replacing an earlier binding of the room) and confirms in the room. */
  bind(roomId: string, taskId: string): void {
    const prev = this.deps.db.transaction((tx) => this.writeBinding(tx, roomId, taskId));
    this.bound(roomId, taskId, prev);
  }

  /** Stores the binding; returns what the room followed before. */
  private writeBinding(tx: Tx, roomId: string, taskId: string): Previous {
    const assistant = this.assistant.release(tx, roomId);
    const task = tx.select().from(matrixRooms).where(eq(matrixRooms.roomId, roomId)).get()?.taskId;
    const now = Date.now();
    tx.insert(matrixRooms)
      .values({ roomId, taskId, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: matrixRooms.roomId, set: { taskId, updatedAt: now } })
      .run();
    return { task, assistant };
  }

  /** After a stored binding: moves the subscriptions over and confirms in the room; `created`: lines about a new task. */
  private bound(roomId: string, taskId: string, prev: Previous, created?: Block): void {
    if (prev.task !== undefined && prev.task !== taskId) this.release(prev.task);
    if (prev.assistant) this.assistant.released(roomId);
    this.subscribe(taskId);
    const task = this.deps.tasks.get(taskId);
    const title = task?.title ?? taskId;
    const id = code(shortTaskId(taskId));
    const next: Span[][] = prev.assistant ? [["It no longer shows the assistant's chat. ", code("!assistant"), " brings that back."]] : [];
    const said = next.length;
    if (task?.status === "archived") next.push(["The task is archived. Send ", code("!reopen"), " before you write to its manager."]);
    if (this.drafts.isOpen(roomId)) {
      next.push(["A draft of a new task is open here: what you write answers its questions until ", code("!create"), " or ", code("!discard"), "."]);
    } else if (next.length === said) next.push(["What you write here goes to its manager."]);
    const head: Span[] = created
      ? [`Created task "${safe(title, TASK_TITLE_MAX)}" · id `, id, ". This room follows it now."]
      : ["This room now follows ", taskName({ title }), " · id ", id];
    this.reply(roomId, [[head, ...next], ...(created ? [created] : [])]);
  }

  unbind(roomId: string): void {
    const row = this.deps.db.select().from(matrixRooms).where(eq(matrixRooms.roomId, roomId)).get();
    if (!row) return;
    this.deps.db.delete(matrixRooms).where(eq(matrixRooms.roomId, roomId)).run();
    this.release(row.taskId);
  }

  /** Drops the task's subscription once no room is bound to it anymore. */
  private release(taskId: string): void {
    if (this.roomsOf(taskId).length > 0) return;
    this.subs.get(taskId)?.();
    this.subs.delete(taskId);
    this.lastStatus.delete(taskId);
  }

  private roomsOf(taskId: string): string[] {
    return this.deps.db
      .select({ roomId: matrixRooms.roomId })
      .from(matrixRooms)
      .where(eq(matrixRooms.taskId, taskId))
      .all()
      .map((r) => r.roomId);
  }

  private subscribe(taskId: string): void {
    if (this.subs.has(taskId)) return;
    const task = this.deps.tasks.get(taskId);
    if (task) this.lastStatus.set(taskId, task.status);
    this.subs.set(
      taskId,
      this.deps.tasks.subscribe(taskId, (item) => this.onTaskItem(taskId, item)),
    );
  }

  // ---- Outbound ----------------------------------------------------------------------------------

  private onTaskItem(taskId: string, item: TaskStreamItem): void {
    if (item.t === "message") return this.relay(item.message);
    if (item.t !== "task") return;
    const prev = this.lastStatus.get(taskId);
    const next = item.task.status;
    this.lastStatus.set(taskId, next);
    if (prev === undefined || prev === next) return;
    const notice = statusNotice(item.task.title, next, next === "needs_input" && taskOverviews(this.deps, [item.task])[0]!.openQuestion);
    if (!notice) return;
    for (const roomId of this.roomsOf(taskId)) {
      if (!this.muted.has(`${taskId} ${roomId}`)) this.reply(roomId, notice);
    }
  }

  /**
   * Manager rows as Markdown (questions with numbered choices), run events as notices when `notifyRuns`; never user
   * rows. Only manager rows are agent-written Markdown; what the bot adds is `RichText`. A request event shows the open
   * request with the commands that answer it (see `notifiedRequest`).
   */
  private relay(m: TaskMessage): void {
    if (m.role === "manager") {
      const chunks: MessageChunk[] = m.text.trim() === "" ? [] : sendChunks(m.text, true);
      for (const chunk of m.choices?.length ? richChunks(questionView(m.choices)) : []) {
        const last = chunks.at(-1);
        const joined = last && joinChunks(last, chunk);
        if (joined) chunks[chunks.length - 1] = joined;
        else chunks.push(chunk);
      }
      for (const roomId of this.roomsOf(m.taskId)) this.post(roomId, chunks, false);
    } else if (m.role === "event" && this.cfg?.notifyRuns) {
      const notice = this.eventNotice(m);
      for (const roomId of this.roomsOf(m.taskId)) this.reply(roomId, notice);
    }
  }

  /** Only rooms bound to the task get this, so runs and commands need no task part. */
  private eventNotice(m: TaskMessage): RichText {
    // Notes are the server's own text; an error quoted in one is wrapped for the manager, on lines of its own.
    if (m.event === "note") return line(`Note to the manager: ${safe(m.text.replace(/<\/?untrusted_pr_text>/g, ""), NOTE_MAX)}`);
    const text = safe(firstLine(m.text), HISTORY_EVENT_MAX);
    if (m.runId === undefined) return line(`Event: ${text}`);
    const ref = shortRunId(m.runId);
    const task = this.deps.tasks.get(m.taskId);
    const run = task && this.runOverview(task, m.runId);
    const request = this.notifiedRequest(m.runId, m);
    if (request) return [requestBlock(ref, request, run)];
    return run ? [runBlock(run, ref, { requests: "!requests" })] : line("Run ", code(ref), `: ${text}`);
  }

  /**
   * The open request an `intervention`/`permission`/`awaiting_user` row is about. `relay` runs inside the row's
   * append, after `RunService.ingest` stored the request. The first two embed `requestId <id>;` (so a re-delivery of
   * several open requests maps each row to its own); `awaiting_user` names none and means the run's open gate.
   */
  private notifiedRequest(runId: string, m: TaskMessage): OpenRequest | undefined {
    if (m.event !== "intervention" && m.event !== "permission" && m.event !== "awaiting_user") return undefined;
    const open = this.deps.manager.openRequests(runId);
    if (m.event === "awaiting_user") return open.findLast(isIntervention);
    return open.find((r) => m.text.includes(`requestId ${r.payload.requestId};`));
  }

  /** Bot answers to commands are notices: clients and other bots must not answer them. */
  private reply(roomId: string, text: string | RichText, canSend?: () => boolean): void {
    this.post(roomId, typeof text === "string" ? sendChunks(text) : richChunks(text), true, canSend);
  }

  private post(roomId: string, chunks: readonly MessageChunk[], notice: boolean, canSend?: () => boolean): void {
    const client = this.client;
    if (!client) return;
    for (const chunk of chunks) {
      // One transaction id per chunk, kept across its retries.
      const txnId = ulid();
      this.enqueue(roomId, () => this.sendWithRetry(client, roomId, () => ({ ...this.unmarked(roomId, chunk), notice }), txnId, canSend));
    }
  }

  /**
   * `message` as `roomId` may show it: in the assistant's room only its action cards have their mark (`matrix-assistant.ts`
   * sends those). Asked right before a send, since the room may have become the assistant's while the message waited.
   */
  private unmarked(roomId: string, message: MessageChunk): MessageChunk {
    return this.assistant.follows(roomId) ? withoutCardMark([message])[0]! : message;
  }

  /** Only a hint, so it waits for no queue and is not retried. */
  private typing(roomId: string, typing: boolean): void {
    const { client, botUserId } = this;
    if (!client || botUserId === undefined) return;
    const signal = this.abort?.signal;
    this.typingChain = this.typingChain
      .then(() => (signal?.aborted ? undefined : client.typing(roomId, botUserId, typing, TYPING_TIMEOUT_MS, signal)))
      .catch((err: unknown) => {
        if (err instanceof MatrixError && err.status === 429) this.dashboard?.limited(reconnectDelayMs(err, this.retryMs));
        if (!signal?.aborted) console.warn(`[matrix] typing notice in ${roomId} failed: ${errorText(err)}`);
      });
  }

  /**
   * Retries 429s (waiting at least their `retryAfterMs`), 5xx and network failures/timeouts with backoff, up to
   * `SEND_ATTEMPTS` tries. The room's later sends wait meanwhile, so chunks never arrive out of order. The same
   * `txnId` lets the homeserver dedupe a try that landed although it failed locally (e.g. timed out on the reply).
   * `msg` is asked for the message at every try. Returns the id of the sent event. A 429 also holds back the
   * dashboard's edits: the limit is the bot's.
   */
  private sendWithRetry(client: MatrixClient, roomId: string, msg: () => MessageChunk & { notice: boolean }, txnId: string): Promise<string>;
  private sendWithRetry(client: MatrixClient, roomId: string, msg: () => MessageChunk & { notice: boolean }, txnId: string, canSend: (() => boolean) | undefined): Promise<string | undefined>;
  private async sendWithRetry(
    client: MatrixClient,
    roomId: string,
    msg: () => MessageChunk & { notice: boolean },
    txnId: string,
    canSend?: () => boolean,
  ): Promise<string | undefined> {
    const signal = this.abort?.signal;
    let backoff = this.retryMs;
    for (let attempt = 1; ; attempt++) {
      if (canSend && !canSend()) return undefined;
      try {
        return await client.sendText(roomId, msg(), { txnId, signal });
      } catch (err) {
        const wait = reconnectDelayMs(err, backoff);
        if (err instanceof MatrixError && err.status === 429) this.dashboard?.limited(wait);
        if (!isRetryable(err) || attempt >= SEND_ATTEMPTS || signal?.aborted) throw err;
        await sleep(wait, signal, this.clock);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  private enqueue(roomId: string, fn: () => Promise<unknown>): void {
    const tail: Promise<void> = (this.sendChains.get(roomId) ?? Promise.resolve())
      .then(fn)
      .catch((err: unknown) => console.warn(`[matrix] send to ${roomId} failed: ${errorText(err)}`))
      .then(() => {
        if (this.sendChains.get(roomId) === tail) this.sendChains.delete(roomId);
      });
    this.sendChains.set(roomId, tail);
  }
}
