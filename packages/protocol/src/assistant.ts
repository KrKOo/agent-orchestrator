// The assistant: one chat per user in which an agent operates the orchestrator with the user tools. Its run
// (`runs.role = "assistant"`) works like a task's manager run, without a task and without a repository.
import { z } from "zod";
import { DATA_TAGS, TASK_MESSAGE_MAX } from "./task";

/** Flow id of assistant runs. Built per run: never stored, listed or startable. */
export const ASSISTANT_FLOW_ID = "builtin:assistant";
/** Id of the one step of an assistant run. */
export const ASSISTANT_STEP_ID = "assistant";

/** Tag that wraps the page a user message was written on, in the assistant's prompt. */
export const PAGE_CONTEXT_TAG = "page_context";
/** Tag the runner wraps a user message in that the user stopped before the assistant got it: context for what follows. */
export const STOPPED_MESSAGE_TAG = "stopped_message";
/** Every tag that is escaped in something the assistant reads: tool results, messages, its brief. */
export const ASSISTANT_ESCAPED_TAGS = [...DATA_TAGS, PAGE_CONTEXT_TAG, STOPPED_MESSAGE_TAG] as const;

/** Where a user message came from. */
export const AssistantChannel = z.enum(["web", "matrix"]);
export type AssistantChannel = z.infer<typeof AssistantChannel>;

export const ASSISTANT_PAGE_MAX = 500;
/** Path (with query) of the page the user is on; the agent sees it as data. */
export const AssistantPage = z
  .string()
  .max(ASSISTANT_PAGE_MAX)
  .regex(/^\/[^\p{Cc}\p{Zl}\p{Zp}]*$/u, "page must be a path like /runs/<id>");

/**
 * One entry of the chat, which is also the assistant's inbox: `user` and `event` messages (the outcome of an action) are
 * delivered to its run. `assistant` messages are its replies, `notice` ones are written by the server for the user only.
 */
export const AssistantMessage = z.object({
  conversationId: z.string(),
  seq: z.number().int().min(1),
  role: z.enum(["user", "assistant", "event", "notice"]),
  text: z.string(),
  ts: z.number(),
  /** `user`: where it was written, and the page the user was on. */
  channel: AssistantChannel.optional(),
  page: z.string().optional(),
  /** The action the message proposes (`notice`) or reports on (`event`). */
  actionId: z.string().optional(),
});
export type AssistantMessage = z.infer<typeof AssistantMessage>;

/**
 * State of an action the user has to confirm. `running`: confirmed, being executed. `interrupted`: the server stopped
 * while it ran, so its outcome is unknown; it is never run again. `outdated`: not run, because what it would change is no
 * longer what its summary says.
 */
export const AssistantActionStatus = z.enum(["pending", "running", "succeeded", "failed", "rejected", "expired", "outdated", "interrupted"]);
export type AssistantActionStatus = z.infer<typeof AssistantActionStatus>;

/** A user tool call that runs only once the user confirms it. */
export const AssistantAction = z.object({
  id: z.string(),
  conversationId: z.string(),
  tool: z.string(),
  /** Exactly what the server runs on confirmation. */
  args: z.record(z.string(), z.unknown()),
  /** Plain text, written by the server: the tool, its target by name and id, and what changes. */
  summary: z.string(),
  status: AssistantActionStatus,
  /** The tool's result or error, or why nothing is known about it; null until the action ended that way. */
  result: z.string().nullable(),
  createdAt: z.number(),
  /** A pending action can be confirmed until then. */
  expiresAt: z.number(),
  decidedAt: z.number().nullable(),
  finishedAt: z.number().nullable(),
});
export type AssistantAction = z.infer<typeof AssistantAction>;

export const AssistantConversation = z.object({
  id: z.string(),
  /** Model in effect: the user's choice, else `DEFAULT_MODEL`. */
  model: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  /** Set once the user started a new chat: the conversation is read-only. */
  endedAt: z.number().nullable(),
});
export type AssistantConversation = z.infer<typeof AssistantConversation>;

