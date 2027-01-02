import { ulid } from "ulid";
import { z } from "zod";

export class MatrixError extends Error {
  /**
   * `status` is the homeserver's HTTP status, or 0 for network failures and timeouts. `retryAfterMs`: on a 429, the
   * wait the homeserver asked for (`retry_after_ms` or `Retry-After`, the larger one). `errcode`: the Matrix error code
   * of the body; without one the answer may come from a proxy in front of the homeserver.
   */
  constructor(
    message: string,
    readonly status: number,
    readonly retryAfterMs?: number,
    readonly errcode?: string,
  ) {
    super(message);
    this.name = "MatrixError";
  }
}

/** Plain-text room message (`m.text`), or a notice of the bot itself; edits, others' notices and other msgtypes are not reported. */
export interface MatrixMessage {
  roomId: string;
  eventId: string;
  sender: string;
  body: string;
  msgtype: "m.text" | "m.notice";
}

export function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** How long to wait after `err`: `backoffMs`, or a 429's `retryAfterMs` when that is longer, so no request comes before the homeserver allows it. */
export function reconnectDelayMs(err: unknown, backoffMs: number): number {
  if (err instanceof MatrixError && err.status === 429 && err.retryAfterMs !== undefined) return Math.max(err.retryAfterMs, backoffMs);
  return backoffMs;
}

export interface MatrixInvite {
  roomId: string;
  inviter: string;
}

export interface MatrixSync {
  /** Pass as `since` to the next `sync`. */
  nextBatch: string;
  /**
   * Includes the bot's own messages; dropping them is the caller's job. Per room oldest first: events a limited
   * timeline left out are fetched from `/messages` back to `since`.
   */
  messages: MatrixMessage[];
  invites: MatrixInvite[];
  /** Events that were redacted (removed), whatever they were. */
  redacted: { roomId: string; eventId: string }[];
  /** Rooms whose gap was too long to fetch completely: their oldest missed messages are not in `messages`. */
  truncated: string[];
}

export interface MatrixClientOptions {
  /** No trailing slash. */
  homeserverUrl: string;
  accessToken: string;
  /** Resolved (and cached) by `whoami` when omitted; invite parsing uses it. */
  userId?: string;
  fetch?: typeof fetch;
  /** How long past its long-poll `timeoutMs` a `sync` may take before it fails; tests shorten it. */
  syncGraceMs?: number;
  /** Deadline of every other request; tests shorten it. */
  requestTimeoutMs?: number;
}

/**
 * A long poll the homeserver should answer within `timeoutMs` gets this much longer before it fails locally: a
 * half-open connection would otherwise hang the sync loop forever.
 */
const SYNC_GRACE_MS = 10_000;
/** Deadline of every other request (body included), for the same reason: a hung send would block its room's queue. */
const REQUEST_TIMEOUT_MS = 30_000;

/** Per joined room: the newest timeline events only; lazy-loaded members keep large rooms cheap. */
const SYNC_FILTER = JSON.stringify({ room: { timeline: { limit: 20 }, state: { lazy_load_members: true } } });
/** Backfill of a limited timeline: messages and redactions only, this many per `/messages` page, at most this many pages per room. */
const MESSAGES_FILTER = JSON.stringify({ types: ["m.room.message", "m.room.redaction"], lazy_load_members: true });
const BACKFILL_PAGE = 100;
const BACKFILL_MAX_PAGES = 10;

// Events are parsed one by one (see `sync`), so a redacted or odd event drops alone instead of failing the whole sync.
const RoomEvent = z.object({
  type: z.string(),
  sender: z.string(),
  content: z.record(z.string(), z.unknown()),
  event_id: z.string().optional(),
  state_key: z.string().optional(),
  /** Redactions: the event removed, in room versions before 11 (later ones have it in `content`). */
  redacts: z.string().optional().catch(undefined),
});
type RoomEvent = z.infer<typeof RoomEvent>;

