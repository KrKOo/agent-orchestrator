// Posts of the Matrix bot that must not get lost: rows of `matrix_state`, stored in the transaction of the change that
// makes them due and dropped once the homeserver took them, so neither a restart nor an outage loses one.
import { asc, eq, like, sql } from "drizzle-orm";
import { decodeTime, ulid } from "ulid";
import { z } from "zod";
import { type Db, schema, type Tx } from "./db";
import { errorText, reconnectDelayMs } from "./matrix-client";
import { type Clock, isBlocked, isRefused } from "./matrix-dashboard";
import type { MessageChunk } from "./matrix-format";

const { matrixState } = schema;

/** A post nobody took for that long is given up on, so that one that never works cannot hold up the others forever. */
const POST_TTL_MS = 24 * 60 * 60_000;
/** The same for a post a proxy keeps refusing: far below the time an action can be confirmed, whose card may wait behind it. */
export const BLOCKED_TTL_MS = 60 * 60_000;

const Post = z.object({
  roomId: z.string(),
  chunks: z.array(z.object({ body: z.string(), html: z.string() })),
  notice: z.boolean(),
  /** The action it asks to decide on. */
  card: z.string().optional(),
  /** The action whose outcome it tells. */
  outcome: z.string().optional(),
  /** The conversation it says was started in the web UI. */
  chat: z.string().optional(),
  /** It says that the assistant's chat left the room: for another one, or because of the login settings. */
  gone: z.enum(["moved", "settings"]).optional(),
  /** Chunks the homeserver took. */
  sent: z.number(),
  /** A card request started; the timeline may show it before we get its event id. */
  attempted: z.boolean().optional(),
  /** Since when every try was refused by a proxy (epoch ms). */
  blockedSince: z.number().optional(),
});
export type Post = z.infer<typeof Post>;
export type NewPost = Omit<Post, "roomId" | "sent" | "attempted" | "blockedSince">;

/** How an outbox sends; both go through the bot's queue per room. */
export interface OutboxBot {
  /** Runs `job` in the room's queue. */
  enqueue(roomId: string, job: () => Promise<unknown>): void;
  /** Sends with the same transaction id on retry; `canSend` authorizes each attempt. Undefined when withdrawn. */
  send(roomId: string, message: MessageChunk & { notice: boolean }, txnId: string, canSend: () => boolean): Promise<string | undefined>;
}

export class MatrixOutbox {
  /** Between `start` and `stop`: only then posts are delivered. */
  private active = false;
  /** Deliveries, one after the other also when the posts are for rooms with queues of their own. */
  private delivery: Promise<unknown> = Promise.resolve();
  /** Set while deliveries pause after a failure: cancels the next try. */
  private cancelRetry: (() => void) | undefined;

  constructor(
    private readonly db: Db,
    private readonly bot: OutboxBot,
    private readonly clock: Clock,
    /** Pause after a delivery failed with all its retries. */
    private readonly retryMs: number,
    /** The rows are `<prefix><ulid>`. */
    private readonly prefix: string,
    /** Runs in the transaction that drops a post; `eventId`: its last message, none when it was given up on. */
    private readonly onDone: (tx: Tx, post: Post, eventId: string | undefined) => void = () => {},
    private readonly authorized: () => boolean = () => true,
  ) {}

  start(): void {
    this.active = true;
  }

  stop(): void {
    this.active = false;
    this.cancelRetry?.();
    this.cancelRetry = undefined;
  }

  /** Stores a post; `schedule` it once `tx` is committed. */
  add(tx: Pick<Tx, "insert">, roomId: string, post: NewPost): string {
    const id = ulid(this.clock.now());
    tx.insert(matrixState).values({ key: this.prefix + id, value: JSON.stringify({ ...post, roomId, sent: 0 } satisfies Post) }).run();
    return id;
  }

  /** Forgets everything that was not sent yet. */
  clear(db: Pick<Tx, "delete">): void {
    db.delete(matrixState).where(like(matrixState.key, `${this.prefix}%`)).run();
  }

  /** Forgets the undelivered posts that `which` names. One that is being sent may still arrive, but `onDone` does not run for it. */
  drop(tx: Pick<Tx, "delete">, which: (post: Post) => boolean): void {
    for (const id of this.ids()) {
      if (which(this.read(id))) tx.delete(matrixState).where(eq(matrixState.key, this.prefix + id)).run();
    }
  }

  /** Whether a post that `which` names is still undelivered. */
  has(which: (post: Post) => boolean): boolean {
    return this.ids().some((id) => which(this.read(id)));
  }

  get empty(): boolean {
    return this.ids().length === 0;
  }

