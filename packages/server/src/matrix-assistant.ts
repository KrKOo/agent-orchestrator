// The assistant's chat in a Matrix room: a view of the owner's current conversation, as the web's chat window is one. The
// room is bound with `!assistant`; what happens in the conversation, whoever caused it, comes from its stream
// (`AssistantService.subscribe`) and is posted there, except what was typed in the room. There is one such room for the
// bot, because the config names one owner. Its binding lives in `matrix_state` with how far the conversation was posted
// and which actions were shown. What has to be posted is stored with that progress (`MatrixOutbox`), so neither a restart
// nor an outage loses it. Sending with its first retries, and the record of handled events (`record`), are those of
// `MatrixService`.
import {
  type AssistantAction,
  type AssistantConversation,
  type AssistantMessage,
  type AssistantState,
  type AssistantStreamItem,
  PostAssistantMessageBody,
  SetAssistantModelBody,
} from "@orch/protocol";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import { AssistantError } from "./assistant/service";
import { PASSWORD_USER_ID, userFitsAuth } from "./auth/users";
import { schema, type Tx } from "./db";
import type { AppDeps } from "./deps";
import type { Clock } from "./matrix-dashboard";
import { DRAFT_LIST_MAX, modelIds, modelLines, pickModel } from "./matrix-draft";
import { absoluteLinks, type Block, CHUNK_MAX, CONTENT_MAX_BYTES, type MessageChunk, type RichText, richChunks, sendChunks, toHtml } from "./matrix-format";
import { MatrixOutbox, type NewPost, type OutboxBot, type Post } from "./matrix-outbox";
import { actionCard, actionLate, actionLines, actionOutcome, actionRef, assistantWords, clip, code, line, plural, safe, usage, withoutCardMark } from "./matrix-view";

const { matrixState, users } = schema;

/** `matrix_state` key of the binding. */
const ROOM_KEY = "assistant_room";
/**
 * `matrix_state` keys `assistant_ended:<room id>`: rooms that lost the chat without a command of their own. Who writes there
 * may not know yet, so plain text is refused, and starts no task, until a command says what the room is for.
 */
const ENDED_KEY_PREFIX = "assistant_ended:";
/** `matrix_state` keys `assistant_post:<ulid>`: posts of the chat, which go with the binding. */
const POST_KEY_PREFIX = "assistant_post:";
/** `matrix_state` keys `assistant_lost:<ulid>`: notices that the chat left a room, delivered even after its binding ended. */
const LOST_KEY_PREFIX = "assistant_lost:";
/** How long to wait before reporting that a previously accepted message is stuck after a restart. */
export const RECONNECT_GRACE_MS = 5 * 60_000;
/** The bot's typing notice is repeated at this interval while the assistant works; it goes away by itself later than that. */
const TYPING_RENEW_MS = 20_000;
/** How long a shown notice lasts. */
export const TYPING_TIMEOUT_MS = 30_000;
/** Characters of a server notice or an error, which may quote anything. */
const NOTICE_MAX = 600;

/** An action that is not over: once its outcome was posted, it is dropped here. */
const Card = z.object({
  id: z.string(),
  conversationId: z.string(),
  status: z.enum(["pending", "running"]),
  /** A card may be shown again before its earlier copy comes back through sync. Keep both receipts until then. */
  eventIds: z.array(z.string()).optional(),
  /** That message came back from the homeserver: whatever is written after that was written below it. */
  seen: z.boolean().optional(),
  /** Delivery was abandoned without an acknowledgment, but the card may have arrived. */
  uncertain: z.boolean().optional(),
});
type Card = z.infer<typeof Card>;

/**
 * An action that waits no longer, whoever decided it, until the message about its outcome came back from the homeserver:
 * for whoever writes above that message, it still waits.
 */
const Unread = z.object({
  id: z.string(),
  /** As in `Card`. */
  eventIds: z.array(z.string()).optional(),
  seen: z.boolean().optional(),
  uncertain: z.boolean().optional(),
  /** Every message about the outcome, once sent: "runs now" already tells that it waits no longer. Any of them coming back ends it. */
  outcomeEventIds: z.array(z.string()).optional(),
});
type Unread = z.infer<typeof Unread>;

const AssistantRoom = z.object({
  roomId: z.string(),
  /** The conversation's owner; null with `auth.mode: "none"`. */
  userId: z.string().nullable(),
  conversationId: z.string(),
  /** Highest message of the conversation handled here. */
  relayedSeq: z.number(),
  cards: z.array(Card),
  unread: z.array(Unread),
  /** Unmatched timeline receipts while a card send is outstanding, saved in case sync advances before a restart. */
  earlyCardEchoes: z.array(z.string()).optional(),
  /** The action a command of the room decided, stored with the decision until its outcome is posted: it was not decided in the web UI. */
  decided: z.string().optional(),
  /** The conversation a command of the room ended, in the same way until the room moves on. */
  ended: z.string().optional(),
  /**
   * The current conversation, when it was started in the web UI and no message about that came back from the homeserver
   * yet: whatever is written above that message was meant for the chat before. `events`: those messages, once sent.
   */
  unshown: z.object({ id: z.string(), events: z.array(z.string()) }).optional(),
});
type AssistantRoom = z.infer<typeof AssistantRoom>;

const Ended = z.object({
  /** Whose chat it was. */
  userId: z.string().nullable(),
  /** The message that the login settings ended it, once sent. */
  eventId: z.string().optional(),
  /** That message came back: whatever is written after that was written below it. */
  told: z.boolean().optional(),
});
type Ended = z.infer<typeof Ended>;