const SyncResponse = z.object({
  next_batch: z.string(),
  rooms: z
    .object({
      join: z
        .record(
          z.string(),
          z.object({
            timeline: z
              .object({ events: z.array(z.unknown()).optional(), limited: z.boolean().optional(), prev_batch: z.string().optional() })
              .optional(),
          }),
        )
        .optional(),
      invite: z
        .record(z.string(), z.object({ invite_state: z.object({ events: z.array(z.unknown()).optional() }).optional() }))
        .optional(),
    })
    .optional(),
});

/** `end` is omitted once there is nothing further to page to. */
const MessagesResponse = z.object({ chunk: z.array(z.unknown()), end: z.string().optional() });

// `retry_after_ms` falls back to undefined when malformed, so a bad value does not hide `errcode`/`error`.
const ErrorBody = z.object({
  errcode: z.string().optional(),
  error: z.string().optional(),
  retry_after_ms: z.number().optional().catch(undefined),
});

/** The wait a 429 asks for, in ms: the larger of the body's `retry_after_ms` and `Retry-After` (seconds or HTTP date). */
function retryAfterMs(res: Response, bodyMs: number | undefined): number | undefined {
  const waits: number[] = [];
  if (bodyMs !== undefined && Number.isFinite(bodyMs) && bodyMs >= 0) waits.push(bodyMs);
  const header = res.headers.get("Retry-After")?.trim();
  if (header) {
    if (/^\d+$/.test(header)) waits.push(Number(header) * 1000);
    else {
      const at = Date.parse(header);
      if (!Number.isNaN(at)) waits.push(Math.max(0, at - Date.now()));
    }
  }
  return waits.length > 0 ? Math.max(...waits) : undefined;
}

function roomEvents(raw: unknown[] | undefined): RoomEvent[] {
  const events: RoomEvent[] = [];
  for (const e of raw ?? []) {
    const parsed = RoomEvent.safeParse(e);
    if (parsed.success) events.push(parsed.data);
  }
  return events;
}

function isEdit(content: Record<string, unknown>): boolean {
  if ("m.new_content" in content) return true;
  const rel = content["m.relates_to"];
  return typeof rel === "object" && rel !== null && "rel_type" in rel && rel.rel_type === "m.replace";
}

function textMessage(roomId: string, e: RoomEvent, botUserId: string | undefined): MatrixMessage | null {
  const { body, msgtype } = e.content;
  if (e.type !== "m.room.message" || typeof body !== "string" || !e.event_id) return null;
  if (msgtype !== "m.text" && !(msgtype === "m.notice" && e.sender === botUserId)) return null;
  if (isEdit(e.content)) return null;
  return { roomId, eventId: e.event_id, sender: e.sender, body, msgtype };
}

function redactedEvent(e: RoomEvent): string | null {
  if (e.type !== "m.room.redaction") return null;
  // The top-level field first: where it is the real target (room versions before 11), `content` is up to the sender.
  const target = e.redacts ?? e.content.redacts;
  return typeof target === "string" ? target : null;
}

/** Minimal Matrix client-server API client (v3) for the bot: whoami, long-poll sync, send, join. */
export class MatrixClient {
  private readonly baseUrl: string;
  private readonly accessToken: string;
  private readonly fetchFn: typeof fetch;
  private readonly syncGraceMs: number;
  private readonly requestTimeoutMs: number;
  private userId: string | undefined;

  constructor(opts: MatrixClientOptions) {
    this.baseUrl = `${opts.homeserverUrl}/_matrix/client/v3`;
    this.accessToken = opts.accessToken;
    this.userId = opts.userId;
    this.fetchFn = opts.fetch ?? fetch;
    this.syncGraceMs = opts.syncGraceMs ?? SYNC_GRACE_MS;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  }

  /** Server text can echo the token (a proxy error page, a verbose 401); it never reaches an error message. */
  private redact(s: string): string {
    // Plain-text split/join, not a regex: the token may contain regex metacharacters.
    return this.accessToken === "" ? s : s.split(this.accessToken).join("«redacted»");
  }

