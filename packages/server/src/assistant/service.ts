// The assistant's core: conversations, their inbox and run, and the actions that wait for a confirmation. It knows no
// channel: no Hono, WebSocket or Matrix in here or in what it imports, so the web API is only one way to use it.
import {
  ASSISTANT_FLOW_ID,
  ASSISTANT_STEP_ID,
  type AssistantAction,
  type AssistantChannel,
  type AssistantContext,
  type AssistantConversation,
  type AssistantDetail,
  type AssistantMessage,
  type AssistantState,
  type AssistantStreamItem,
  DEFAULT_MODEL,
  type MeResponse,
  type RunEvent,
  SessionUpdate,
  TASK_MESSAGE_MAX,
  wrapUntrustedData,
} from "@orch/protocol";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lte, max, type SQL, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { userFitsAuth } from "../auth/users";
import { insertRun } from "../createRun";
import { schema, type Tx } from "../db";
import type { AppDeps } from "../deps";
import { opErrorMessage } from "../ops";
import { consumedUpTo, firstTerminal, INBOX_RUN_STATUSES, sendInbox } from "../run-inbox";
import { switchRunModels } from "../run-ops";
import { eventRow } from "../rows";
import { isTerminal } from "../runs";
import { isEligible } from "../scheduler";
import { cut } from "../tasks";
import { basisHolds, checkAssistantCall, runUserTool } from "../user-tools";
import { ASSISTANT_FLOW_VERSION, ASSISTANT_TOOLS, assistantBrief, assistantDefinition, inboxItem, toolText } from "./definition";

const { assistantActions, assistantConversations, assistantMessages, runEvents, runs, runSteps, users } = schema;

/** How long a proposed action can be confirmed. */
export const ACTION_TTL_MS = 24 * 60 * 60_000;
/** Actions of one conversation that may wait at once; more would bury the user in cards. */
export const PENDING_ACTIONS_MAX = 20;

export const OUTCOME_UNKNOWN =
  "The server stopped while this action ran, so its outcome is unknown: it may or may not have taken effect. It will not be run again.";

/** Why an action that was decided without running cannot be confirmed anymore. */
const NOT_RUN = {
  rejected: "This action was rejected; it was not run",
  expired: "This action was not confirmed in time; it was not run",
  outdated: "What this action would change has changed since it was proposed; it was not run. Ask the assistant to propose it again",
} as const;

type ConversationRecord = typeof assistantConversations.$inferSelect;
type ActionRecord = typeof assistantActions.$inferSelect;
type RunRecord = typeof runs.$inferSelect;
type User = MeResponse["user"];

type NewMessage = Pick<AssistantMessage, "role" | "text" | "channel" | "page" | "actionId">;

export type AssistantSubscriber = (item: AssistantStreamItem) => void;

/** `inTx` commits with the change it belongs to, and does not run when there is none: a channel's record of the event that asked for it. */
export interface AssistantWriteOptions {
  inTx?: (tx: Tx) => void;
}

/**
 * An expected failure. `not_found` also covers what belongs to somebody else; `ended`: the conversation is read-only;
 * `unavailable`: no runner can take the assistant now; `conflict`: the request no longer fits the state.
 */
export class AssistantError extends Error {
  constructor(
    readonly code: "not_found" | "ended" | "unavailable" | "conflict",
    message: string,
  ) {
    super(message);
    this.name = "AssistantError";
  }
}

/** The text of the turn in progress. `afterTool`: the next text starts a new paragraph, as in the final reply. */
interface LiveTurn {
  text: string;
  afterTool: boolean;
}

function conversationRow(r: ConversationRecord): AssistantConversation {
  return { id: r.id, model: r.model ?? DEFAULT_MODEL, createdAt: r.createdAt, updatedAt: r.updatedAt, endedAt: r.endedAt };
}

/** The action as clients see it. */
function actionRow({ basis: _, ...action }: ActionRecord): AssistantAction {
  return action;
}

function messageRow(r: typeof assistantMessages.$inferSelect): AssistantMessage {
  return {
    conversationId: r.conversationId,
    seq: r.seq,
    role: r.role,
    text: r.text,
    ts: r.ts,
    ...(r.channel === null ? {} : { channel: r.channel }),
    ...(r.page === null ? {} : { page: r.page }),
    ...(r.actionId === null ? {} : { actionId: r.actionId }),
  };
}

/** Adds an `acp.update` to the turn; returns the new text, `""` when it brought none. */
function addUpdate(turn: LiveTurn, ev: Extract<RunEvent, { type: "acp.update" }>): string {
  const parsed = SessionUpdate.safeParse(ev.payload.update);
  if (!parsed.success) return "";
  const update = parsed.data;
  if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") turn.afterTool = true;
  if (update.sessionUpdate !== "agent_message_chunk") return "";
  const { content } = update as { content?: { type?: unknown; text?: unknown } };
  if (content?.type !== "text" || typeof content.text !== "string") return "";
  const text = turn.afterTool && turn.text !== "" ? `\n\n${content.text}` : content.text;
  turn.afterTool = false;
  turn.text += text;
  return text;
}

export class AssistantService {
  private readonly subscribers = new Map<string, Set<AssistantSubscriber>>();
  /** Per live run, only while a turn goes on. The text itself is in `run_events`; nothing here is lost with it. */
  private readonly turns = new Map<string, LiveTurn>();
  /** Per live run: the user tools running for it, oldest first. */
  private readonly tools = new Map<string, string[]>();
  /** Queued runs cancelled by `stop`: their end is expected and gets no notice. */
  private readonly stopping = new Set<string>();
  /** The state last sent to each conversation's subscribers. */
  private readonly sentState = new Map<string, string>();
  private timer: Timer | null = null;

  constructor(
    private readonly deps: AppDeps,
    private readonly now: () => number = Date.now,
  ) {}

