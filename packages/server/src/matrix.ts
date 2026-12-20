// Matrix room bridge (issue #66): a bot that relays task chats into Matrix rooms and takes commands and messages
// from there. Rooms are bound to tasks (`matrix_rooms`); manager replies and status changes of a task go to every
// room bound to it, and plain text in a bound room becomes a user message of the task. Only `allowedUsers` count.
import {
  CreateTaskBody,
  INTERVENTION_MESSAGE_ISSUE,
  InterventionAnswer,
  interventionMessageValid,
  PostTaskMessageBody,
  RUN_STATUSES,
  TASK_TITLE_MAX,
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
import { MatrixClient, MatrixError, type MatrixInvite, type MatrixMessage } from "./matrix-client";
import { safeSlice } from "./github/sanitize";
import { type OpenRequest, summarizeToolCall } from "./manager";
import { approveRun, cancelRun, type OpError, respondIntervention, respondPermission, retryRun } from "./run-ops";
import { isTerminal } from "./runs";
import { childPrUrls, TaskError } from "./tasks";

const { matrixRooms, matrixState } = schema;

type TaskRecord = typeof schema.tasks.$inferSelect;
type RunRecord = typeof schema.runs.$inferSelect;
type PermissionRequest = Extract<OpenRequest, { type: "acp.permission_request" }>;
type InterventionRequest = Extract<OpenRequest, { type: "intervention.request" }>;
type PermissionOption = PermissionRequest["payload"]["options"][number];
type Choice = { id: string; label: string };

/** Long-poll timeout of one `/sync`. */
const SYNC_TIMEOUT_MS = 30_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** `setTimeout` fires at once for longer delays; a wait this long is "until stopped" in practice. */
const SLEEP_MAX_MS = 2 ** 31 - 1;
/** Max characters of one sent message, for readability; `sendChunks` also bounds its bytes. */
export const CHUNK_MAX = 12_000;
/**
 * Max UTF-8 bytes of a sent message's JSON-encoded `body` + `formatted_body`. Homeservers reject events over 64 KiB,
 * and the event envelope (ids, hashes, signatures) needs part of that.
 */
export const CONTENT_MAX_BYTES = 48_000;
/** `sendChunks` stops halving here: a chunk this short is a few KB at most, whatever its characters. */
const CHUNK_MIN = 500;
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
const HISTORY_CUT_MARKER = "… (cut; full text in the web UI)";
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

const STATUS_NOTICES: Partial<Record<TaskStatus, string>> = {
  needs_input: "needs input.",
  done: "is done.",
  active: "is active again.",
};

const HELP = `Commands:
!tasks — list tasks (their numbers work as <n> below)
!use <n|id> — bind this room to a task and post its latest history page; plain messages then go to its manager
!leave — unbind this room
!new <title> — create a task and bind this room to it
!status [n|id] — task, manager and child runs
!runs [n|id] — child runs with their PRs
!pick [n|choice] — answer this room's task's open question by choice number, id or label (without one: show the choices)
!history [seq] — this room's task's chat, newest page first; !history <seq> shows the page before message #seq
!done, !archive, !reopen [n|id] — set the task status
!stop [n|id] — stop the task's manager run
!requests [n|id] — open permission requests and gates of the task's child runs, with the commands that answer them
!allow <run>[#request] [option] — allow the run's permission request (without an option: its only allow option)
!deny <run>[#request] — deny the run's permission request
!answer <run>[#request] <text> — send text to the session of the run's open gate
!continue <run>[#request] [choice] — continue past the run's gate (gates with choices need one: number, id or label)
!repeat <run>[#request] — repeat the ask loop of the run's gate
!retry <run> [step], !cancel <run>, !approve <run> — retry a failed or cancelled run, cancel one, approve one awaiting approval
Without <n|id>, commands act on this room's task. Ids match by prefix.
<run> is [task/]run: a worker run of this room's task, or of task <n|id> before the "/"; the 8 characters !runs shows, or any unique start or end of its id.
#request names the request (as !requests shows it): the command refuses if it is no longer open. Without it, the command needs the run to have exactly one open request of its kind.`;

/** Cap of the quoted gate question and tool call in a request line. */
const REQUEST_TEXT_MAX = 200;

/** Answers sent from Matrix pass the same schema as REST and the manager tools. */
const GateAnswer = InterventionAnswer.refine(interventionMessageValid, INTERVENTION_MESSAGE_ISSUE);

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Failures worth another try: rate limits, server errors, network failures and timeouts (status 0). */
function isRetryable(err: unknown): boolean {
  return err instanceof MatrixError && (err.status === 0 || err.status === 429 || err.status >= 500);
}

/**
 * How long the sync loop waits after `err`: the backoff, or a 429's `retryAfterMs` when that is longer, so a
 * rate-limited bot never retries before the homeserver allows it.
 */
export function reconnectDelayMs(err: unknown, backoffMs: number): number {
  if (err instanceof MatrixError && err.status === 429 && err.retryAfterMs !== undefined) return Math.max(err.retryAfterMs, backoffMs);
  return backoffMs;
}

/** Resolves after `ms`, or as soon as `signal` aborts (`Bun.sleep` cannot be cancelled, so `stop()` would wait). */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  if (signal?.aborted) {
    resolve();
    return promise;
  }
  const done = (): void => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", done);
    resolve();
  };
  const timer = setTimeout(done, Math.min(ms, SLEEP_MAX_MS));
  signal?.addEventListener("abort", done, { once: true });
  return promise;
}

