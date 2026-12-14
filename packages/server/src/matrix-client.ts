import { ulid } from "ulid";
import { z } from "zod";

export class MatrixError extends Error {
  /** `status` is the homeserver's HTTP status, or 0 for network failures. */
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = "MatrixError";
  }
}

/** Plain-text room message (`m.text`); edits, notices and other msgtypes are not reported. */
export interface MatrixMessage {
  roomId: string;
  eventId: string;
  sender: string;
  body: string;
  msgtype: "m.text";
}

export interface MatrixInvite {
  roomId: string;
  inviter: string;
}

export interface MatrixSync {
  /** Pass as `since` to the next `sync`. */
  nextBatch: string;
  /** Includes the bot's own messages; dropping them is the caller's job. */
  messages: MatrixMessage[];
  invites: MatrixInvite[];
}

export interface MatrixClientOptions {
  /** No trailing slash. */
  homeserverUrl: string;
  accessToken: string;
  /** Resolved (and cached) by `whoami` when omitted; invite parsing uses it. */
  userId?: string;
  fetch?: typeof fetch;
}

/** Per joined room: the newest timeline events only; lazy-loaded members keep large rooms cheap. */
const SYNC_FILTER = JSON.stringify({ room: { timeline: { limit: 20 }, state: { lazy_load_members: true } } });

// Events are parsed one by one (see `sync`), so a redacted or odd event drops alone instead of failing the whole sync.
const RoomEvent = z.object({
  type: z.string(),
  sender: z.string(),
  content: z.record(z.string(), z.unknown()),
  event_id: z.string().optional(),
  state_key: z.string().optional(),
});
type RoomEvent = z.infer<typeof RoomEvent>;

const SyncResponse = z.object({
  next_batch: z.string(),
  rooms: z
    .object({
      join: z.record(z.string(), z.object({ timeline: z.object({ events: z.array(z.unknown()).optional() }).optional() })).optional(),
      invite: z
        .record(z.string(), z.object({ invite_state: z.object({ events: z.array(z.unknown()).optional() }).optional() }))
        .optional(),
    })
    .optional(),
});

const ErrorBody = z.object({ errcode: z.string().optional(), error: z.string().optional() });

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

/** Minimal Matrix client-server API client (v3) for the bot: whoami, long-poll sync, send, join. */
export class MatrixClient {
  private readonly baseUrl: string;
  private readonly accessToken: string;
  private readonly fetchFn: typeof fetch;
  private userId: string | undefined;

  constructor(opts: MatrixClientOptions) {
    this.baseUrl = `${opts.homeserverUrl}/_matrix/client/v3`;
    this.accessToken = opts.accessToken;
    this.userId = opts.userId;
    this.fetchFn = opts.fetch ?? fetch;
  }

  /**
   * The token goes only into the Authorization header, never into the URL or an error message.
   * Failures after the caller's `signal` aborted are rethrown unchanged so the caller can tell them apart.
   */
  private async request<T>(
    method: string,
    path: string,
    opts: { query?: URLSearchParams; body?: unknown; signal?: AbortSignal; schema: z.ZodType<T> },
  ): Promise<T> {
    const url = `${this.baseUrl}${path}${opts.query ? `?${opts.query}` : ""}`;
    const what = `Matrix ${method} ${path}`;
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
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      text = await res.text();
    } catch (err) {
      if (opts.signal?.aborted) throw err;
      throw new MatrixError(`${what} failed: ${err instanceof Error ? err.message : String(err)}`, 0);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const err = ErrorBody.safeParse(json);
      const detail =
        err.success && (err.data.errcode || err.data.error)
          ? [err.data.errcode, err.data.error].filter(Boolean).join(": ")
          : text.slice(0, 200);
      throw new MatrixError(`${what} → ${res.status}${detail ? `: ${detail}` : ""}`, res.status);
    }
    const parsed = opts.schema.safeParse(json);
    if (!parsed.success) throw new MatrixError(`${what}: malformed response`, res.status);
    return parsed.data;
  }

  /** The bot's user id; cached for invite parsing. */
  async whoami(): Promise<string> {
    const res = await this.request("GET", "/account/whoami", { schema: z.object({ user_id: z.string() }) });
    this.userId = res.user_id;
    return res.user_id;
  }

  /**
   * Long-polls `/sync`. Returns null when `signal` aborted: there is no `nextBatch` to persist then.
   * Other failures throw `MatrixError`.
   */
  async sync(opts: { since?: string; timeoutMs: number; signal?: AbortSignal }): Promise<MatrixSync | null> {
    const query = new URLSearchParams({ timeout: String(opts.timeoutMs), filter: SYNC_FILTER });
    if (opts.since !== undefined) query.set("since", opts.since);
    let res: z.infer<typeof SyncResponse>;
    try {
      res = await this.request("GET", "/sync", { query, signal: opts.signal, schema: SyncResponse });
    } catch (err) {
      if (opts.signal?.aborted) return null;
      throw err;
    }

    const messages: MatrixMessage[] = [];
    for (const [roomId, room] of Object.entries(res.rooms?.join ?? {})) {
      for (const e of roomEvents(room.timeline?.events)) {
        const { body, msgtype } = e.content;
        if (e.type !== "m.room.message" || msgtype !== "m.text" || typeof body !== "string" || !e.event_id) continue;
        if (isEdit(e.content)) continue;
        messages.push({ roomId, eventId: e.event_id, sender: e.sender, body, msgtype: "m.text" });
      }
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

    return { nextBatch: res.next_batch, messages, invites };
  }

  /** Sends `body` (and `html` as its formatted variant); `notice` sends an `m.notice`, which bots must not answer. */
  async sendText(roomId: string, msg: { body: string; html?: string; notice?: boolean }): Promise<void> {
    await this.request("PUT", `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/${encodeURIComponent(ulid())}`, {
      body: {
        msgtype: msg.notice ? "m.notice" : "m.text",
        body: msg.body,
        ...(msg.html === undefined ? {} : { format: "org.matrix.custom.html", formatted_body: msg.html }),
      },
      schema: z.object({ event_id: z.string() }),
    });
  }

  async join(roomId: string): Promise<void> {
    await this.request("POST", `/rooms/${encodeURIComponent(roomId)}/join`, {
      body: {},
      schema: z.object({ room_id: z.string() }),
    });
  }
}