  private get db() {
    return this.deps.db;
  }

  /** Observes run events; the scheduler gets the context of assistant runs from here. */
  attach(): void {
    const { hub, scheduler } = this.deps;
    hub.onEvent((ev) => {
      try {
        this.onEvent(ev);
      } catch (err) {
        console.error(`[assistant] event ${ev.type} for run ${ev.runId} failed:`, err);
      }
    });
    hub.onRunChange((runId) => {
      const run = this.deps.runs.get(runId);
      const conversation = this.conversationOf(run);
      if (!run || !conversation) return;
      // Back from a runner without a free slot, maybe after a stop.
      this.cancelIdleQueued(conversation, run);
      this.publishState(conversation);
    });
    scheduler.assistantContext = (runId) => this.context(runId);
    scheduler.assistantAssigned = (runId) => {
      const conversation = this.conversationOf(this.deps.runs.get(runId));
      if (!conversation) return;
      // An earlier stop was for a run, or an attempt to assign this one, that is over.
      this.db.update(assistantConversations).set({ sentStop: null }).where(eq(assistantConversations.id, conversation.id)).run();
      this.deliver({ ...conversation, sentStop: null });
    };
  }

  /** Recovers what the last server process left, then keeps expiring actions and watching for runners. */
  start(intervalMs = 5_000): void {
    this.resume();
    this.timer ??= setInterval(() => this.tick(), intervalMs);
  }

  stopTimer(): void {
    clearInterval(this.timer ?? undefined);
    this.timer = null;
  }

  // ---- Conversations --------------------------------------------------------------------------------

  /** The user's open conversation; the first call creates it. */
  current(userId: string | null): AssistantDetail {
    return this.detailOf(this.open(userId) ?? this.create(this.db, userId));
  }

  detail(userId: string | null, id: string): AssistantDetail {
    return this.detailOf(this.owned(userId, id));
  }

  /** "New chat": ends the open conversation with its run and its waiting actions, and starts a fresh one. */
  newConversation(userId: string | null, { inTx }: AssistantWriteOptions = {}): AssistantDetail {
    const previous = this.open(userId);
    const now = this.now();
    const { conversation, expired } = this.db.transaction((tx) => {
      let expired: ActionRecord[] = [];
      if (previous) {
        tx.update(assistantConversations).set({ endedAt: now, updatedAt: now }).where(eq(assistantConversations.id, previous.id)).run();
        expired = tx
          .update(assistantActions)
          .set({ status: "expired", decidedAt: now })
          .where(and(eq(assistantActions.conversationId, previous.id), eq(assistantActions.status, "pending")))
          .returning()
          .all();
      }
      inTx?.(tx);
      return { conversation: this.create(tx, userId), expired };
    });
    if (previous) {
      for (const action of expired) this.publish(previous.id, { t: "action", action: actionRow(action) });
      const ended = this.get(previous.id)!;
      this.publish(previous.id, { t: "conversation", conversation: conversationRow(ended) });
      const run = this.liveRun(previous.id);
      if (run) this.deps.runs.cancel(run.id);
      this.publishState(ended);
    }
    return this.detailOf(conversation);
  }

  /** The conversation that "New chat" started after `id`, which has ended. By insertion: two can have the same time. */
  successor(userId: string | null, id: string): string {
    this.owned(userId, id);
    return this.db
      .select({ id: assistantConversations.id })
      .from(assistantConversations)
      .where(and(ownedBy(userId), sql`rowid > (select rowid from ${assistantConversations} where id = ${id})`))
      .orderBy(asc(sql`rowid`))
      .get()!.id;
  }

  /** Switches the model: a live run at once, later runs and conversations too. */
  async setModel(userId: string | null, id: string, model: string): Promise<AssistantConversation> {
    this.writable(userId, id);
    const run = this.liveRun(id);
    if (run) {
      const out = await switchRunModels(this.deps, run, { model });
      if (!out.ok) throw new AssistantError(out.status === 400 || out.status === 409 ? "conflict" : "unavailable", opErrorMessage(out));
      // "New chat" may have ended it meanwhile, and the new conversation took over the old model.
      this.writable(userId, id);
    }
    return this.storeModel(id, model);
  }

  private storeModel(id: string, model: string): AssistantConversation {
    const stored = this.get(id)!;
    if (stored.model === model) return conversationRow(stored);
    const updated = this.db
      .update(assistantConversations)
      .set({ model, updatedAt: this.now() })
      .where(eq(assistantConversations.id, id))
      .returning()
      .get()!;
    const conversation = conversationRow(updated);
    this.publish(id, { t: "conversation", conversation });
    return conversation;
  }

  private get(id: string): ConversationRecord | undefined {
    return this.db.select().from(assistantConversations).where(eq(assistantConversations.id, id)).get();
  }

  private open(userId: string | null): ConversationRecord | undefined {
    return this.db
      .select()
      .from(assistantConversations)
      .where(and(ownedBy(userId), isNull(assistantConversations.endedAt)))
      .get();
  }

  private create(db: Pick<Tx, "select" | "insert">, userId: string | null): ConversationRecord {
    const last = db
      .select({ model: assistantConversations.model })
      .from(assistantConversations)
      .where(ownedBy(userId))
      .orderBy(desc(assistantConversations.createdAt), desc(assistantConversations.id))
      .get();
    const now = this.now();
    return db
      .insert(assistantConversations)
      .values({ id: ulid(), userId, model: last?.model ?? null, createdAt: now, updatedAt: now })
      .returning()
      .get();
  }

  /** The conversation when it is the user's; somebody else's is as unknown as a missing one. */
  private owned(userId: string | null, id: string): ConversationRecord {
    const conversation = this.get(id);
    if (!conversation || conversation.userId !== userId) throw new AssistantError("not_found", "Conversation not found");
    return conversation;
  }