type RecordEvent = (tx: Tx) => void;

/** What the room needs of the bot. Everything that is sent goes through its queue per room. */
export interface AssistantRoomBot extends OutboxBot {
  /** A notice. */
  reply(roomId: string, text: string | RichText, canSend?: () => boolean): void;
  typing(roomId: string, typing: boolean): void;
}

const NOT_HERE: RichText = line("The assistant's chat is not in this room. ", code("!assistant"), " brings it here.");

const SETTINGS_CHANGED: RichText = [
  [["The server's login settings changed, so this room no longer shows the assistant's chat."]],
  [[code("!assistant"), " brings in the chat of the user they name now, or says what is missing for that."]],
];
const TOO_LATE = "A new chat was started in the web UI before the bot read this, so nothing was done with it. This room shows the new chat from here on.";
const cardPost = (action: AssistantAction): NewPost => ({ chunks: richChunks(actionCard(action)), notice: false, card: action.id });

const WEB_HEAD = "💬 Written in the web UI:\n";
/** What was typed on the web, each part of a long one marked as such. */
function webChunks(text: string): MessageChunk[] {
  // Room for the head in the body and in the HTML.
  return sendChunks(text, false, CONTENT_MAX_BYTES - 256, CHUNK_MAX - WEB_HEAD.length).map(({ body }) => ({ body: WEB_HEAD + body, html: toHtml(WEB_HEAD + body) }));
}

/** An accepted message waits for its answer, and nobody can give it now. */
const stuckNotice = (state: AssistantState): NewPost => ({ chunks: richChunks(line(`⚠️ The assistant cannot go on right now. ${safe(state.reason ?? "", NOTICE_MAX)}`)), notice: true });

/**
 * A subscription's backlog, which lists the messages before the actions, in the order it came about: a card where the
 * action was proposed, an outcome where the assistant was told of it.
 */
function inOrder(backlog: readonly AssistantStreamItem[]): AssistantStreamItem[] {
  const messages = backlog.flatMap((item) => (item.t === "message" ? [item.message] : []));
  const actions = backlog.flatMap((item) => (item.t === "action" ? [item.action] : []));
  const conversation = backlog.find((item) => item.t === "conversation")?.conversation;
  const about = (id: string, role: AssistantMessage["role"]): number => messages.findIndex((m) => m.actionId === id && m.role === role);
  const place = (action: AssistantAction): number => {
    const proposed = about(action.id, "notice");
    // Without its notice, it was proposed before all of these.
    if (action.status === "pending") return Math.max(proposed, 0);
    const told = about(action.id, "event");
    if (told !== -1) return told;
    // `propose` gives a replaced action and the new one the same time.
    const next = action.status === "outdated" ? actions.find((a) => a.id !== action.id && a.tool === action.tool && a.createdAt === action.decidedAt) : undefined;
    const replaced = next === undefined ? -1 : about(next.id, "notice");
    if (replaced !== -1) return replaced;
    // It runs, or a new chat dropped it: only the time tells.
    const later = messages.findIndex((m, i) => i > proposed && action.decidedAt !== null && m.ts > action.decidedAt);
    if (later !== -1) return later;
    // An ended chat gets no message about an action that ends after it. One that ended after the chat ended, so while
    // nobody could be told, follows the notice of the new chat; one that ended before it goes in front of that.
    const ended = action.finishedAt ?? action.decidedAt;
    return conversation?.id === action.conversationId && conversation.endedAt !== null && ended !== null && ended > conversation.endedAt ? messages.length + 2 : messages.length;
  };
  let seen = 0;
  // An action goes in front of the message about it, as in the live stream; the conversation, which may say that a new
  // chat started, after every message, and after an action that ended only once the chat had ended.
  return backlog
    .map((item) => ({ item, at: item.t === "message" ? seen++ + 0.5 : item.t === "action" ? place(item.action) : item.t === "conversation" ? messages.length + 1 : messages.length }))
    .sort((a, b) => a.at - b.at)
    .map(({ item }) => item);
}

const notDelivered = (why: string, text: string): RichText => [[[`⚠️ ${why}`], [`• ${safe(text)}`], ["Send it again if you still need it."]]];

export class MatrixAssistant {
  /** Stream subscriptions by conversation: the current one, and earlier ones with an action that still runs. */
  private readonly subs = new Map<string, () => void>();
  /** The assistant's state as last published. */
  private state: AssistantState | undefined;
  /** The models as last listed, for `!model <n>`; empty until a list was shown in this process. In memory, like the numbers of `!tasks`. */
  private models: string[] = [];
  private readonly posts: MatrixOutbox;
  private readonly lost: MatrixOutbox;
  private cancelReconnectNotice: (() => void) | undefined;
  /** Identifies this attachment, including when a room leaves and binds again to the same conversation. */
  private bindingEpoch = 0;
  /** The bot's own events that came back while posts were undelivered: maybe before the answer to their sending. */
  private readonly echoes = new Set<string>();
  private typingIn: string | undefined;
  private cancelTyping: (() => void) | undefined;

  constructor(
    private readonly deps: AppDeps,
    private readonly bot: AssistantRoomBot,
    private readonly clock: Clock,
    /** Pause after a delivery failed with all its retries. */
    retryMs: number,
  ) {
    this.posts = new MatrixOutbox(deps.db, bot, clock, retryMs, POST_KEY_PREFIX, (tx, post, eventId) => this.posted(tx, post, eventId), () => this.checkOwner() !== undefined);
    this.lost = new MatrixOutbox(deps.db, bot, clock, retryMs, LOST_KEY_PREFIX, (tx, post, eventId) => this.told(tx, post, eventId));
  }