const FENCE_RE = /^ {0,3}```[^`]{0,40}$/;
const FENCE_CLOSE = "```";

const HTML_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => HTML_ESCAPES[c]!);
}

/** Plain text → Matrix HTML: escaped, fenced code as `<pre><code>`, other lines joined with `<br>`. No markdown. */
export function toHtml(text: string): string {
  let html = "";
  let prevText = false;
  let code: string[] | null = null;
  for (const line of text.split("\n")) {
    if (FENCE_RE.test(line)) {
      if (code === null) code = [];
      else {
        html += `<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`;
        code = null;
        prevText = false;
      }
      continue;
    }
    if (code !== null) {
      code.push(line);
      continue;
    }
    html += (prevText ? "<br>" : "") + escapeHtml(line);
    prevText = true;
  }
  // An unclosed fence still renders as code.
  if (code !== null) html += `<pre><code>${escapeHtml(code.join("\n"))}</code></pre>`;
  return html;
}

/**
 * Splits `text` at line boundaries into chunks of at most `max` characters; a single longer line is hard-split. A
 * code fence open at the end of a chunk is closed there and reopened at the start of the next one.
 */
export function splitMessage(text: string, max = CHUNK_MAX): string[] {
  // Room for a reopened fence line (≤ 46 characters) and the closing fence.
  const pieceMax = max - 2 * (FENCE_CLOSE.length + 50);
  const chunks: string[] = [];
  let cur: string[] = [];
  let len = 0;
  /** Opening line of the fence open at the end of `cur`. */
  let fence: string | null = null;
  const flush = (): void => {
    if (fence !== null) cur.push(FENCE_CLOSE);
    chunks.push(cur.join("\n"));
    cur = fence !== null ? [fence] : [];
    len = fence?.length ?? 0;
  };
  for (const line of text.split("\n")) {
    const isFence = FENCE_RE.test(line);
    const pieces: string[] = [];
    for (let i = 0; i < line.length; i += pieceMax) pieces.push(line.slice(i, i + pieceMax));
    if (pieces.length === 0) pieces.push("");
    for (const [i, piece] of pieces.entries()) {
      const fenceAfter: string | null = isFence ? (fence === null ? line : null) : fence;
      // While a fence stays open, every chunk keeps room for its closing line.
      const closing = fenceAfter !== null ? 1 + FENCE_CLOSE.length : 0;
      // A later piece of a hard-split line starts a new chunk: joined into this one it would gain a line break.
      if (cur.length > 0 && (i > 0 || len + 1 + piece.length + closing > max)) flush();
      len += (cur.length > 0 ? 1 : 0) + piece.length;
      cur.push(piece);
      fence = fenceAfter;
    }
  }
  if (cur.length > 0) chunks.push(cur.join("\n"));
  return chunks;
}

/**
 * `text` as messages to send: `splitMessage` chunks with their HTML, each within `maxBytes` (UTF-8, JSON-encoded body
 * plus formatted body). HTML escaping (`'` → `&#39;`) and multi-byte characters can blow a chunk up to several times its
 * character count, so a chunk over the limit is split again with half the characters.
 */
export function sendChunks(text: string, maxBytes = CONTENT_MAX_BYTES, maxChars = CHUNK_MAX): { body: string; html: string }[] {
  const out: { body: string; html: string }[] = [];
  for (const body of splitMessage(text, maxChars)) {
    const html = toHtml(body);
    if (maxChars <= CHUNK_MIN || Buffer.byteLength(JSON.stringify({ body, formatted_body: html })) <= maxBytes) out.push({ body, html });
    else out.push(...sendChunks(body, maxBytes, Math.max(CHUNK_MIN, Math.floor(maxChars / 2))));
  }
  return out;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

const shortTaskId = (id: string): string => id.slice(0, 8);
// ULID prefixes are timestamps, so run ids (started in bursts) are shortened to their random tail, as in the web UI.
const shortRunId = (id: string): string => id.slice(-8);
/** `ref#request`: how commands and replies name one request of a run (request ids are runner ULIDs: their tail). */
const requestRef = (ref: string, ev: OpenRequest): string => `${ref}#${ev.payload.requestId.slice(-8)}`;

type Resolved = { task: TaskRecord } | { error: string };
/** A resolved `[task/]run` argument; `ref` is how replies name the run (task part only outside the task's rooms). */
type ResolvedRun = { task: TaskRecord; run: RunRecord; ref: string } | { error: string };

/** `text` on one line (whitespace runs collapsed), cut to `max` characters with an ellipsis. */
function clip(text: string, max: number): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
}

/** The open question, as in the web UI: the newest manager question while no user message follows it. */
function openQuestion(messages: TaskMessage[]): TaskMessage | undefined {
  const q = messages.findLast((m) => m.role === "manager" && m.answerTo === undefined && m.choices !== undefined);
  if (!q || messages.some((m) => m.role === "user" && m.seq > q.seq)) return undefined;
  return q;
}

/** `text` with a closing fence added when its fence lines leave one open, so `toHtml` shows what follows as text. */
function balanceFences(text: string): string {
  const fences = text.split("\n").filter((line) => FENCE_RE.test(line)).length;
  return fences % 2 === 0 ? text : `${text}\n${FENCE_CLOSE}`;
}