  private writable(userId: string | null, id: string): ConversationRecord {
    const conversation = this.owned(userId, id);
    if (conversation.endedAt !== null) throw new AssistantError("ended", "This conversation has ended; a new one was started");
    return conversation;
  }

  /** Whether assistant run `run` answers a conversation of this user. */
  ownsRun(run: Pick<RunRecord, "conversationId">, userId: string | null): boolean {
    const conversation = run.conversationId === null ? undefined : this.get(run.conversationId);
    return conversation !== undefined && conversation.userId === userId;
  }

  private detailOf(conversation: ConversationRecord): AssistantDetail {
    return {
      conversation: conversationRow(conversation),
      messages: this.messages(conversation.id),
      actions: this.actions(conversation.id),
      state: this.state(conversation),
    };
  }

  private messages(id: string, afterSeq = 0): AssistantMessage[] {
    return this.db
      .select()
      .from(assistantMessages)
      .where(and(eq(assistantMessages.conversationId, id), gt(assistantMessages.seq, afterSeq)))
      .orderBy(asc(assistantMessages.seq))
      .all()
      .map(messageRow);
  }

  private actions(id: string): AssistantAction[] {
    return this.actionRecords(id).map(actionRow);
  }

  private actionRecords(id: string): ActionRecord[] {
    return this.db
      .select()
      .from(assistantActions)
      .where(eq(assistantActions.conversationId, id))
      .orderBy(asc(assistantActions.createdAt), asc(assistantActions.id))
      .all();
  }

  // ---- Stream ---------------------------------------------------------------------------------------

  /** Everything a new subscriber of the conversation needs (messages after `afterSeq`), and all later items through `fn`. */
  subscribe(userId: string | null, id: string, afterSeq: number, fn: AssistantSubscriber): { backlog: AssistantStreamItem[]; unsubscribe: () => void } {
    const conversation = this.owned(userId, id);
    // The others may not know the current state yet; `sentState` must hold for all of them, or the next change is missed.
    this.publishState(conversation);
    // Reads and publishes are synchronous: nothing slips between the backlog and the subscription.
    const state = this.state(conversation);
    const run = this.liveRun(id);
    const backlog: AssistantStreamItem[] = [
      ...this.messages(id, afterSeq).map((message): AssistantStreamItem => ({ t: "message", message })),
      ...this.actions(id).map((action): AssistantStreamItem => ({ t: "action", action })),
      { t: "conversation", conversation: conversationRow(conversation) },
      { t: "state", state },
      { t: "live", text: run ? this.turnText(run.id).text : "" },
    ];
    let set = this.subscribers.get(id);
    if (!set) {
      this.subscribers.set(id, (set = new Set()));
      this.sentState.set(id, JSON.stringify(state));
    }
    set.add(fn);
    return {
      backlog,
      unsubscribe: () => {
        set.delete(fn);
        if (set.size > 0 || this.subscribers.get(id) !== set) return;
        this.subscribers.delete(id);
        this.sentState.delete(id);
      },
    };
  }

  private publish(id: string, item: AssistantStreamItem): void {
    for (const fn of this.subscribers.get(id) ?? []) {
      try {
        fn(item);
      } catch (err) {
        console.error(`[assistant] subscriber for ${id} failed:`, err);
      }
    }
  }

  private publishState(conversation: ConversationRecord): void {
    if (!this.subscribers.has(conversation.id)) return;
    const state = this.state(conversation);
    const key = JSON.stringify(state);
    if (this.sentState.get(conversation.id) === key) return;
    this.sentState.set(conversation.id, key);
    this.publish(conversation.id, { t: "state", state });
  }

  /** The turn in progress of `runId` from its stored events up to `upToSeq`: whatever follows the last finished turn. */
  private turnText(runId: string, upToSeq?: number): LiveTurn {
    const done = this.db
      .select({ seq: max(runEvents.seq) })
      .from(runEvents)
      .where(and(eq(runEvents.runId, runId), inArray(runEvents.type, ["manager.reply", "manager.consumed"])))
      .get()?.seq;
    const turn: LiveTurn = { text: "", afterTool: false };
    const rows = this.db
      .select()
      .from(runEvents)
      .where(
        and(
          eq(runEvents.runId, runId),
          eq(runEvents.type, "acp.update"),
          gt(runEvents.seq, done ?? 0),
          upToSeq === undefined ? undefined : lte(runEvents.seq, upToSeq),
        ),
      )
      .orderBy(asc(runEvents.seq))
      .all();
    for (const ev of rows.map(eventRow)) if (ev.type === "acp.update") addUpdate(turn, ev);
    return turn;
  }

  // ---- State ----------------------------------------------------------------------------------------

  private state(conversation: ConversationRecord): AssistantState {
    if (conversation.endedAt !== null) return { state: "idle" };
    const reason = this.unavailable(conversation);
    if (reason !== null) return { state: "unavailable", reason };
    const run = this.liveRun(conversation.id);
    if (!run) return { state: "idle" };
    return this.activity(conversation, run);
  }

  /** What the live `run` is doing, whether or not its runner is connected. */
  private activity(conversation: ConversationRecord, run: RunRecord): AssistantState {
    const tool = this.tools.get(run.id)?.at(-1);
    const waiting = this.needsAnswer(conversation.id, this.inbox(conversation));
    if (this.turns.has(run.id) || tool !== undefined || (waiting && this.takesTurns(run.id))) {
      return { state: "working", ...(tool === undefined ? {} : { tool }) };
    }
    return { state: waiting ? "starting" : "idle" };
  }