  private get service() {
    return this.deps.assistant;
  }

  // ---- Binding -------------------------------------------------------------------------------------

  private read(key: string): unknown {
    const row = this.deps.db.select().from(matrixState).where(eq(matrixState.key, key)).get();
    if (!row) return undefined;
    try {
      return JSON.parse(row.value);
    } catch {
      return undefined;
    }
  }

  private write(db: Pick<Tx, "insert">, key: string, data: AssistantRoom | Ended): void {
    const value = JSON.stringify(data);
    db.insert(matrixState).values({ key, value }).onConflictDoUpdate({ target: matrixState.key, set: { value } }).run();
  }

  private stored(): AssistantRoom | undefined {
    return AssistantRoom.safeParse(this.read(ROOM_KEY)).data;
  }

  private save(db: Pick<Tx, "insert">, room: AssistantRoom): void {
    this.write(db, ROOM_KEY, room);
  }

  private endedIn(roomId: string): Ended | undefined {
    return Ended.safeParse(this.read(ENDED_KEY_PREFIX + roomId)).data;
  }

  /** Whether the room lost the chat without a command of its own, and none has said since what it is for. */
  hasEnded(roomId: string): boolean {
    return this.endedIn(roomId) !== undefined;
  }

  /** Plain text in such a room: it was meant for a chat that is not here anymore. */
  refuse(roomId: string): void {
    this.bot.reply(roomId, [
      [
        ["⚠️ Your message was not delivered: this room no longer shows the assistant's chat."],
        [code("!assistant"), " brings in the chat of the user the server config names, ", code("!use <n>"), " follows a task, and ", code("!leave"), " frees the room for other messages."],
      ],
    ]);
  }

  /**
   * Stores that the login settings ended the chat of `userId` in the room, and the message that says so; `lost` delivers it
   * once `tx` is committed. `told` and `echoed` learn when it was sent and came back.
   */
  private tell(tx: Tx, roomId: string, userId: string | null): void {
    this.write(tx, ENDED_KEY_PREFIX + roomId, { userId });
    this.lost.add(tx, roomId, { chunks: richChunks(SETTINGS_CHANGED), notice: false, gone: "settings" });
  }

  /** A post of `lost` is done. Given up on, it was not told: the next `!assistant` brings it again. */
  private told(tx: Tx, post: Post, eventId: string | undefined): void {
    const ended = this.endedIn(post.roomId);
    if (post.gone === "settings" && ended && eventId !== undefined) {
      this.write(tx, ENDED_KEY_PREFIX + post.roomId, { ...ended, eventId, told: this.echoes.has(eventId) });
    }
    this.forgetEchoes();
  }

  /** Once nothing is undelivered, no answer to a sending is due. */
  private forgetEchoes(): void {
    if (this.posts.empty && this.lost.empty) this.echoes.clear();
  }

  /** Whose assistant the room is, or what is missing for one. The user has to be one the server still lets in. */
  private owner(): { userId: string | null } | { error: RichText } {
    const { auth, matrix } = this.deps.config;
    if (auth.mode === "none") return { userId: null };
    if (auth.mode === "password") {
      const user = this.deps.db.select().from(users).where(eq(users.id, PASSWORD_USER_ID)).get();
      if (user && userFitsAuth(auth, user)) return { userId: user.id };
      return { error: [[["The assistant belongs to the user of the web UI, who has not logged in yet."], ["Log in there once, then send ", code("!assistant"), " again."]]] };
    }
    const login = matrix?.assistantUser;
    if (login === undefined) {
      return {
        error: [
          [
            ["Users log in with GitHub here, so the bot cannot know whose assistant to show."],
            ["Set ", code("matrix.assistantUser"), " in the server config to a GitHub login, then restart the server."],
          ],
        ],
      };
    }
    // Logins are unique by their exact case only: a renamed account can leave a row behind that differs in nothing else.
    const named = this.deps.db.select().from(users).where(sql`lower(${users.login}) = lower(${login})`).all();
    const user = named.find((u) => u.login === login) ?? named[0];
    if (named.length > 1 && user?.login !== login) {
      return {
        error: [
          [
            ["Several users fit ", code(safe(login)), " in ", code("matrix.assistantUser"), ": ", named.map((u) => safe(u.login)).join(", "), "."],
            ["Write the login exactly, with its upper and lower case, then restart the server."],
          ],
        ],
      };
    }
    if (user && userFitsAuth(auth, user)) return { userId: user.id };
    const why = userFitsAuth(auth, { id: "", login })
      ? [`${safe(login)} has not logged in to the web UI yet. They have to do that once; then send `, code("!assistant"), " again."]
      : [`${safe(login)} may not log in. Add that login to `, code("auth.allowedLogins"), " in the server config, then restart the server."];
    return { error: [[["The config names ", code(safe(login)), " in ", code("matrix.assistantUser"), "."], why]] };
  }

  /** Whether the room shows the assistant's chat. */
  follows(roomId: string): boolean {
    return this.stored()?.roomId === roomId;
  }