  /**
   * The token goes only into the Authorization header, never into the URL; server text quoted in errors is redacted.
   * Every request has a deadline (`timeoutMs`, default `requestTimeoutMs`, body included); running past it fails with
   * a status-0 "timed out" `MatrixError`. Failures after the caller's `signal` aborted are rethrown unchanged so the
   * caller can tell them apart.
   */
  private async request<T>(
    method: string,
    path: string,
    opts: { query?: URLSearchParams; body?: unknown; signal?: AbortSignal | undefined; timeoutMs?: number; schema: z.ZodType<T> },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}${opts.query ? `?${opts.query}` : ""}`;
    const what = `Matrix ${method} ${path}`;
    const deadline = AbortSignal.timeout(opts.timeoutMs ?? this.requestTimeoutMs);
    const signal = opts.signal ? AbortSignal.any([opts.signal, deadline]) : deadline;
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          ...(opts.body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(opts.body === undefined ? {} : { body: JSON.stringify(opts.body) }),
        signal,
      });
      text = await res.text();
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      if (deadline.aborted) throw new MatrixError(`${what} timed out`, 0);
      throw new MatrixError(`${what} failed: ${this.redact(errorText(err))}`, 0);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const err = ErrorBody.safeParse(json);
      // Redact before cutting, so a token straddling the cut is not left half visible.
      const detail =
        err.success && (err.data.errcode || err.data.error)
          ? [err.data.errcode, err.data.error].filter((s): s is string => !!s).map((s) => this.redact(s)).join(": ")
          : this.redact(text).slice(0, 200);
      const retry = res.status === 429 ? retryAfterMs(res, err.success ? err.data.retry_after_ms : undefined) : undefined;
      throw new MatrixError(`${what} → ${res.status}${detail ? `: ${detail}` : ""}`, res.status, retry, err.success ? err.data.errcode : undefined);
    }
    const parsed = opts.schema.safeParse(json);
    if (!parsed.success) throw new MatrixError(`${what}: malformed response`, res.status);
    return parsed.data;
  }

  /** The bot's user id; cached for invite parsing. */
  async whoami(signal?: AbortSignal): Promise<string> {
    const res = await this.request("GET", "/account/whoami", { signal, schema: z.object({ user_id: z.string() }) });
    this.userId = res.user_id;
    return res.user_id;
  }

  /**
   * Long-polls `/sync`. Returns null when `signal` aborted: there is no `nextBatch` to persist then. A sync that
   * outlasts `timeoutMs` plus the grace period (body included) fails with a status-0 "timed out" `MatrixError`;
   * other failures throw `MatrixError` too. A room whose timeline came back `limited` gets the left-out messages
   * from `/messages` (back to `since`), so nothing is skipped after downtime; without `since` there is nothing to
   * catch up on.
   */
  async sync(opts: { since?: string; timeoutMs: number; signal?: AbortSignal }): Promise<MatrixSync | null> {
    const query = new URLSearchParams({ timeout: String(opts.timeoutMs), filter: SYNC_FILTER });
    if (opts.since !== undefined) query.set("since", opts.since);
    const messages: MatrixMessage[] = [];
    const redacted: MatrixSync["redacted"] = [];
    const truncated: string[] = [];
    let res: z.infer<typeof SyncResponse>;
    try {
      res = await this.request("GET", "/sync", {
        query,
        signal: opts.signal,
        timeoutMs: opts.timeoutMs + this.syncGraceMs,
        schema: SyncResponse,
      });
      for (const [roomId, room] of Object.entries(res.rooms?.join ?? {})) {
        const timeline = room.timeline;
        let events = roomEvents(timeline?.events);
        if (opts.since !== undefined && timeline?.limited) {
          if (timeline.prev_batch === undefined) truncated.push(roomId);
          else {
            const gap = await this.backfill(roomId, timeline.prev_batch, opts.since, opts.signal);
            if (gap.truncated) truncated.push(roomId);
            events = [...gap.events, ...events];
          }
        }
        for (const e of events) {
          const m = textMessage(roomId, e, this.userId);
          if (m) messages.push(m);
          const eventId = redactedEvent(e);
          if (eventId !== null) redacted.push({ roomId, eventId });
        }
      }
    } catch (err) {
      if (opts.signal?.aborted) return null;
      throw err;
    }

    const invites: MatrixInvite[] = [];
    for (const [roomId, room] of Object.entries(res.rooms?.invite ?? {})) {
      const member = roomEvents(room.invite_state?.events).find(
        (e) =>
          e.type === "m.room.member" &&
          e.content.membership === "invite" &&
          (this.userId === undefined || e.state_key === this.userId),
      );
      if (member?.sender) invites.push({ roomId, inviter: member.sender });
    }

    return { nextBatch: res.next_batch, messages, invites, redacted, truncated };
  }

  /**
   * Pages `/messages` backwards from `from` (a limited timeline's `prev_batch`) to `to` (the sync's `since`); returns
   * the events oldest first. After `BACKFILL_MAX_PAGES` it stops with `truncated`: the oldest part of the gap is lost.
   */
  private async backfill(
    roomId: string,
    from: string,
    to: string,
    signal: AbortSignal | undefined,
  ): Promise<{ events: RoomEvent[]; truncated: boolean }> {
    const newestFirst: RoomEvent[] = [];
    let token = from;
    for (let page = 0; page < BACKFILL_MAX_PAGES; page++) {
      const query = new URLSearchParams({ from: token, to, dir: "b", limit: String(BACKFILL_PAGE), filter: MESSAGES_FILTER });
      const res = await this.request("GET", `/rooms/${encodeURIComponent(roomId)}/messages`, { query, signal, schema: MessagesResponse });
      newestFirst.push(...roomEvents(res.chunk));
      // Only a missing `end` means the gap is exhausted: an empty `chunk` may just be a page the filter emptied.
      if (res.end === undefined) return { events: newestFirst.reverse(), truncated: false };
      token = res.end;
    }
    return { events: newestFirst.reverse(), truncated: true };
  }

  /**
   * Sends `body` (and `html` as its formatted variant); `notice` sends an `m.notice`, which bots must not answer.
   * A retry passes the same `txnId`, so the homeserver dedupes a send that did land before it failed locally.
   * An empty `m.mentions` mentions nobody: without it clients scan the text, and relayed agent or PR text containing
   * `@room` or a user id would notify people. `replaces` makes it an edit of that event of the bot: `m.new_content` is the
   * new text, the outer one the fallback for clients without edits. Returns the id of the sent event.
   */
  async sendText(
    roomId: string,
    msg: { body: string; html?: string; notice?: boolean; replaces?: string },
    opts: { txnId?: string; signal?: AbortSignal | undefined } = {},
  ): Promise<string> {
    const txnId = opts.txnId ?? ulid();
    const content = (prefix = "") => ({
      msgtype: msg.notice ? "m.notice" : "m.text",
      body: prefix + msg.body,
      ...(msg.html === undefined ? {} : { format: "org.matrix.custom.html", formatted_body: prefix + msg.html }),
      "m.mentions": { user_ids: [], room: false },
    });
    const res = await this.request("PUT", `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(txnId)}`, {
      body:
        msg.replaces === undefined
          ? content()
          : { ...content("* "), "m.new_content": content(), "m.relates_to": { rel_type: "m.replace", event_id: msg.replaces } },
      signal: opts.signal,
      schema: z.object({ event_id: z.string() }),
    });
    return res.event_id;
  }

  /** Shows or clears "is typing" of the bot, `userId`; a shown one goes away by itself after `timeoutMs`. */
  async typing(roomId: string, userId: string, typing: boolean, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    await this.request("PUT", `/rooms/${encodeURIComponent(roomId)}/typing/${encodeURIComponent(userId)}`, {
      body: typing ? { typing, timeout: timeoutMs } : { typing },
      signal,
      schema: z.unknown(),
    });
  }

  async join(roomId: string, signal?: AbortSignal): Promise<void> {
    await this.request("POST", `/rooms/${encodeURIComponent(roomId)}/join`, {
      body: {},
      signal,
      schema: z.object({ room_id: z.string() }),
    });
  }
}