  /** Whether a live run still owes an answer: what `stop` and "New chat" would end. The state hides it while its runner is away. */
  isAnswering(userId: string | null, id: string): boolean {
    const conversation = this.owned(userId, id);
    const run = this.liveRun(id);
    return run !== undefined && this.activity(conversation, run).state !== "idle";
  }

  /** Whether the run's agent is up. The run itself is `running` before its sandbox is made; its step starts after that. */
  private takesTurns(runId: string): boolean {
    const step = this.db
      .select({ status: runSteps.status })
      .from(runSteps)
      .where(and(eq(runSteps.runId, runId), eq(runSteps.stepId, ASSISTANT_STEP_ID)))
      .get();
    return step?.status === "running";
  }

  /** Why no runner can answer this conversation, or null. A busy one can: its slot becomes free. */
  private unavailable(conversation: ConversationRecord): string | null {
    const now = Date.now();
    const states = this.deps.scheduler.runnerStates();
    const run = this.liveRun(conversation.id);
    const candidate = {
      trust: "owner" as const,
      createdBy: conversation.userId,
      definition: assistantDefinition(conversation.model ?? DEFAULT_MODEL),
      role: "assistant" as const,
    };
    // A connected runner replays its outbox after every `hello`, also when only its skills changed: assignments wait for
    // the end of that, but the runner is there.
    const able = states.filter((r) => isEligible(candidate, { ...r, assistants: 0, replayed: true }, now));
    if (run?.runnerId != null) {
      return able.some((r) => r.id === run.runnerId)
        ? null
        : "The runner that holds this chat is not connected. Wait until it is back, or start a new chat.";
    }
    if (able.length > 0) return null;
    return states.some((r) => r.connected && r.ownerUserId === conversation.userId)
      ? "None of your connected runners takes the assistant: update it, or set maxAssistants above 0 in its configuration."
      : "No runner of yours is connected, so the assistant cannot answer. Start one, or add one on the Runners page.";
  }

  // ---- Messages and the inbox -----------------------------------------------------------------------

  /** Stores a user message and hands it to the assistant; refused when no runner could answer it. */
  post(userId: string | null, id: string, message: { text: string; channel: AssistantChannel; page?: string }, { inTx }: AssistantWriteOptions = {}): AssistantMessage {
    const conversation = this.writable(userId, id);
    const reason = this.unavailable(conversation);
    if (reason !== null) throw new AssistantError("unavailable", reason);
    const stored = this.db.transaction((tx) => {
      inTx?.(tx);
      return this.insertMessage(tx, id, { role: "user", ...message });
    });
    this.publish(id, { t: "message", message: stored });
    this.deliver(this.get(id)!, { byUser: true });
    return stored;
  }

  /**
   * Ends the current reply. What the user wrote so far needs no answer anymore; the conversation goes on with the next
   * message, and what the assistant has not read comes with that as context. Outcomes of actions it has not read stay in
   * its inbox.
   */
  stop(userId: string | null, id: string, { inTx }: AssistantWriteOptions = {}): void {
    const conversation = this.writable(userId, id);
    const run = this.liveRun(id);
    if (!run) return;
    const upToSeq = this.messages(id).at(-1)?.seq ?? 0;
    const stopId = ulid();
    if (run.runnerId !== null && !this.deps.hub.sendToRunner(run.runnerId, { t: "assistant.stop", runId: run.id, stopId, upToSeq })) {
      throw new AssistantError("unavailable", this.unavailable(conversation) ?? "The runner is not connected");
    }
    // Here and not only by the runner's `manager.consumed`: the items may still be on their way into its first turn.
    // What was stopped before the run's assignment is in its brief.
    const briefedSeq = conversation.sentStop?.briefedSeq ?? conversation.stoppedSeq;
    const sentStop = run.runnerId === null ? null : { stopId, ackedSeq: conversation.inboxAckedSeq, briefedSeq };
    this.db.transaction((tx) => {
      inTx?.(tx);
      tx.update(assistantConversations).set({ stoppedSeq: upToSeq, sentStop }).where(eq(assistantConversations.id, id)).run();
      // For the briefs of later runs: once the inbox position has passed these, nothing else tells them from answered ones.
      tx.update(assistantMessages)
        .set({ stopped: true })
        .where(
          and(
            eq(assistantMessages.conversationId, id),
            eq(assistantMessages.role, "user"),
            gt(assistantMessages.seq, conversation.inboxAckedSeq),
            lte(assistantMessages.seq, upToSeq),
          ),
        )
        .run();
    });
    this.cancelIdleQueued(this.get(id)!, run);
    this.publishState(this.get(id)!);
  }

  /**
   * Cancels a queued run with nothing to answer, which would only hold a slot until its idle exit; the next message
   * starts another one. It goes on when it still has an outcome to report.
   */
  private cancelIdleQueued(conversation: ConversationRecord, run: RunRecord): void {
    if (run.status !== "queued" || this.needsAnswer(conversation.id, this.inbox(conversation))) return;
    this.stopping.add(run.id);
    this.deps.runs.cancel(run.id);
  }

  private append(id: string, values: NewMessage): AssistantMessage {
    const message = this.insertMessage(this.db, id, values);
    this.publish(id, { t: "message", message });
    return message;
  }

  /** The next `seq` and the insert are one synchronous step, so two messages never take the same one. Not published. */
  private insertMessage(
    db: Pick<Tx, "select" | "insert">,
    id: string,
    values: NewMessage,
  ): AssistantMessage {
    const last = db
      .select({ seq: max(assistantMessages.seq) })
      .from(assistantMessages)
      .where(eq(assistantMessages.conversationId, id))
      .get()?.seq;
    return messageRow(db.insert(assistantMessages).values({ ...values, conversationId: id, seq: (last ?? 0) + 1, ts: this.now() }).returning().get());
  }

  /** What the assistant has not read and has to: everything but the messages the user stopped. */
  private inbox(conversation: ConversationRecord): AssistantMessage[] {
    return this.unread(conversation, conversation.stoppedSeq);
  }