  /**
   * `!assistant` in a room that does not follow it. `record` runs with the stored binding and drops the room's task
   * binding; `before`: that task's title, and whether a draft takes what is written here. False: it was refused.
   */
  bind(roomId: string, before: { task: string | undefined; draft: boolean }, record: RecordEvent): boolean {
    const owner = this.owner();
    if ("error" in owner) {
      this.bot.reply(roomId, owner.error);
      return false;
    }
    const ended = this.endedIn(roomId);
    if (ended && ended.userId !== owner.userId && !ended.told) {
      // Written before the room knew: what follows below was meant for the chat of the user before.
      if (!this.lost.has((post) => post.gone === "settings" && post.roomId === roomId)) {
        this.deps.db.transaction((tx) => this.tell(tx, roomId, ended.userId));
        this.lost.schedule(roomId);
      }
      return false;
    }
    const { conversation, messages, actions, state } = this.service.current(owner.userId);
    // Of earlier chats too: nothing else would tell how they ended.
    const cards = this.service.runningActions(owner.userId).map((a): Card => ({ id: a.id, conversationId: a.conversationId, status: "running" }));
    const earlier = this.stored();
    const head: Block = [["This room now shows your chat with the assistant, the same one as in the web UI."]];
    if (before.task !== undefined) head.push(["It no longer follows the task ", { bold: safe(before.task) }, "."]);
    if (earlier) head.push(["The room that showed it before no longer does."]);
    head.push(
      before.draft
        ? ["A draft of a new task is open here: what you write answers its questions until ", code("!create"), " or ", code("!discard"), "."]
        : ["What you write here goes to the assistant."],
    );
    // Both rooms are told by stored posts: a repeated `!assistant` is skipped, so nothing else would say it after a crash.
    const said = this.deps.db.transaction((tx) => {
      this.free(tx, roomId);
      if (earlier) {
        this.release(tx, earlier.roomId);
        this.write(tx, ENDED_KEY_PREFIX + earlier.roomId, { userId: earlier.userId });
        const moved = line("The assistant's chat moved to another room and no longer appears here. ", code("!assistant"), " brings it back.");
        this.lost.add(tx, earlier.roomId, { chunks: withoutCardMark(richChunks(moved)), notice: true, gone: "moved" });
      }
      this.save(tx, { roomId, userId: owner.userId, conversationId: conversation.id, relayedSeq: messages.at(-1)?.seq ?? 0, cards, unread: [] });
      record(tx);
      return this.addPost(tx, roomId, { chunks: richChunks([head, this.stateLines(conversation, state, actions)]), notice: true });
    });
    if (earlier) this.released(earlier.roomId);
    else this.lost.schedule(roomId);
    this.follow();
    this.posts.schedule(roomId, said);
    return true;
  }

  /** `!assistant` in its room: what it is doing, and the open actions once more. */
  show(roomId: string): void {
    this.use(roomId, (room, reply) => {
      const { conversation, actions, state } = this.service.detail(room.userId, room.conversationId);
      reply([[["This room shows your chat with the assistant."], ...this.stateLines(conversation, state, actions)]]);
      for (const action of actions) if (action.status === "pending") this.commit(room, cardPost(action));
    });
  }

  private stateLines(conversation: AssistantConversation, state: AssistantState, actions: AssistantAction[]): Block {
    const waiting = actions.filter((a) => a.status === "pending").length;
    return [
      [`Assistant: ${assistantWords(state)}`],
      ["Model: ", code(clip(conversation.model, NOTICE_MAX))],
      [waiting === 0 ? "No action waits for your confirmation." : `${plural(waiting, "action")} ${waiting === 1 ? "waits" : "wait"} for your confirmation:`],
    ];
  }

  /**
   * Removes the binding and queued posts when it is the room's.
   * If removed, the caller calls `released` once `tx` is committed. The room is free for
   * something else in any case, also when it had lost the chat before.
   */
  release(tx: Tx, roomId: string): boolean {
    this.free(tx, roomId);
    const room = this.stored();
    if (room?.roomId !== roomId) return false;
    this.posts.clear(tx);
    tx.delete(matrixState).where(eq(matrixState.key, ROOM_KEY)).run();
    return true;
  }

  /** The room has a purpose again: that the chat left it is over, and not said anymore. */
  private free(tx: Tx, roomId: string): void {
    tx.delete(matrixState).where(eq(matrixState.key, ENDED_KEY_PREFIX + roomId)).run();
    this.lost.drop(tx, (post) => post.gone !== undefined && post.roomId === roomId);
  }

  released(roomId: string): void {
    this.detach();
    this.lost.schedule(roomId);
  }

  /** Stops watching the conversation; the stored binding is not touched. */
  detach(): void {
    this.bindingEpoch++;
    this.cancelReconnectNotice?.();
    this.cancelReconnectNotice = undefined;
    for (const unsubscribe of this.subs.values()) unsubscribe();
    this.subs.clear();
    this.state = undefined;
    this.models = [];
    this.echoes.clear();
    this.posts.stop();
    this.showTyping(undefined);
  }

  /** The bot stops. */
  stop(): void {
    this.detach();
    this.lost.stop();
  }

  /** After a start: goes on where the last process ended. */
  restore(): void {
    this.lost.start();
    this.lost.resume();
    if (!this.checkOwner()) return;
    this.cancelReconnectNotice = this.clock.after(RECONNECT_GRACE_MS, () => {
      this.cancelReconnectNotice = undefined;
      const room = this.checkOwner();
      if (!room) return;
      const { state } = this.service.detail(room.userId, room.conversationId);
      if (state.state === "unavailable" && this.service.isAnswering(room.userId, room.conversationId)) this.commit(room, stuckNotice(state));
    });
    this.follow();
    this.posts.resume();
  }