  /** Only the head can have started delivery. Read its correlation data without loading any message chunks. */
  get attemptedCard(): string | undefined {
    return this.db
      .select({ card: sql<string | null>`case when json_extract(${matrixState.value}, '$.attempted') then json_extract(${matrixState.value}, '$.card') end` })
      .from(matrixState)
      .where(like(matrixState.key, `${this.prefix}%`))
      .orderBy(asc(sql`rowid`))
      .get()?.card ?? undefined;
  }

  /** The stored posts' ids, the oldest first: `rowid` has the order of the inserts, which no clock can change. */
  private ids(): string[] {
    return this.db
      .select({ key: matrixState.key })
      .from(matrixState)
      .where(like(matrixState.key, `${this.prefix}%`))
      .orderBy(asc(sql`rowid`))
      .all()
      .map((r) => r.key.slice(this.prefix.length));
  }

  private read(id: string): Post {
    return Post.parse(JSON.parse(this.db.select().from(matrixState).where(eq(matrixState.key, this.prefix + id)).get()!.value));
  }

  /** Delivers what an earlier process left. */
  resume(): void {
    const id = this.ids()[0];
    if (id !== undefined) this.schedule(this.read(id).roomId);
  }

  /** Delivers in the room's queue, so that answers to commands keep their place; `upTo`: the last post due there, by default of all there are now. */
  schedule(roomId: string, upTo = this.ids().at(-1)): void {
    if (upTo === undefined) return;
    const ids = this.ids();
    // All of them, and not only the last: that one may be dropped before its turn, and the others are still due.
    const due = new Set(ids.slice(0, ids.indexOf(upTo) + 1));
    this.bot.enqueue(roomId, () => {
      const run = this.delivery.then(() => this.deliver(due));
      this.delivery = run.catch(() => {});
      return run;
    });
  }

  /**
   * Sends the stored posts in their order, as long as they are `due`. Each keeps its transaction ids over failures and
   * restarts, so the homeserver drops what it took before. While it cannot be reached the posts wait; one it refuses for
   * good is skipped, and so is one a proxy refused for `BLOCKED_TTL_MS`.
   */
  private async deliver(due: ReadonlySet<string>): Promise<void> {
    while (this.active && !this.cancelRetry) {
      const id = this.ids()[0];
      if (id === undefined || !due.has(id)) return;
      const at = eq(matrixState.key, this.prefix + id);
      const post = this.read(id);
      let { sent } = post;
      try {
        let eventId = "";
        let dropped = false;
        const canSend = () => this.active && this.db.select({ key: matrixState.key }).from(matrixState).where(at).get() !== undefined && this.authorized();
        while (sent < post.chunks.length && !dropped) {
          if (post.card !== undefined && !post.attempted) {
            post.attempted = true;
            this.db.update(matrixState).set({ value: JSON.stringify(post) }).where(at).run();
          }
          const delivered = await this.bot.send(post.roomId, { ...post.chunks[sent]!, notice: post.notice }, `${id}-${sent}`, canSend);
          if (delivered === undefined) {
            dropped = true;
            break;
          }
          eventId = delivered;
          // Something got through: the time a proxy may refuse starts anew.
          post.blockedSince = undefined;
          // The last one is recorded with what it means.
          if (++sent === post.chunks.length) break;
          const value = JSON.stringify({ ...post, sent } satisfies Post);
          // Gone when the posts were cleared meanwhile: the rest must not follow.
          dropped = this.db.update(matrixState).set({ value }).where(at).returning().get() === undefined;
        }
        if (!dropped) this.done(id, post, eventId);
      } catch (err) {
        if (!this.active) return;
        // Cleared or dropped meanwhile, and maybe started again for another room: the others do not wait because of it.
        if (!this.ids().includes(id)) continue;
        const now = this.clock.now();
        const blockedSince = isBlocked(err) ? (post.blockedSince ?? now) : undefined;
        const expired = now - decodeTime(id) >= POST_TTL_MS || (blockedSince !== undefined && now - blockedSince >= BLOCKED_TTL_MS);
        if (!isRefused(err) && !expired) {
          if (blockedSince !== post.blockedSince) this.db.update(matrixState).set({ value: JSON.stringify({ ...post, sent, blockedSince } satisfies Post) }).where(at).run();
          this.cancelRetry = this.clock.after(reconnectDelayMs(err, this.retryMs), () => {
            this.cancelRetry = undefined;
            this.schedule(post.roomId);
          });
          return;
        }
        console.warn(`[matrix] giving up on a post in ${post.roomId}: ${errorText(err)}`);
        this.done(id, post, undefined);
      }
    }
  }

  private done(id: string, post: Post, eventId: string | undefined): void {
    this.db.transaction((tx) => {
      // Gone when it was dropped while it was sent.
      const stored = tx.delete(matrixState).where(eq(matrixState.key, this.prefix + id)).returning().get();
      if (stored) this.onDone(tx, post, eventId);
    });
  }
}