/** `YYYY-MM-DD HH:MMZ` in UTC, so history reads the same whatever the server's time zone. */
function historyTime(ts: number): string {
  const iso = new Date(ts).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)}Z`;
}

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
    const summary = head ? `"${head[1]}"${head[2] ? `: status ${head[2]}` : ""}` : "";
    return clip(`[#${m.seq} event ${m.event ?? "-"} ${m.runId ? shortRunId(m.runId) : "-"}] ${summary}`, HISTORY_EVENT_MAX);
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
  const lines = [balanceFences(`[#${m.seq} ${m.role} ${historyTime(m.ts)}] ${text}`)];
  if (cut) lines.push(HISTORY_CUT_MARKER);
  if (m.choices?.length) lines.push(clip(`choices: ${m.choices.map((c, i) => `${i + 1}. ${c.label} (${c.id})`).join(" · ")}`, HISTORY_ENTRY_MAX));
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
  const title = clip(task.title, TASK_TITLE_MAX);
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

function opError(op: OpError): string {
  return "error" in op.body ? op.body.error : op.body.errors.join("; ");
}

/** A choice by 1-based number, id or label (case-insensitive), as `!pick` and `!continue` take it. */
function matchChoice<C extends Choice>(choices: C[], arg: string): C | undefined {
  const n = /^\d+$/.test(arg) ? Number(arg) : NaN;
  const lower = arg.toLowerCase();
  return (
    (n >= 1 && n <= choices.length ? choices[n - 1] : undefined) ??
    choices.find((c) => c.id === lower) ??
    choices.find((c) => c.label.toLowerCase() === lower)
  );
}

function numberedChoices(choices: Choice[]): string {
  return choices.map((c, i) => `${i + 1}. ${c.label} (${c.id})`).join("\n");
}

function optionsText(options: PermissionOption[]): string {
  return options.map((o) => `${o.optionId} (${o.name})`).join(", ") || "none";
}

/**
 * The option `!allow` picks without an id: the only `allow_once` one, else the only `allow*` one. Several (or no)
 * candidates need an explicit id, since guessing could grant more than meant (`allow_always`).
 */
function defaultAllow(options: PermissionOption[]): PermissionOption | undefined {
  const once = options.filter((o) => o.kind === "allow_once");
  if (once.length === 1) return once[0];
  const allow = options.filter((o) => o.kind.startsWith("allow"));
  return allow.length === 1 ? allow[0] : undefined;
}

/** The session `!answer` chats with: the gate's preselected one, else the first. */
function gateSession(gate: InterventionRequest): string | undefined {
  return gate.payload.session ?? gate.payload.sessions[0]?.id;
}

/**
 * One line per open request, for `!requests` and run notices: what it asks and the commands that answer it. The
 * commands name the request, so they cannot answer a different one opened after the user read this line.
 */
function requestLine(ref: string, ev: OpenRequest): string {
  const at = requestRef(ref, ev);
  if (ev.type === "acp.permission_request") {
    const p = ev.payload;
    const allow = defaultAllow(p.options);
    const commands = `!allow ${at} ${allow ? allow.optionId : "<option>"} · !deny ${at}`;
    return `${ref} permission ${p.requestId} — ${toolCallText(p)} — options: ${optionsText(p.options)} → ${commands}`;
  }
  const p = ev.payload;
  const commands = [p.choices ? `!continue ${at} <choice>` : `!continue ${at}`];
  if (gateSession(ev) !== undefined) commands.push(`!answer ${at} <text>`);
  if (p.repeat) commands.push(`!repeat ${at}`);
  const choices = p.choices ? ` — choices: ${p.choices.map((c) => `${c.id} (${c.label})`).join(", ")}` : "";
  const question = clip(firstLine(p.message), REQUEST_TEXT_MAX);
  return `${ref} intervention ${p.requestId} [step ${ev.stepId ?? "?"}] — "${question}"${choices} → ${commands.join(" · ")}`;
}

function toolCallText(p: PermissionRequest["payload"]): string {
  return clip(summarizeToolCall(p.toolCall), REQUEST_TEXT_MAX);
}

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

  /** No I/O here: `start()` begins syncing. `retryMs`: first retry delay of a failed send or join (tests shorten it). */
  constructor(
    private readonly deps: AppDeps,
    opts: { fetch?: typeof fetch; retryMs?: number } = {},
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
    this.abort = null;
    for (const unsubscribe of this.subs.values()) unsubscribe();
    this.subs.clear();
    this.lastStatus.clear();
  }

  /** Waits until every queued send (including those queued meanwhile) has finished. */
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
      } catch (err) {
        if (signal.aborted) return;
        await failed("whoami", err);
      }
    }
    // Stopped during `whoami`: `stop()` already dropped the subscriptions, so none may be added now.
    if (signal.aborted) return;
    backoff = BACKOFF_MIN_MS;
    this.restoreBindings();
    this.loadPendingJoins();
    let since = this.getState(SYNC_SINCE);
    while (!signal.aborted) {
      try {
        await this.retryDueJoins();
        // The first sync ever only joins pending invites: replaying the rooms' history would re-send old messages.
        const initial = since === undefined;
        const res = await client.sync({ ...(initial ? {} : { since }), timeoutMs: initial ? 0 : this.syncTimeoutMs(), signal });
        if (!res) return;
        // A join failing for a retryable reason is saved as pending here, before `sync_since` moves past its invite.
        for (const invite of res.invites) await this.handleInvite(invite);
        if (!initial) {
          for (const roomId of res.truncated) {
            this.reply(roomId, "I was offline for a long time and missed the oldest messages here; resend anything still needed.");
          }
          for (const message of res.messages) await this.handleMessage(message);
        }
        // Stored only after the batch is handled: a crash mid-batch redelivers it rather than losing it. Events handled
        // before the crash are recorded (`markProcessed`), so the redelivery skips them.
        this.setState(SYNC_SINCE, res.nextBatch);
        this.pruneProcessed();
        since = res.nextBatch;
        backoff = BACKOFF_MIN_MS;
      } catch (err) {
        if (signal.aborted) return;
        await failed("sync", err);
      }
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
    if (m.sender === this.botUserId || !this.allowed.has(m.sender)) return;
    if (this.isProcessed(m.roomId, m.eventId)) return;
    const text = m.body.trim();
    if (text === "") return;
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
      this.reply(m.roomId, `That failed: ${errorText(err)}`);
    }
    this.eventFailures.delete(key);
    this.deps.db.transaction((tx) => this.markProcessed(tx, m.roomId, m.eventId));
  }

  private command(roomId: string, eventId: string, sender: string, name: string, arg: string): void {
    switch (name) {
      case "help":
        return this.reply(roomId, HELP);
      case "tasks":
      case "managers":
        return this.listTasks(roomId);
      case "use": {
        if (arg === "") return this.reply(roomId, "Usage: !use <n|id>");
        return this.withTask(roomId, arg, (task) => {
          this.bind(roomId, task.id);
          // Read after `bind` subscribed: writes are synchronous, so every later message has a higher seq and comes
          // once through the live relay.
          const page = historyPage(task, this.deps.tasks.messages(task.id));
          if (page !== undefined) this.reply(roomId, page);
        });
      }
      case "history": {
        if (arg !== "" && !/^[1-9]\d*$/.test(arg)) return this.reply(roomId, "Usage: !history [seq]");
        const task = this.boundTask(roomId);
        if (!task) return this.reply(roomId, "This room is not bound to a task. Send !use <n|id> first.");
        const messages = this.deps.tasks.messages(task.id);
        const page = historyPage(task, messages, arg === "" ? undefined : Number(arg));
        return this.reply(roomId, page ?? `Task "${task.title}" has no messages yet.`);
      }
      case "leave": {
        const task = this.boundTask(roomId);
        if (!task) return this.reply(roomId, "This room is not bound to a task.");
        this.unbind(roomId);
        return this.reply(roomId, `This room no longer follows task "${task.title}".`);
      }
      case "new": {
        if (arg === "") return this.reply(roomId, "Usage: !new <title>");
        return this.createTask(roomId, eventId, arg);
      }
      case "status":
        return this.withTask(roomId, arg, (task) => this.reply(roomId, this.statusText(task)));
      case "runs":
        return this.withTask(roomId, arg, (task) => this.reply(roomId, this.runsText(task)));
      case "done":
      case "archive":
      case "reopen": {
        const status = name === "done" ? "done" : name === "archive" ? "archived" : "active";
        return this.withTask(roomId, arg, (task) => {
          this.withMute(task.id, roomId, () => this.deps.tasks.update(task.id, { status }));
          const verb = status === "done" ? "is done" : status === "archived" ? "is archived" : "is reopened";
          this.reply(roomId, `Task "${task.title}" ${verb}.`);
        });
      }
      case "stop":
        return this.withTask(roomId, arg, (task) => {
          const run = this.deps.tasks.liveManagerRun(task);
          if (!run) return this.reply(roomId, `Task "${task.title}" has no live manager run.`);
          const out = cancelRun(this.deps, run.id);
          if (!out.ok) return this.reply(roomId, opError(out));
          this.reply(roomId, `Stopping manager run ${run.id}.`);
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
        return this.withChildRun(roomId, arg, "!retry [task/]run [step]", ({ run, ref }, step) => {
          const out = retryRun(this.deps, run.id, step === "" ? undefined : step);
          this.reply(roomId, out.ok ? `Retrying ${ref}${step === "" ? "" : ` from step ${step}`}.` : opError(out));
        });
      case "cancel":
        return this.withChildRun(roomId, arg, "!cancel [task/]run", ({ run, ref }) => {
          const out = cancelRun(this.deps, run.id);
          this.reply(roomId, out.ok ? `Cancelling ${ref}.` : opError(out));
        });
      case "approve":
        return this.withChildRun(roomId, arg, "!approve [task/]run", ({ run, ref }) => {
          const out = approveRun(this.deps, run.id, `matrix ${sender}`);
          this.reply(roomId, out.ok ? `Approved ${ref}; it is queued.` : opError(out));
        });
      default:
        return this.reply(roomId, `Unknown command !${name}. Send !help for the list.`);
    }
  }

  private plainText(roomId: string, eventId: string, text: string): void {
    const task = this.boundTask(roomId);
    if (task) {
      const body = PostTaskMessageBody.safeParse({ text });
      if (!body.success) return this.reply(roomId, `Message rejected: ${body.error.issues.map((i) => i.message).join("; ")}`);
      try {
        this.withMute(task.id, roomId, () =>
          this.deps.tasks.postMessage(task.id, body.data, { inTx: (tx) => this.markProcessed(tx, roomId, eventId) }),
        );
      } catch (err) {
        if (!(err instanceof TaskError)) throw err;
        this.reply(roomId, err.code === "archived" ? `Task "${task.title}" is archived; send !reopen first.` : err.message);
      }
      return;
    }
    if (this.cfg?.taskSettings) return this.createTask(roomId, eventId, text);
    this.reply(roomId, "This room is not bound to a task. Send !tasks and !use <n>, or !new <title>.");
  }

  /** `text`'s first line is the title, the whole text the first message. Binds the room to the new task. */
  private createTask(roomId: string, eventId: string, text: string): void {
    const settings = this.cfg?.taskSettings;
    if (!settings) return this.reply(roomId, "Tasks cannot be created from Matrix: the server config sets no matrix.taskSettings.");
    const body = CreateTaskBody.safeParse({ title: firstLine(text).slice(0, TASK_TITLE_MAX), message: text, settings });
    if (!body.success) {
      return this.reply(roomId, `Task rejected: ${body.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    }
    let createdId: string;
    let prev: string | undefined;
    try {
      // No mute needed: nothing is subscribed to a task that does not exist yet. The event record and the room's
      // binding commit with the task, so a crash leaves neither a duplicate task nor an unbound one.
      createdId = this.deps.tasks.create(body.data, null, {
        inTx: (tx, taskId) => {
          this.markProcessed(tx, roomId, eventId);
          prev = this.writeBinding(tx, roomId, taskId);
        },
      }).id;
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      return this.reply(roomId, `Task rejected: ${err.message}`);
    }
    this.bound(roomId, createdId, prev, true);
  }

  private pick(roomId: string, eventId: string, arg: string): void {
    const task = this.boundTask(roomId);
    if (!task) return this.reply(roomId, "This room is not bound to a task. Send !use <n|id> first.");
    const messages = this.deps.tasks.messages(task.id);
    const q = openQuestion(messages);
    if (!q?.choices) return this.reply(roomId, "The manager has no open question.");
    if (arg === "") return this.reply(roomId, choicesText(q));
    const choice = matchChoice(q.choices, arg);
    if (!choice) return this.reply(roomId, `No such choice.\n${choicesText(q)}`);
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
      return this.reply(roomId, err.message);
    }
    this.reply(roomId, `Picked "${choice.label}".`);
  }

  private requestsText(roomId: string, task: TaskRecord): string {
    const prefix = this.runPrefix(roomId, task);
    // `taskRuns` is newest first; requests are listed oldest run first, each run's oldest request first.
    const live = this.deps.tasks
      .taskRuns(task.id)
      .filter((r) => r.role === "worker" && !isTerminal(r.status))
      .reverse();
    const lines = live.flatMap((r) => this.deps.manager.openRequests(r.id).map((ev) => requestLine(prefix + shortRunId(r.id), ev)));
    if (lines.length === 0) return `No open requests in task "${task.title}".`;
    return [`Open requests in "${task.title}":`, ...lines].join("\n");
  }

  private allow(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!allow [task/]run[#request] [option]", ({ run, ref }, request, optionId) => {
      const req = this.openPermission(roomId, run, ref, request);
      if (!req) return;
      const at = requestRef(ref, req);
      const options = req.payload.options;
      // A named option must be one of the request's allow options: the runner turns an unknown id into a denial, and
      // takes a reject option as one (rejecting is `!deny`'s job, so `!allow` never confirms a denial as allowed).
      const allowOptions = options.filter((o) => o.kind.startsWith("allow"));
      const option = optionId === "" ? defaultAllow(options) : allowOptions.find((o) => o.optionId === optionId);
      if (!option) {
        const why = optionId === "" ? "Name the option to allow" : `${at} has no allow option "${optionId}"`;
        return this.reply(roomId, `${why}: !allow ${at} <option>. Allow options: ${optionsText(allowOptions)}`);
      }
      const out = respondPermission(this.deps, run.id, req.payload.requestId, option.optionId);
      this.reply(roomId, out.ok ? `Allowed ${option.name} (${option.optionId}) on ${at}: ${toolCallText(req.payload)}` : opError(out));
    });
  }

  private deny(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!deny [task/]run[#request]", ({ run, ref }, request, extra) => {
      if (extra !== "") return this.reply(roomId, "Usage: !deny [task/]run[#request]");
      const req = this.openPermission(roomId, run, ref, request);
      if (!req) return;
      // No reject option: `null` is a denial too (as the runner treats any answer without a known option).
      const option = req.payload.options.find((o) => o.kind.startsWith("reject"));
      const out = respondPermission(this.deps, run.id, req.payload.requestId, option?.optionId ?? null);
      const what = option ? ` ${option.name} (${option.optionId})` : "";
      this.reply(roomId, out.ok ? `Denied${what} on ${requestRef(ref, req)}: ${toolCallText(req.payload)}` : opError(out));
    });
  }

  private answer(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!answer [task/]run[#request] <text>", ({ run, ref }, request, text) => {
      if (text === "") return this.reply(roomId, "Usage: !answer [task/]run[#request] <text>");
      const gate = this.openGate(roomId, run, ref, request);
      if (!gate) return;
      const session = gateSession(gate);
      if (session === undefined) return this.reply(roomId, `This gate has no session to chat with; use !continue ${requestRef(ref, gate)}.`);
      const label = gate.payload.sessions.find((s) => s.id === session)?.label ?? session;
      this.answerGate(roomId, run, gate, { action: "message", session, text }, `Sent to ${label} on ${ref}.`);
    });
  }

  private continueGate(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!continue [task/]run[#request] [choice]", ({ run, ref }, request, pick) => {
      const gate = this.openGate(roomId, run, ref, request);
      if (!gate) return;
      const at = requestRef(ref, gate);
      const choices = gate.payload.choices;
      if (!choices) {
        if (pick !== "") return this.reply(roomId, `The gate on ${ref} has no choices; send !continue ${at}`);
        return this.answerGate(roomId, run, gate, { action: "continue" }, `Continued ${ref}.`);
      }
      const choice = pick === "" ? undefined : matchChoice(choices, pick);
      if (!choice) {
        const why = pick === "" ? "This gate needs a choice" : "No such choice";
        return this.reply(roomId, `${why}: !continue ${at} <n|choice>\n${numberedChoices(choices)}`);
      }
      this.answerGate(roomId, run, gate, { action: "continue", choice: choice.id }, `Continued ${ref} with "${choice.label}".`);
    });
  }

  private repeat(roomId: string, arg: string): void {
    this.withRequestRun(roomId, arg, "!repeat [task/]run[#request]", ({ run, ref }, request) => {
      const gate = this.openGate(roomId, run, ref, request);
      if (!gate) return;
      const r = gate.payload.repeat;
      if (!r) return this.reply(roomId, `Gate on ${ref} cannot repeat.`);
      const done = `Repeating ${ref} from step ${r.toStepId} (pass ${r.iteration} of ${r.maxIterations}).`;
      this.answerGate(roomId, run, gate, { action: "repeat" }, done);
    });
  }

  /** Sends an answer to `gate`, validated with the schema REST and the manager tools use; replies with `done` or the error. */
  private answerGate(roomId: string, run: RunRecord, gate: InterventionRequest, answer: Omit<InterventionAnswer, "stepId">, done: string): void {
    const parsed = GateAnswer.safeParse({ ...answer, stepId: gate.stepId ?? "" });
    if (!parsed.success) return this.reply(roomId, parsed.error.issues.map((i) => i.message).join("; "));
    const out = respondIntervention(this.deps, run.id, gate.payload.requestId, parsed.data);
    this.reply(roomId, out.ok ? done : opError(out));
  }

  /**
   * The run's open permission request `request` names, or replies why there is none. Without `request` the run must
   * have exactly one open: the manager (or the web UI) may answer requests meanwhile, so picking "the oldest" could
   * grant one the user never saw.
   */
  private openPermission(roomId: string, run: RunRecord, ref: string, request: string | undefined): PermissionRequest | undefined {
    const open = this.deps.manager.openRequests(run.id).filter(isPermission);
    return this.pickRequest(roomId, ref, request, open, "permission request");
  }

  /** The run's open intervention (a run has one gate open at a time), checked against `request` when given. */
  private openGate(roomId: string, run: RunRecord, ref: string, request: string | undefined): InterventionRequest | undefined {
    const gate = this.deps.manager.openRequests(run.id).findLast(isIntervention);
    return this.pickRequest(roomId, ref, request, gate ? [gate] : [], "intervention");
  }

  private pickRequest<T extends OpenRequest>(roomId: string, ref: string, request: string | undefined, open: T[], kind: string): T | undefined {
    if (request !== undefined) {
      // The request's full id or its end (case-insensitive), as `requestRef` shortens it.
      const needle = request.toUpperCase();
      const matches = open.filter((ev) => ev.payload.requestId.toUpperCase().endsWith(needle));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) this.reply(roomId, `"${request}" matches ${matches.length} open requests of ${ref}; give more of the id.`);
      else this.reply(roomId, `${ref}#${request} is not an open ${kind} (answered or timed out). Send !requests for the open ones.`);
      return undefined;
    }
    if (open.length === 1) return open[0];
    if (open.length === 0) this.reply(roomId, `${ref} has no open ${kind}.`);
    else this.reply(roomId, [`${ref} has ${open.length} open ${kind}s; name one:`, ...open.map((ev) => requestLine(ref, ev))].join("\n"));
    return undefined;
  }

  /** `withChildRun` for commands answering a request: the run reference may name it as `[task/]run#request`. */
  private withRequestRun(
    roomId: string,
    arg: string,
    usage: string,
    fn: (r: { task: TaskRecord; run: RunRecord; ref: string }, request: string | undefined, rest: string) => void,
  ): void {
    const [ref, rest] = splitFirst(arg);
    const hash = ref.indexOf("#");
    if (hash < 0) return this.withChildRun(roomId, arg, usage, (r, rest) => fn(r, undefined, rest));
    const request = ref.slice(hash + 1);
    if (request === "") return this.reply(roomId, `Usage: ${usage}`);
    this.withChildRun(roomId, `${ref.slice(0, hash)} ${rest}`, usage, (r, rest) => fn(r, request, rest));
  }

  /**
   * Resolves the `[task/]run` first word of `arg` (see `resolveChildRun`) and runs `fn` with it and the rest of
   * `arg`, or replies why it could not (`usage` without a run).
   */
  private withChildRun(roomId: string, arg: string, usage: string, fn: (r: { task: TaskRecord; run: RunRecord; ref: string }, rest: string) => void): void {
    const [ref, rest] = splitFirst(arg);
    if (ref === "") return this.reply(roomId, `Usage: ${usage}`);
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
    if (runArg === "") return { error: "Name a run: [task/]run, e.g. the 8 characters !runs shows." };
    const t = this.resolveTask(roomId, taskArg);
    if ("error" in t) return t;
    const { task } = t;
    const needle = runArg.toUpperCase();
    const workers = this.deps.tasks.taskRuns(task.id).filter((r) => r.role === "worker");
    let matches = workers.filter((r) => r.id === needle);
    if (matches.length === 0) matches = workers.filter((r) => r.id.startsWith(needle));
    if (matches.length === 0) matches = workers.filter((r) => r.id.endsWith(needle));
    if (matches.length > 1) return { error: `"${runArg}" matches ${matches.length} child runs of task "${task.title}"; give more of the id.` };
    const run = matches[0] ? this.deps.runs.get(matches[0].id) : undefined;
    if (!run) {
      if (needle.length === 26 && this.deps.runs.get(needle)) return { error: `Run ${needle} is not a child run of task "${task.title}".` };
      return { error: `No child run of task "${task.title}" matches "${runArg}".` };
    }
    return { task, run, ref: this.runPrefix(roomId, task) + shortRunId(run.id) };
  }

  /**
   * Prefix that names `task` in a `[task/]run` reference: none in its own rooms, else the shortest start of its id
   * (at least `shortTaskId`'s 8 characters) that `resolveTask` maps to it alone. ULID starts are timestamps, so tasks
   * created close together share their first characters. An all-digit start would read as a `!tasks` number.
   */
  private runPrefix(roomId: string, task: TaskRecord): string {
    if (this.boundTask(roomId)?.id === task.id) return "";
    const others = this.deps.tasks
      .list(true)
      .filter((t) => t.id !== task.id)
      .map((t) => t.id.toLowerCase());
    const id = task.id.toLowerCase();
    for (let len = shortTaskId(id).length; len < id.length; len++) {
      const start = id.slice(0, len);
      if (!/^\d+$/.test(start) && !others.some((o) => o.startsWith(start))) return `${task.id.slice(0, len)}/`;
    }
    return `${task.id}/`;
  }

  private listTasks(roomId: string): void {
    const list = this.deps.tasks.list(false);
    this.listings.set(
      roomId,
      list.map((t) => t.id),
    );
    if (list.length === 0) return this.reply(roomId, "No tasks. Create one with !new <title>.");
    const bound = this.boundTask(roomId)?.id;
    const lines = list.map((t, i) => {
      const runs = this.deps.tasks.taskRuns(t.id);
      const manager = t.managerRunId ? runs.find((r) => r.id === t.managerRunId)?.status : undefined;
      const children = runs.filter((r) => r.role !== "manager");
      const running = children.filter((r) => r.status === "running").length;
      return `${i + 1}. ${shortTaskId(t.id)} ${t.title} — ${t.status}, manager ${manager ?? "-"}, runs ${running}/${children.length}${t.id === bound ? " *" : ""}`;
    });
    this.reply(roomId, lines.join("\n"));
  }

  private statusText(task: TaskRecord): string {
    const runs = this.deps.tasks.taskRuns(task.id);
    const manager = task.managerRunId ? runs.find((r) => r.id === task.managerRunId) : undefined;
    const lines = [`Task "${task.title}" (${task.id}): ${task.status}`, `Manager: ${manager ? `${manager.id} ${manager.status}` : "none yet"}`];
    const integration = Object.entries(task.integration);
    if (integration.length === 0) lines.push("Integration: none yet");
    for (const [repo, e] of integration) {
      lines.push(`${repo}: branch ${e.branch}${e.finalPr ? `, final PR #${e.finalPr.number} ${e.finalPr.url}` : ""}`);
    }
    const children = runs.filter((r) => r.role !== "manager");
    const counts = RUN_STATUSES.map((s) => [s, children.filter((r) => r.status === s).length] as const).filter(([, n]) => n > 0);
    lines.push(`Child runs: ${counts.length > 0 ? counts.map(([s, n]) => `${n} ${s}`).join(", ") : "none"}`);
    return lines.join("\n");
  }

  private runsText(task: TaskRecord): string {
    const children = this.deps.tasks.taskRuns(task.id).filter((r) => r.role !== "manager");
    if (children.length === 0) return `Task "${task.title}" has no child runs yet.`;
    const lines = children.map((r) => {
      const record = this.deps.tasks.run(r.id);
      const prs = record ? childPrUrls(this.deps.db, record) : [];
      return `${shortRunId(r.id)} ${r.name ?? r.flowName}: ${r.status}${prs.length > 0 ? ` ${prs.join(" ")}` : ""}`;
    });
    return [`Runs of "${task.title}":`, ...lines].join("\n");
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
      return task ? { task } : { error: "This room is not bound to a task. Name one (<n> from !tasks, or an id) or send !use first." };
    }
    if (/^\d+$/.test(arg)) {
      const id = this.listings.get(roomId)?.[Number(arg) - 1];
      if (id === undefined) return { error: `No task ${arg} in this room's last !tasks listing.` };
      const task = this.deps.tasks.get(id);
      return task ? { task } : { error: `Task ${arg} no longer exists.` };
    }
    const prefix = arg.toLowerCase();
    const matches = this.deps.tasks.list(true).filter((t) => t.id.toLowerCase().startsWith(prefix));
    if (matches.length === 0) return { error: `No task id starts with "${arg}".` };
    if (matches.length > 1) return { error: `"${arg}" matches ${matches.length} tasks; give more of the id.` };
    const task = this.deps.tasks.get(matches[0]!.id);
    return task ? { task } : { error: `No task id starts with "${arg}".` };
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
    this.bound(roomId, taskId, prev, false);
  }

  /** Stores the binding; returns the task the room was bound to before, if any. */
  private writeBinding(tx: Tx, roomId: string, taskId: string): string | undefined {
    const prev = tx.select().from(matrixRooms).where(eq(matrixRooms.roomId, roomId)).get()?.taskId;
    const now = Date.now();
    tx.insert(matrixRooms)
      .values({ roomId, taskId, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: matrixRooms.roomId, set: { taskId, updatedAt: now } })
      .run();
    return prev;
  }

  /** After a stored binding: moves the subscriptions over and confirms in the room. */
  private bound(roomId: string, taskId: string, prev: string | undefined, created: boolean): void {
    if (prev !== undefined && prev !== taskId) this.release(prev);
    this.subscribe(taskId);
    const task = this.deps.tasks.get(taskId);
    const what = `task "${task?.title ?? taskId}" (${shortTaskId(taskId)})`;
    this.reply(roomId, `${created ? `Created ${what}; this room follows it` : `This room now follows ${what}`}. Plain messages go to its manager.`);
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
    const notice = STATUS_NOTICES[next];
    if (!notice) return;
    for (const roomId of this.roomsOf(taskId)) {
      if (!this.muted.has(`${taskId} ${roomId}`)) this.send(roomId, `Task "${item.task.title}" ${notice}`, true);
    }
  }

  /**
   * Manager rows as text (questions with numbered choices), run events as notices when `notifyRuns`; never user rows.
   * A request event names the open request with the commands that answer it (see `notifiedRequest`).
   */
  private relay(m: TaskMessage): void {
    if (m.role === "manager") {
      const choices = m.choices?.length ? `\n\n${choicesText(m)}` : "";
      this.toRooms(m.taskId, `${m.text}${choices}`, false);
    } else if (m.role === "event" && this.cfg?.notifyRuns) {
      const request = m.runId ? this.notifiedRequest(m.runId, m) : undefined;
      // Only rooms bound to the task get this, so the run needs no task prefix.
      const line = request ? requestLine(shortRunId(m.runId!), request) : `${m.runId ? shortRunId(m.runId) : "-"}: ${firstLine(m.text)}`;
      this.toRooms(m.taskId, `[${m.event ?? "event"}] ${line}`, true);
    }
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

  private toRooms(taskId: string, text: string, notice: boolean): void {
    for (const roomId of this.roomsOf(taskId)) this.send(roomId, text, notice);
  }

  /** Bot answers to commands are notices: clients and other bots must not answer them. */
  private reply(roomId: string, text: string): void {
    this.send(roomId, text, true);
  }

  private send(roomId: string, text: string, notice: boolean): void {
    const client = this.client;
    if (!client || text.trim() === "") return;
    for (const chunk of sendChunks(text)) {
      // One transaction id per chunk, kept across its retries.
      const txnId = ulid();
      this.enqueue(roomId, () => this.sendWithRetry(client, roomId, { ...chunk, notice }, txnId));
    }
  }

  /**
   * Retries 429s (waiting at least their `retryAfterMs`), 5xx and network failures/timeouts with backoff, up to
   * `SEND_ATTEMPTS` tries. The room's later sends wait meanwhile, so chunks never arrive out of order. The same
   * `txnId` lets the homeserver dedupe a try that landed although it failed locally (e.g. timed out on the reply).
   */
  private async sendWithRetry(
    client: MatrixClient,
    roomId: string,
    msg: { body: string; html: string; notice: boolean },
    txnId: string,
  ): Promise<void> {
    const signal = this.abort?.signal;
    let backoff = this.retryMs;
    for (let attempt = 1; ; attempt++) {
      try {
        await client.sendText(roomId, msg, { txnId, signal });
        return;
      } catch (err) {
        if (!isRetryable(err) || attempt >= SEND_ATTEMPTS || signal?.aborted) throw err;
        await sleep(reconnectDelayMs(err, backoff), signal);
        backoff = Math.min(backoff * 2, BACKOFF_MAX_MS);
      }
    }
  }

  private enqueue(roomId: string, fn: () => Promise<void>): void {
    const tail: Promise<void> = (this.sendChains.get(roomId) ?? Promise.resolve())
      .then(fn)
      .catch((err: unknown) => console.warn(`[matrix] send to ${roomId} failed: ${errorText(err)}`))
      .then(() => {
        if (this.sendChains.get(roomId) === tail) this.sendChains.delete(roomId);
      });
    this.sendChains.set(roomId, tail);
  }
}

function choicesText(q: TaskMessage): string {
  return `${numberedChoices(q.choices ?? [])}\n\nReply with !pick <n>`;
}