  /** A GitHub login can change without a restart. Revoke before using the binding or attempting another send. */
  checkOwner(): AssistantRoom | undefined {
    const room = this.stored();
    if (!room) return undefined;
    const owner = this.owner();
    if (!("error" in owner) && owner.userId === room.userId) return room;
    this.deps.db.transaction((tx) => {
      this.release(tx, room.roomId);
      this.tell(tx, room.roomId, room.userId);
    });
    this.released(room.roomId);
    return undefined;
  }

  // ---- The conversation → the room ------------------------------------------------------------------

  /** Watches the bound conversation and posts what happened since it was last posted from. */
  private follow(): void {
    const room = this.stored()!;
    this.posts.start();
    for (const id of new Set([room.conversationId, ...room.cards.map((c) => c.conversationId)])) this.watch(id);
  }

  private watch(id: string): void {
    const room = this.stored()!;
    // Of an earlier conversation only the actions are left.
    const afterSeq = id === room.conversationId ? room.relayedSeq : Number.MAX_SAFE_INTEGER;
    const { backlog, unsubscribe } = this.service.subscribe(room.userId, id, afterSeq, (item) => this.onItem(id, item));
    this.subs.set(id, unsubscribe);
    const pending = new Set(backlog.flatMap((item) => (item.t === "action" && item.action.status === "pending" ? [item.action.id] : [])));
    const cards = [...room.cards];
    for (const item of backlog) {
      // Proposed while nobody watched, and over by now: `onAction` posts only the outcome of an action it knows.
      const actionId = item.t === "message" && item.message.role === "notice" ? item.message.actionId : undefined;
      if (actionId !== undefined && !pending.has(actionId) && !cards.some((c) => c.id === actionId)) cards.push({ id: actionId, conversationId: id, status: "pending" });
    }
    this.save(this.deps.db, { ...room, cards });
    for (const item of inOrder(backlog)) this.onItem(id, item);
  }

  private unwatch(id: string): void {
    this.subs.get(id)?.();
    this.subs.delete(id);
  }

  private onItem(id: string, item: AssistantStreamItem): void {
    // Live text, which is not shown here: many a second, so nothing is read for them.
    if (item.t === "delta" || item.t === "live") return;
    const room = this.checkOwner();
    if (!room) return;
    if (item.t === "action") return this.onAction(room, item.action);
    if (id !== room.conversationId) return;
    if (item.t === "message") this.onMessage(room, item.message);
    else if (item.t === "state") this.onState(room, item.state);
    else if (item.t === "conversation" && item.conversation.endedAt !== null) this.moveOn(room);
  }

  private onMessage(room: AssistantRoom, m: AssistantMessage): void {
    if (m.seq <= room.relayedSeq) return;
    this.commit({ ...room, relayedSeq: m.seq }, this.messagePost(m));
  }

  private messagePost(m: AssistantMessage): NewPost | undefined {
    switch (m.role) {
      case "user":
        // What was typed here is in the room already.
        return m.channel === "matrix" ? undefined : { chunks: webChunks(m.text), notice: true };
      case "assistant":
        return m.text.trim() === "" ? undefined : { chunks: sendChunks(absoluteLinks(m.text, this.deps.config.publicUrl), true), notice: false };
      case "notice":
        // Actions have a message of their own.
        return m.actionId === undefined ? { chunks: richChunks(line(`⚠️ ${safe(m.text, NOTICE_MAX)}`)), notice: true } : undefined;
      case "event":
        // For the assistant; `onAction` tells the room.
        return undefined;
    }
  }

  private onAction(room: AssistantRoom, action: AssistantAction): void {
    const card = room.cards.find((c) => c.id === action.id);
    if (!card) {
      // Over, and posted or older than the binding.
      if (action.status !== "pending" && action.status !== "running") return;
      const added = { ...room, cards: [...room.cards, { id: action.id, conversationId: action.conversationId, status: action.status }] };
      return this.commit(added, action.status === "pending" ? cardPost(action) : undefined);
    }
    if (card.status === action.status) return;
    const { status } = action;
    const cards = status === "pending" || status === "running" ? room.cards.map((c) => (c === card ? { ...c, status } : c)) : room.cards.filter((c) => c !== card);
    const here = room.decided === action.id;
    // Also when the room decided it: others write there too, or the same user before the answer. A result that follows
    // changes nothing about what waits.
    const unread = card.status !== "pending" ? room.unread : [...room.unread, { id: card.id, eventIds: card.eventIds, seen: card.seen, uncertain: card.uncertain }];
    const outcome = actionOutcome(action, { where: here ? "" : " in the web UI", replaced: this.service.isReplaced(action) });
    this.commit({ ...room, cards, unread, decided: here ? undefined : room.decided }, { chunks: outcome, notice: true, outcome: action.id });
    if (action.conversationId !== room.conversationId && !cards.some((c) => c.conversationId === action.conversationId)) this.unwatch(action.conversationId);
  }