  private unread(conversation: ConversationRecord, stoppedSeq: number): AssistantMessage[] {
    return this.messages(conversation.id, conversation.inboxAckedSeq).filter((m) => m.role === "event" || (m.role === "user" && m.seq > stoppedSeq));
  }

  /** The cursor never moves backwards. */
  private ack(conversation: ConversationRecord, upToSeq: number): void {
    this.db
      .update(assistantConversations)
      .set({ inboxAckedSeq: upToSeq })
      .where(and(eq(assistantConversations.id, conversation.id), sql`${assistantConversations.inboxAckedSeq} < ${upToSeq}`))
      .run();
  }

  /**
   * Sends the whole unconsumed inbox to the runner holding the live run, or starts a run when one is due. At-least-once:
   * the runner dedupes by seq. Messages stopped since the run's assignment go along, as its brief lacks them; the runner
   * knows them by the stop. `byUser`: the delivery comes from the user, who may restart an assistant that failed.
   */
  private deliver(conversation: ConversationRecord, opts: { byUser?: boolean } = {}): void {
    if (conversation.endedAt !== null) return;
    const items = this.inbox(conversation);
    if (!this.needsAnswer(conversation.id, items)) return;
    const run = this.liveRun(conversation.id);
    if (run) {
      // A queued run gets them behind its `job.assign`; a runner that is away or still replays gets them on its `replayed`,
      // behind the stop it may have missed.
      if (run.runnerId !== null && this.deps.hub.isReplayed(run.runnerId)) {
        const unread = this.unread(conversation, conversation.sentStop?.briefedSeq ?? conversation.stoppedSeq);
        sendInbox(this.deps.hub, run.runnerId, unread.map(inboxItem), (batch) => ({ t: "assistant.inbox", runId: run.id, items: batch }));
      }
    } else if (opts.byUser || !this.lastRunFailed(conversation.id)) {
      this.startRun(conversation);
    }
    this.publishState(conversation);
  }

  /** An expired action alone is no reason to wake the assistant, live run or not; it learns of it with the next message. */
  private needsAnswer(id: string, items: AssistantMessage[]): boolean {
    const expired = new Set(this.actions(id).flatMap((a) => (a.status === "expired" ? [a.id] : [])));
    return items.some((m) => m.actionId === undefined || !expired.has(m.actionId));
  }