/**
 * What the assistant is doing. `starting`: waits for a slot or its sandbox; `unavailable`: no connected runner of the user
 * can take it (`reason`), so messages are refused. `idle`: nothing is left to answer. After a stop before the agent's first
 * output, the stopped turn may still be ending then, and late output of it can bring `working` back until it has ended.
 */
export const AssistantState = z.object({
  state: z.enum(["starting", "working", "idle", "unavailable"]),
  /** User tool that is running for it right now. */
  tool: z.string().optional(),
  reason: z.string().optional(),
});
export type AssistantState = z.infer<typeof AssistantState>;

/** `GET /api/assistant/conversation` and `POST /api/assistant/conversations`. */
export interface AssistantDetail {
  conversation: AssistantConversation;
  messages: AssistantMessage[];
  /** Every action of the conversation, oldest first; the open ones are `pending`. */
  actions: AssistantAction[];
  state: AssistantState;
}

/** `POST /api/assistant/conversations/:id/messages`. */
export const PostAssistantMessageBody = z.strictObject({
  text: z.string().trim().min(1, "write a message").max(TASK_MESSAGE_MAX),
  page: AssistantPage.optional(),
});
export type PostAssistantMessageBody = z.infer<typeof PostAssistantMessageBody>;

/** `PUT /api/assistant/conversations/:id/model`. */
export const SetAssistantModelBody = z.strictObject({ model: z.string().trim().min(1).max(200) });
export type SetAssistantModelBody = z.infer<typeof SetAssistantModelBody>;

/**
 * Items of the stream `WS /api/assistant/conversations/:id/stream?afterSeq=N`; every frame is a JSON array of them. The
 * backlog (messages after `afterSeq`, all actions, the conversation, the state, the current turn's text) comes first:
 * - `message`: a new chat message (dedupe by `seq`);
 * - `action`: an action was proposed or changed, as its current row;
 * - `conversation`: the model changed or the conversation ended;
 * - `state`: what the assistant is doing;
 * - `live`: the whole text of the turn in progress so far (replaces earlier live text; empty when it ended without a reply);
 * - `delta`: text to append to it. The turn's `assistant` message replaces the live text.
 */
export const AssistantStreamItem = z.discriminatedUnion("t", [
  z.object({ t: z.literal("message"), message: AssistantMessage }),
  z.object({ t: z.literal("action"), action: AssistantAction }),
  z.object({ t: z.literal("conversation"), conversation: AssistantConversation }),
  z.object({ t: z.literal("state"), state: AssistantState }),
  z.object({ t: z.literal("live"), text: z.string() }),
  z.object({ t: z.literal("delta"), text: z.string() }),
]);
export type AssistantStreamItem = z.infer<typeof AssistantStreamItem>;

// ---- Server ↔ runner ------------------------------------------------------------------------------

/** One unconsumed message for the agent; the server renders `text`, so the runner only passes it on. */
export const AssistantInboxItem = z.object({
  seq: z.number().int().min(1),
  kind: z.enum(["user", "event"]),
  text: z.string(),
});
export type AssistantInboxItem = z.infer<typeof AssistantInboxItem>;

/** A user tool as the agent sees it; `inputSchema` is a JSON Schema of type object. */
export const AssistantToolDef = z.object({
  name: z.string(),
  description: z.string(),
  inputSchema: z.looseObject({ type: z.literal("object") }),
});
export type AssistantToolDef = z.infer<typeof AssistantToolDef>;

/**
 * Sent with an assistant run's `job.assign`: the first prompt is the step prompt followed by `brief`, the server-rendered
 * chat history (agent sessions never resume), and `tools` is what the agent may call (`assistant.tool`).
 */
export const AssistantContext = z.object({
  conversationId: z.string(),
  brief: z.string(),
  tools: z.array(AssistantToolDef),
});
export type AssistantContext = z.infer<typeof AssistantContext>;