  /** "New chat", here or on the web: the room goes on with the one that followed, which may be over too when nobody watched. */
  private moveOn(room: AssistantRoom): void {
    const old = room.conversationId;
    const here = room.ended === old;
    const text = here
      ? "🆕 New chat. The assistant does not know what was said before."
      : "🆕 A new chat was started in the web UI. This room shows that one from here on.";
    const id = this.service.successor(room.userId, old);
    // What follows a command of the room was written for the chat it started.
    const next: AssistantRoom = { ...room, conversationId: id, relayedSeq: 0, ended: undefined, unshown: here ? undefined : { id, events: [] } };
    this.commit(next, { chunks: sendChunks(text), notice: true, chat: here ? undefined : id });
    // An action that runs is not stopped by it; its result still belongs here.
    if (!room.cards.some((c) => c.conversationId === old)) this.unwatch(old);
    // It was the old one's: the new one has not left anybody waiting.
    this.state = undefined;
    this.watch(next.conversationId);
  }

  private onState(room: AssistantRoom, state: AssistantState): void {
    const before = this.state?.state;
    this.state = state;
    this.showTyping(state.state === "working" ? room.roomId : undefined);
    if (state.state !== "unavailable") {
      this.cancelReconnectNotice?.();
      this.cancelReconnectNotice = undefined;
    }
    // Somebody waits for an answer. Otherwise it is only worth a word once they write.
    if (state.state === "unavailable" && (before === "starting" || before === "working")) this.commit(room, stuckNotice(state));
  }

  private showTyping(roomId: string | undefined): void {
    if (this.typingIn === roomId) return;
    this.cancelTyping?.();
    this.cancelTyping = undefined;
    if (this.typingIn !== undefined) this.bot.typing(this.typingIn, false);
    this.typingIn = roomId;
    if (roomId === undefined) return;
    const renew = (): void => {
      this.bot.typing(roomId, true);
      this.cancelTyping = this.clock.after(TYPING_RENEW_MS, renew);
    };
    renew();
  }

  // ---- Posts ----------------------------------------------------------------------------------------

  /** Stores the room's progress together with the post it makes due and `inTx`. Only an action's card keeps its mark. */
  private commit(room: AssistantRoom, due?: NewPost, inTx?: RecordEvent): void {
    const id = this.deps.db.transaction((tx) => {
      this.save(tx, room);
      inTx?.(tx);
      return due && this.addPost(tx, room.roomId, due);
    });
    if (id !== undefined) this.posts.schedule(room.roomId, id);
  }

  private addPost(tx: Tx, roomId: string, post: NewPost): string {
    return this.posts.add(tx, roomId, post.card === undefined ? { ...post, chunks: withoutCardMark(post.chunks) } : post);
  }

  /** A post is done: the message that shows an action or a new chat, or tells an outcome, is known from here on. */
  private posted(tx: Tx, post: Post, eventId: string | undefined): void {
    const room = this.stored();
    const back = eventId !== undefined && this.echoes.has(eventId);
    if (room?.roomId === post.roomId && room.unshown !== undefined && room.unshown.id === post.chat) {
      // Given up on, it never comes back: the room must not wait for it.
      const { id, events } = room.unshown;
      this.save(tx, { ...room, unshown: back || eventId === undefined ? undefined : { id, events: [...events, eventId] } });
    } else if (room?.roomId === post.roomId) {
      if (post.card !== undefined) {
        const shown = <T extends Card | Unread>(c: T): T => {
          if (c.id !== post.card || c.seen) return c;
          if (eventId === undefined) return { ...c, uncertain: c.uncertain || post.attempted };
          if (back || room.earlyCardEchoes?.includes(eventId)) return { ...c, seen: true, eventIds: undefined };
          // The first part may already show a competing card, even before the last part makes it usable.
          return { ...c, eventIds: [...(c.eventIds ?? []), eventId], uncertain: c.uncertain || post.chunks.length > 1 };
        };
        this.save(tx, { ...room, earlyCardEchoes: undefined, cards: room.cards.map(shown), unread: room.unread.map(shown) });
      } else if (eventId !== undefined && post.outcome !== undefined) {
        // Every outcome message counts: a later one can come back while the first is lost, and it tells as much.
        const unread = back
          ? room.unread.filter((u) => u.id !== post.outcome)
          : room.unread.map((u) => (u.id === post.outcome ? { ...u, outcomeEventIds: [...new Set([...(u.outcomeEventIds ?? []), eventId])] } : u));
        this.save(tx, { ...room, unread });
      }
    }
    this.forgetEchoes();
  }

  /**
   * An event of the bot arrived in the room's timeline. That order, and no clock, tells whether a command without a
   * reference was written below an action, or its outcome, or before it, also when both are delivered late.
   */
  echoed(roomId: string, eventId: string): void {
    const ended = this.endedIn(roomId);
    if (ended?.eventId === eventId) return this.write(this.deps.db, ENDED_KEY_PREFIX + roomId, { ...ended, told: true });
    if (ended && !this.lost.empty) this.echoes.add(eventId);
    const room = this.stored();
    if (room?.roomId !== roomId) return;
    if (room.unshown?.events.includes(eventId)) return this.save(this.deps.db, { ...room, unshown: undefined });
    const seen = <T extends Card | Unread>(c: T): T => (c.eventIds?.includes(eventId) ? { ...c, seen: true, eventIds: undefined } : c);
    if (room.cards.some((c) => c.eventIds?.includes(eventId)) || room.unread.some((u) => u.eventIds?.includes(eventId))) {
      this.save(this.deps.db, { ...room, cards: room.cards.map(seen), unread: room.unread.map(seen) });
    } else if (room.unread.some((u) => u.outcomeEventIds?.includes(eventId))) {
      this.save(this.deps.db, { ...room, unread: room.unread.filter((u) => !u.outcomeEventIds?.includes(eventId)) });
    } else {
      if (!this.posts.empty) this.echoes.add(eventId);
      if (!room.earlyCardEchoes?.includes(eventId) && this.posts.attemptedCard !== undefined) {
        this.save(this.deps.db, { ...room, earlyCardEchoes: [...(room.earlyCardEchoes ?? []), eventId] });
      }
    }
  }