  /** After a failed or cancelled run only the user starts another one: otherwise one that always fails would loop. */
  private lastRunFailed(id: string): boolean {
    const status = this.db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.conversationId, id))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .get()?.status;
    return status === "failed" || status === "cancelled";
  }

  private startRun(conversation: ConversationRecord): void {
    const definition = assistantDefinition(conversation.model ?? DEFAULT_MODEL);
    const runId = insertRun(
      this.deps,
      { id: ASSISTANT_FLOW_ID, version: ASSISTANT_FLOW_VERSION, definition },
      {},
      { triggerKind: "manual", createdBy: conversation.userId, role: "assistant", conversationId: conversation.id },
    );
    console.log(`[assistant] conversation ${conversation.id}: run ${runId}`);
    this.deps.scheduler.kick();
  }

  private liveRun(id: string): RunRecord | undefined {
    return this.db
      .select()
      .from(runs)
      .where(and(eq(runs.conversationId, id), inArray(runs.status, [...INBOX_RUN_STATUSES])))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .get();
  }

  private conversationOf(run: RunRecord | undefined): ConversationRecord | undefined {
    return run?.role === "assistant" && run.conversationId !== null ? this.get(run.conversationId) : undefined;
  }

  /** The context a run is assigned with; null when it must not start. */
  private context(runId: string): AssistantContext | null {
    const conversation = this.conversationOf(this.deps.runs.get(runId));
    if (!conversation || conversation.endedAt !== null) return null;
    const user = this.actingUser(conversation);
    if (user === undefined) return null;
    const unread = new Set(this.inbox(conversation).map((m) => m.seq));
    const history = this.messages(conversation.id).filter((m) => !unread.has(m.seq));
    const brief = assistantBrief(user?.login ?? null, history, this.stoppedSeqs(conversation.id), this.actions(conversation.id));
    return { conversationId: conversation.id, brief, tools: ASSISTANT_TOOLS };
  }

  /** The messages the user stopped before their answer was done. */
  private stoppedSeqs(id: string): Set<number> {
    const rows = this.db
      .select({ seq: assistantMessages.seq })
      .from(assistantMessages)
      .where(and(eq(assistantMessages.conversationId, id), eq(assistantMessages.stopped, true)))
      .all();
    return new Set(rows.map((r) => r.seq));
  }

  // ---- Runner side ----------------------------------------------------------------------------------

  /** On a runner's `replayed`: sends the last stop and the inbox of every assistant run it holds again, or its cancel. */
  onRunnerReplayed(runnerId: string): void {
    const held = this.db
      .select()
      .from(runs)
      .where(and(eq(runs.runnerId, runnerId), eq(runs.role, "assistant"), inArray(runs.status, [...INBOX_RUN_STATUSES])))
      .all();
    for (const run of held) {
      const conversation = this.conversationOf(run);
      if (!conversation) continue;
      if (conversation.endedAt !== null) {
        // The `job.cancel` of "New chat" may have been lost with the old connection.
        this.deps.runs.cancel(run.id);
        continue;
      }
      const { sentStop, stoppedSeq } = conversation;
      // First, so that it cannot end a turn about later messages.
      if (sentStop) {
        const { stopId, ackedSeq } = sentStop;
        this.deps.hub.sendToRunner(runnerId, { t: "assistant.stop", runId: run.id, stopId, upToSeq: stoppedSeq, ackedSeq });
      }
      this.deliver(conversation);
    }
  }

  /** Like `ManagerService.ackConsumed`: before `ingest`, which can drop an ack whose seq a server-made event took. */
  ackConsumed(runId: string, events: RunEvent[]): void {
    const upToSeq = consumedUpTo(events);
    if (upToSeq === 0) return;
    const conversation = this.conversationOf(this.deps.runs.get(runId));
    if (conversation) this.ack(conversation, upToSeq);
  }

  private onEvent(ev: RunEvent): void {
    const run = this.deps.runs.get(ev.runId);
    const conversation = this.conversationOf(run);
    if (!run || !conversation) return;
    switch (ev.type) {
      case "acp.update": {
        // `run` is the stored row: an update handled after its batch's terminal status belongs to no turn anymore.
        if (isTerminal(run.status)) return;
        let turn = this.turns.get(run.id);
        if (turn) {
          const text = addUpdate(turn, ev);
          if (text !== "") this.publish(conversation.id, { t: "delta", text });
          return;
        }
        // The first update of a turn, or of this server process: earlier ones may be stored already.
        turn = this.turnText(run.id, ev.seq);
        this.turns.set(run.id, turn);
        this.publish(conversation.id, { t: "live", text: turn.text });
        break;
      }
      case "manager.reply": {
        // The message replaces the live text.
        const turn = this.turns.get(run.id);
        if (turn) turn.text = "";
        this.append(conversation.id, { role: "assistant", text: cut(ev.payload.text, TASK_MESSAGE_MAX) });
        // A late one of an ended run must not replace the text of the run that answers now.
        const live = isTerminal(run.status) ? this.liveRun(conversation.id) : undefined;
        if (live) this.publish(conversation.id, { t: "live", text: (this.turns.get(live.id) ?? this.turnText(live.id)).text });
        break;
      }
      case "manager.consumed":
        // The end of a run ends its turn too, and another run may be streaming since.
        if (!isTerminal(run.status)) this.endTurn(conversation.id, run.id);
        break;
      case "run.models":
        // Also when the call that asked for the switch timed out: the next run must not go back to the old model.
        if (conversation.endedAt === null && !isTerminal(run.status)) this.storeModel(conversation.id, ev.payload.models.model);
        break;
      case "run.status": {
        const { status, error } = ev.payload;
        if (status === "running" && !isTerminal(run.status)) this.deliver(conversation);
        if ((status === "succeeded" || status === "failed" || status === "cancelled") && firstTerminal(this.db, run.id, ev.seq)) {
          this.onRunEnd(conversation, run.id, status, error);
        }
        break;
      }
      case "step.started":
        // Only the state changes: from here on the agent takes turns.
        break;
      default:
        return;
    }
    this.publishState(this.get(conversation.id)!);
  }

  /** Forgets the turn of `runId`, and clears live text on screen that no reply replaced. */
  private endTurn(id: string, runId: string): void {
    // A turn unknown here may be one an earlier server process streamed.
    if (this.turns.get(runId)?.text !== "") this.publish(id, { t: "live", text: "" });
    this.turns.delete(runId);
  }

  private onRunEnd(conversation: ConversationRecord, runId: string, status: "succeeded" | "failed" | "cancelled", error?: string): void {
    this.endTurn(conversation.id, runId);
    this.tools.delete(runId);
    if (this.stopping.delete(runId) || conversation.endedAt !== null) return;
    if (status === "succeeded") {
      // Idle exit: messages that arrived meanwhile start the next run.
      this.deliver(this.get(conversation.id)!);
      return;
    }
    this.append(conversation.id, {
      role: "notice",
      text: status === "failed" ? `The assistant stopped: ${error ?? "unknown error"}. Send a message to restart it.` : "The assistant was stopped. Send a message to restart it.",
    });
    console.warn(`[assistant] run ${runId} of conversation ${conversation.id} ${status}: ${error ?? "-"}`);
  }

  // ---- Tools ----------------------------------------------------------------------------------------

  /**
   * The user the conversation's tools run as, from the stored row and re-checked on every call like an MCP token's: a
   * login removed from the config loses access at once. Undefined: nobody.
   */
  private actingUser(conversation: ConversationRecord): User | undefined {
    const { auth } = this.deps.config;
    const { userId } = conversation;
    if (auth.mode === "none") return userId === null ? null : undefined;
    if (userId === null) return undefined;
    const user = this.db.select({ id: users.id, login: users.login }).from(users).where(eq(users.id, userId)).get();
    return user && userFitsAuth(auth, user) ? user : undefined;
  }

  /**
   * One tool call of assistant run `runId`, which the caller holds; null when the run may not call tools. Calls that need
   * a confirmation are stored and answered at once, without running.
   */
  async callTool(runId: string, name: string, args: unknown): Promise<{ ok: true; text: string } | { ok: false; error: string } | null> {
    const run = this.deps.runs.get(runId);
    const conversation = this.conversationOf(run);
    if (!run || isTerminal(run.status) || !conversation || conversation.endedAt !== null || this.liveRun(conversation.id)?.id !== runId) return null;
    const user = this.actingUser(conversation);
    if (user === undefined) return null;
    const ctx = { deps: this.deps, user };
    const check = checkAssistantCall(ctx, name, args);
    // Errors quote data like results do.
    const failed = (error: string) => ({ ok: false as const, error: toolText(error) });
    if (!check.ok) return failed(check.error);
    if (check.policy === "confirm") return this.propose(conversation.id, name, (args ?? {}) as Record<string, unknown>, check);
    this.tools.set(runId, [...(this.tools.get(runId) ?? []), name]);
    this.publishState(conversation);
    try {
      const out = await runUserTool(ctx, name, args);
      return out.ok ? { ok: true, text: toolText(out.text) } : failed(out.error);
    } finally {
      const running = this.tools.get(runId);
      const at = running?.indexOf(name) ?? -1;
      if (running && at !== -1) this.tools.set(runId, running.toSpliced(at, 1));
      if (this.tools.get(runId)?.length === 0) this.tools.delete(runId);
      this.publishState(this.get(conversation.id)!);
    }
  }

  private propose(id: string, tool: string, args: Record<string, unknown>, { summary, basis }: { summary: string; basis: string | null }): { ok: true; text: string } | { ok: false; error: string } {
    const answer = (action: { id: string }) => ({
      ok: true as const,
      text: JSON.stringify({
        status: "awaiting_confirmation",
        actionId: action.id,
        note: "Not done: the user has to confirm this action in the chat. Its result arrives as an event.",
      }),
    });
    const now = this.now();
    const pending = this.actionRecords(id).filter((a) => a.status === "pending" && a.expiresAt > now);
    const same = pending.find((a) => a.tool === tool && JSON.stringify(a.args) === JSON.stringify(args));
    if (same && same.basis === basis && same.summary === summary) return answer(same);
    if (!same && pending.length >= PENDING_ACTIONS_MAX) return { ok: false, error: `${pending.length} actions already wait for the user; ask them to decide on those first` };
    const { replaced, action, message } = this.db.transaction((tx) => {
      // The old card no longer says what the call does: the new one takes its place.
      const replaced = same && tx.update(assistantActions).set({ status: "outdated", decidedAt: now }).where(eq(assistantActions.id, same.id)).returning().get();
      const action = tx
        .insert(assistantActions)
        .values({ id: ulid(), conversationId: id, tool, args, summary, basis, status: "pending", createdAt: now, expiresAt: now + ACTION_TTL_MS })
        .returning()
        .get();
      return { replaced, action, message: this.insertMessage(tx, id, { role: "notice", text: `Waiting for your confirmation:\n${summary}`, actionId: action.id }) };
    });
    if (replaced) this.publish(id, { t: "action", action: actionRow(replaced) });
    this.publish(id, { t: "action", action: actionRow(action) });
    this.publish(id, { t: "message", message });
    return answer(action);
  }

  // ---- Confirmation ---------------------------------------------------------------------------------

  /**
   * Runs a pending action with its stored arguments, once. The claim is one conditional update: a second click, another
   * browser, expiry and "New chat" all lose or win against it as a whole. An action that was confirmed before is
   * returned as it is. Nothing runs when the state the card was based on changed since: the user agreed to what it says.
   * This check, the claim and the start of the tool are one synchronous block.
   */
  confirm(userId: string | null, id: string, actionId: string, { inTx }: AssistantWriteOptions = {}): AssistantAction {
    const action = this.action(userId, id, actionId);
    const user = this.actingUser(this.get(id)!);
    if (user === undefined) throw new AssistantError("not_found", "Conversation not found");
    if (action.status === "pending" && action.expiresAt > this.now() && !basisHolds({ deps: this.deps, user }, action.tool, action.args, action.basis)) {
      const text = "The user confirmed this action, but what it would change had changed since it was proposed. It was not run. Look at the current state and propose it again if it still fits.";
      this.settle(actionId, "pending", { status: "outdated", decidedAt: this.now() }, text, inTx);
    }
    const claimed = this.claim(actionId, inTx);
    if (!claimed) {
      this.expireOverdue();
      const now = this.action(userId, id, actionId);
      if (now.status in NOT_RUN) throw new AssistantError("conflict", NOT_RUN[now.status as keyof typeof NOT_RUN]);
      return actionRow(now);
    }
    this.publish(id, { t: "action", action: actionRow(claimed) });
    void this.execute(claimed, user).catch((err) => console.error(`[assistant] action ${actionId} failed:`, err));
    return actionRow(claimed);
  }

  /**
   * `pending` → `running`. Synced to disk before anything runs: with the database's `synchronous = NORMAL`, a power loss
   * could take back the claim of an action that already had its effect, and it could be confirmed again.
   */
  private claim(actionId: string, inTx?: (tx: Tx) => void): ActionRecord | undefined {
    const now = this.now();
    const { $client } = this.db;
    $client.run("PRAGMA synchronous = FULL");
    try {
      return this.db.transaction((tx) => {
        const claimed = tx
          .update(assistantActions)
          .set({ status: "running", decidedAt: now })
          .where(
            and(
              eq(assistantActions.id, actionId),
              eq(assistantActions.status, "pending"),
              gt(assistantActions.expiresAt, now),
              inArray(
                assistantActions.conversationId,
                tx.select({ id: assistantConversations.id }).from(assistantConversations).where(isNull(assistantConversations.endedAt)),
              ),
            ),
          )
          .returning()
          .get();
        if (claimed) inTx?.(tx);
        return claimed;
      });
    } finally {
      $client.run("PRAGMA synchronous = NORMAL");
    }
  }

  private async execute(action: ActionRecord, user: User): Promise<void> {
    console.log(`[assistant] action ${action.id}: ${action.tool} confirmed by ${user?.login ?? "local user"}`);
    const out = await runUserTool({ deps: this.deps, user }, action.tool, action.args);
    const status = out.ok ? "succeeded" : "failed";
    const result = out.ok ? out.text : out.error;
    this.settle(action.id, "running", { status, result, finishedAt: this.now() }, `The user confirmed this action and it ${status}. ${out.ok ? "Result" : "Error"}:\n${wrapUntrustedData(result)}`);
  }

  reject(userId: string | null, id: string, actionId: string, { inTx }: AssistantWriteOptions = {}): AssistantAction {
    this.writable(userId, id);
    this.action(userId, id, actionId);
    this.expireOverdue();
    const rejected = this.settle(actionId, "pending", { status: "rejected", decidedAt: this.now() }, "The user rejected this action; it was not run.", inTx);
    if (rejected) return rejected;
    const now = this.action(userId, id, actionId);
    if (now.status === "rejected") return actionRow(now);
    throw new AssistantError("conflict", now.status in NOT_RUN ? NOT_RUN[now.status as keyof typeof NOT_RUN] : "This action was confirmed already");
  }

  /**
   * Moves an action on from status `from` and tells the assistant, in one transaction; undefined when it was not in that
   * status (anymore). An ended conversation gets no message: its card has the outcome.
   */
  private settle(actionId: string, from: AssistantAction["status"], set: Partial<ActionRecord>, text: string, inTx?: (tx: Tx) => void): AssistantAction | undefined {
    const done = this.db.transaction((tx) => {
      const action = tx
        .update(assistantActions)
        .set(set)
        .where(and(eq(assistantActions.id, actionId), eq(assistantActions.status, from)))
        .returning()
        .get();
      if (!action) return undefined;
      inTx?.(tx);
      const conversation = tx.select().from(assistantConversations).where(eq(assistantConversations.id, action.conversationId)).get();
      const open = conversation !== undefined && conversation.endedAt === null;
      return { action, message: open ? this.insertMessage(tx, action.conversationId, { role: "event", text: `${action.tool}: ${text}`, actionId }) : undefined };
    });
    if (!done) return undefined;
    const { message } = done;
    const action = actionRow(done.action);
    this.publish(action.conversationId, { t: "action", action });
    if (message) {
      this.publish(action.conversationId, { t: "message", message });
      this.deliver(this.get(action.conversationId)!, { byUser: ["succeeded", "failed", "rejected", "outdated"].includes(action.status) });
    }
    return action;
  }

  /** An action of a conversation of this user. */
  private action(userId: string | null, id: string, actionId: string): ActionRecord {
    this.owned(userId, id);
    const action = this.db
      .select()
      .from(assistantActions)
      .where(and(eq(assistantActions.id, actionId), eq(assistantActions.conversationId, id)))
      .get();
    if (!action) throw new AssistantError("not_found", "Action not found");
    return action;
  }

  /** The user's actions whose id ends with `end`, from ended conversations too; the newest first. */
  actionsEndingWith(userId: string | null, end: string): AssistantAction[] {
    return this.actionsOf(userId, sql`substr(${assistantActions.id}, ${-end.length}) = ${end}`);
  }

  /** Whether an action is `outdated` because the assistant proposed the same call anew, and not because it was confirmed too late. */
  isReplaced({ id, conversationId, tool, args, status, decidedAt }: AssistantAction): boolean {
    if (status !== "outdated") return false;
    // `propose` gives both the same time.
    return this.actions(conversationId).some((a) => a.id !== id && a.tool === tool && a.createdAt === decidedAt && JSON.stringify(a.args) === JSON.stringify(args));
  }

  /** The user's actions that run right now, from ended conversations too. */
  runningActions(userId: string | null): AssistantAction[] {
    return this.actionsOf(userId, eq(assistantActions.status, "running"));
  }

  private actionsOf(userId: string | null, which: SQL): AssistantAction[] {
    return this.db
      .select({ action: assistantActions })
      .from(assistantActions)
      .innerJoin(assistantConversations, eq(assistantConversations.id, assistantActions.conversationId))
      .where(and(ownedBy(userId), which))
      .orderBy(desc(assistantActions.createdAt), desc(assistantActions.id))
      .all()
      .map((r) => actionRow(r.action));
  }

  private expireOverdue(): void {
    const overdue = this.db
      .select({ id: assistantActions.id })
      .from(assistantActions)
      .where(and(eq(assistantActions.status, "pending"), lte(assistantActions.expiresAt, this.now())))
      .all();
    for (const { id } of overdue) {
      this.settle(id, "pending", { status: "expired", decidedAt: this.now() }, "The user did not confirm this action in time; it was not run.");
    }
  }

  /**
   * After a server start, before it takes requests: an action left `running` may or may not have had its effect, so it is
   * never run again, and both its card and the assistant say so. Then expires what is overdue, ends the runs of ended
   * conversations (the grace period of their cancel died with the last process) and delivers open inboxes.
   */
  resume(): void {
    const running = this.db.select({ id: assistantActions.id }).from(assistantActions).where(eq(assistantActions.status, "running")).all();
    for (const { id } of running) {
      console.warn(`[assistant] action ${id} was interrupted by the server's stop; its outcome is unknown`);
      this.settle(id, "running", { status: "interrupted", result: OUTCOME_UNKNOWN, finishedAt: this.now() }, `${OUTCOME_UNKNOWN} Look up the current state before you go on.`);
    }
    this.expireOverdue();
    const orphaned = this.db
      .select({ id: runs.id })
      .from(runs)
      .innerJoin(assistantConversations, eq(assistantConversations.id, runs.conversationId))
      .where(and(isNotNull(assistantConversations.endedAt), inArray(runs.status, [...INBOX_RUN_STATUSES])))
      .all();
    for (const { id } of orphaned) this.deps.runs.cancel(id);
    for (const conversation of this.db.select().from(assistantConversations).where(isNull(assistantConversations.endedAt)).all()) this.deliver(conversation);
  }

  /** Runner connections change without an event, so the state of watched conversations is looked at regularly. */
  tick(): void {
    try {
      this.expireOverdue();
      for (const id of this.subscribers.keys()) this.publishState(this.get(id)!);
    } catch (err) {
      console.error("[assistant] tick failed:", err);
    }
  }
}

/** `user_id = NULL` is never true in SQL; null owns the conversations of `auth.mode === "none"`. */
function ownedBy(userId: string | null) {
  return userId === null ? isNull(assistantConversations.userId) : eq(assistantConversations.userId, userId);
}