  /** A skipped event might have shown a competing card. Only cards sent after this gap can authorize a bare decision. */
  timelineGap(roomId: string): void {
    const room = this.checkOwner();
    if (room?.roomId !== roomId) return;
    const pending = this.service.detail(room.userId, room.conversationId).actions.filter((a) => a.status === "pending");
    const id = this.deps.db.transaction((tx) => {
      this.posts.drop(tx, (post) => post.card !== undefined);
      const cards = room.cards.map(({ id, conversationId, status }) => ({ id, conversationId, status }));
      this.save(tx, { ...room, cards, unread: [], earlyCardEchoes: undefined });
      let last: string | undefined;
      for (const action of pending) last = this.addPost(tx, roomId, cardPost(action));
      return last;
    });
    if (id !== undefined) this.posts.schedule(roomId, id);
  }

  // ---- The room → the conversation ------------------------------------------------------------------

  /** Runs `fn` for the room that shows the chat of the configured owner, or replies why there is none. */
  private use(roomId: string, fn: (room: AssistantRoom, reply: (text: string | RichText) => void) => void): void {
    const room = this.checkOwner();
    if (room?.roomId !== roomId) return this.bot.reply(roomId, NOT_HERE);
    const epoch = this.bindingEpoch;
    const canSend = () => this.bindingEpoch === epoch && this.checkOwner()?.roomId === roomId;
    fn(room, (text) => {
      if (canSend()) this.bot.reply(roomId, text, canSend);
    });
  }

  /**
   * Whether `text` was written before the room showed that a new chat was started in the web UI: it was meant for the one
   * before. The answer says so too, so it also counts as that message, should the first one never come back.
   */
  private tooLate(room: AssistantRoom, text: string, record: RecordEvent): boolean {
    if (room.unshown === undefined) return false;
    this.commit(room, { chunks: richChunks(notDelivered(TOO_LATE, text)), notice: true, chat: room.unshown.id }, record);
    return true;
  }

  /** Plain text: a message to the assistant. */
  say(roomId: string, text: string, record: RecordEvent): void {
    this.use(roomId, (room, reply) => {
      const body = PostAssistantMessageBody.safeParse({ text });
      if (!body.success) return reply(line(`Your message was not sent: ${safe(body.error.issues.map((i) => i.message).join("; "), NOTICE_MAX)}`));
      if (this.tooLate(room, body.data.text, record)) return;
      const before = this.state?.state;
      try {
        this.service.post(room.userId, room.conversationId, { text: body.data.text, channel: "matrix" }, { inTx: record });
      } catch (err) {
        if (!(err instanceof AssistantError)) throw err;
        const reason: Block = [[`⚠️ The assistant did not get your message. ${safe(err.message, NOTICE_MAX)}`]];
        if (err.code === "unavailable") reason.push(["Send it again once that is solved; it was not kept."]);
        return reply([reason]);
      }
      if (this.state?.state === "starting" && before !== "starting") reply("⏳ The assistant is starting. Its answer follows here.");
    });
  }

  /** `!confirm [ref]` and `!reject [ref]`: the only way to decide on an action here; no plain text does. */
  decide(roomId: string, verb: "confirm" | "reject", arg: string, record: RecordEvent): void {
    this.use(roomId, (room, reply) => {
      let action: AssistantAction | undefined;
      if (arg === "") {
        const open = this.service.detail(room.userId, room.conversationId).actions.filter((a) => a.status === "pending");
        action = open[0];
        if (!action) return reply("Nothing was done: no action waits for your confirmation. What was proposed before is decided already, or it expired.");
        if (open.length > 1) {
          return reply([[[`Nothing was done: ${open.length} actions wait. Name the one you mean, like `, code(`!${verb} ${actionRef(action)}`), ":"], ...actionLines(open)]]);
        }
        const { id } = action;
        const unseen = !room.cards.some((c) => c.id === id && c.seen);
        // The homeserver can show a card before acknowledging its send. Do not select another action while that is unresolved.
        const competing = room.unread.some((u) => u.seen);
        const attemptedCard = room.unread.length > 0 ? this.posts.attemptedCard : undefined;
        const uncertain = room.unread.some((u) => u.uncertain || u.id === attemptedCard);
        if (unseen || competing || uncertain) {
          const why = unseen ? "the action that waits was not shown here before you wrote"
            : competing ? "when you wrote, this room still showed another action as waiting"
            : "this room may have shown another action as waiting";
          reply(line(`Nothing was done: ${why}. Read this one first: `, code(actionRef(action))));
          // The fresh card establishes what is open below it. An old queued copy must not count as that card.
          const cards = room.cards.map((c) => (c.id === id ? { ...c, eventIds: undefined, seen: false, uncertain: undefined } : c));
          return this.commit({ ...room, cards, unread: [], earlyCardEchoes: undefined }, cardPost(action), (tx) => {
            this.posts.drop(tx, (post) => post.card === id);
            record(tx);
          });
        }
      } else {
        if (/\s/.test(arg)) return reply(usage(`!${verb} [ref]`));
        // Whole references only: a word or a number must not hit an id that happens to end with it.
        const ref = arg.toUpperCase();
        // Of earlier chats too: what became of them is still an answer.
        const named = this.service.actionsEndingWith(room.userId, ref).filter((a) => a.id === ref || actionRef(a) === ref);
        if (named.length > 1) {
          return reply([[["Nothing was done: that reference matches several actions. Use the full id:"],
            ...named.map((a): Block[number] => [code(`!${verb} ${a.id}`), " — ", safe(a.summary.split("\n")[0] ?? "", NOTICE_MAX)])]]);
        }
        action = named[0];
        if (!action) {
          return reply(line("Nothing was done: there is no action ", code(safe(arg, 40)), ". ", code("!assistant"), " shows those that wait."));
        }
        if (action.status !== "pending") return reply(actionLate(action));
      }
      const { id } = action;
      let problem = "";
      try {
        this.service[verb](room.userId, room.conversationId, id, { inTx: this.mark(record, { decided: id }) });
      } catch (err) {
        if (!(err instanceof AssistantError)) throw err;
        problem = err.message;
      }
      const now = this.service.detail(room.userId, room.conversationId).actions.find((a) => a.id === id)!;
      // Else `onAction` has posted what became of it.
      if (now.status === "pending") reply(line(`That did not work: ${safe(problem, NOTICE_MAX)}`));
    });
  }

  /** `!newchat [now]`: asks first when it would end something. */
  newChat(roomId: string, arg: string, record: RecordEvent): void {
    this.use(roomId, (room, reply) => {
      const word = arg.toLowerCase();
      if (word !== "" && word !== "now") return reply(usage("!newchat [now]"));
      if (this.tooLate(room, `!newchat ${word}`.trimEnd(), record)) return;
      if (word === "") {
        const { actions } = this.service.detail(room.userId, room.conversationId);
        const warnings: Block = [];
        if (this.service.isAnswering(room.userId, room.conversationId)) warnings.push(["The assistant is still working on an answer; a new chat stops it."]);
        const waiting = actions.filter((a) => a.status === "pending").length;
        if (waiting > 0) warnings.push([`${plural(waiting, "action")} ${waiting === 1 ? "waits" : "wait"} for your confirmation; a new chat drops ${waiting === 1 ? "it" : "them"} without running ${waiting === 1 ? "it" : "them"}.`]);
        if (actions.some((a) => a.status === "running")) warnings.push(["An action is running; it goes on, but the new chat does not know of it."]);
        if (warnings.length > 0) return reply([[...warnings, ["To start one anyway, send ", code("!newchat now"), "."]]]);
      }
      // `moveOn` says that it started.
      this.service.newConversation(room.userId, { inTx: this.mark(record, { ended: room.conversationId }) });
    });
  }

  /** `!stopreply`. */
  stopReply(roomId: string, record: RecordEvent): void {
    this.use(roomId, (room, reply) => {
      if (this.tooLate(room, "!stopreply", record)) return;
      if (!this.service.isAnswering(room.userId, room.conversationId)) return reply("The assistant is not working on a reply.");
      try {
        this.service.stop(room.userId, room.conversationId, { inTx: record });
      } catch (err) {
        if (!(err instanceof AssistantError)) throw err;
        return reply(line(`That did not work: ${safe(err.message, NOTICE_MAX)}`));
      }
      reply("⏹️ Stopped. The chat goes on with your next message.");
    });
  }

  /** `record`, and what the command changes in the stored binding. Read anew: the service may have published before it commits. */
  private mark(record: RecordEvent, change: Partial<Pick<AssistantRoom, "decided" | "ended">>): RecordEvent {
    return (tx) => {
      record(tx);
      this.save(tx, { ...this.stored()!, ...change });
    };
  }

  /** `!model [n|id]`. */
  model(roomId: string, arg: string): void {
    this.use(roomId, (room, reply) => {
      const { model } = this.service.detail(room.userId, room.conversationId).conversation;
      const ids = modelIds(this.deps);
      const list = (shown: string[]): RichText => {
        // Without any, the list shown before stays the one that numbers mean.
        if (shown.length > 0) this.models = shown.slice(0, DRAFT_LIST_MAX);
        const how: Block = shown.length === 0 ? [["No online runner lists models right now."]] : modelLines(shown, model);
        return [[...how, ["Change it: ", code("!model <n|id>")]]];
      };
      if (arg === "") return reply([[["The assistant's model: ", code(clip(model, NOTICE_MAX))]], ...list(ids)]);
      // A number means the list the room saw; without one in this process, the one it would be shown now, in its order.
      const picked = pickModel(ids, this.models.length > 0 ? this.models : ids.slice(0, DRAFT_LIST_MAX), arg);
      if ("error" in picked) return reply([[["⚠️ Not changed. ", ...picked.error]], ...list(picked.models ?? ids)]);
      const body = SetAssistantModelBody.safeParse(picked);
      if (!body.success) return reply(usage("!model [n|id]"));
      const failed = (err: unknown): RichText => {
        if (!(err instanceof AssistantError)) console.error("[matrix] switching the assistant's model failed:", err);
        return line(`⚠️ The model was not changed. ${err instanceof AssistantError ? safe(err.message, NOTICE_MAX) : "The server log says why."}`);
      };
      // Asks the runner of a live chat, which can take a while: neither other rooms nor what is posted here wait for it.
      const done = this.service.setModel(room.userId, room.conversationId, body.data.model).then((c) => line("The assistant's model is now ", code(clip(c.model, NOTICE_MAX)), "."), failed);
      void done.then(reply);
    });
  }
}
