import type {
  AssistantActionStatus,
  AssistantChannel,
  AssistantMessage,
  FlowDefinition,
  FlowOrigin,
  InterventionChoice,
  PushedHead,
  RunDefinition,
  RunGitHubInfo,
  RunnerCapabilities,
  RunOverrides,
  RunStatus,
  StepStatus,
  TaskCopies,
  TaskEventKind,
  TaskIntegration,
  TaskScratchRepo,
  TaskSettings,
  TaskStatus,
  WorkspaceInfo,
} from "@orch/protocol";
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

export const flows = sqliteTable("flows", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  definition: text("definition", { mode: "json" }).$type<FlowDefinition>().notNull(),
  version: integer("version").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
  /** Task whose manager created the flow; cleared when the user promotes it to a regular flow. */
  taskId: text("task_id"),
  origin: text("origin").$type<FlowOrigin>().notNull().default("user"),
});

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    flowId: text("flow_id").notNull(),
    flowVersion: integer("flow_version").notNull(),
    definition: text("definition", { mode: "json" }).$type<RunDefinition>().notNull(),
    inputs: text("inputs", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    status: text("status").$type<RunStatus>().notNull(),
    trust: text("trust").$type<"owner" | "untrusted">().notNull(),
    runnerId: text("runner_id"),
    createdBy: text("created_by"),
    triggerKind: text("trigger_kind").$type<"manual" | "github">().notNull(),
    dedupeKey: text("dedupe_key").unique(),
    github: text("github", { mode: "json" }).$type<RunGitHubInfo>(),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
    /** Set while a retried run is non-terminal: the step idx it restarts from (cleared on terminal). */
    resumeFrom: integer("resume_from"),
    /** Display name: set at creation, or agent-generated (`autoName`) once a runner reports `run.name`. */
    name: text("name"),
    /** The run asked its runner's model for a name; `name` stays null until the `run.name` event. */
    autoName: integer("auto_name", { mode: "boolean" }).notNull().default(false),
    /**
     * Set while a retried run resuming a runner-held workspace (`local_path`, `github_repo`) past step 1 is
     * non-terminal: the runner that ran the previous attempt (it holds the worktree or run repo); only it may take the
     * run (cleared on terminal).
     */
    resumeRunnerId: text("resume_runner_id"),
    /** Host workspace (path/branch/repo) reported by the runner once the run starts. */
    workspace: text("workspace", { mode: "json" }).$type<WorkspaceInfo>(),
    /** Task the run belongs to (its manager run or a child run the manager started). */
    taskId: text("task_id"),
    role: text("role").$type<"manager" | "worker" | "assistant">(),
    /** Assistant runs: the conversation they answer. Its owner is the only one who may see the run. */
    conversationId: text("conversation_id"),
    /** Task child runs: who answers interventions and permission requests ("Take over" sets `user`). */
    interventionHandler: text("intervention_handler").$type<"user" | "manager">(),
    /** Task child runs: workspace/push overrides sent with `job.assign`. */
    overrides: text("overrides", { mode: "json" }).$type<RunOverrides>(),
    /** Last commit the run pushed to its own branch (`run.pushed`); kept across retries, sent with `job.assign`. */
    pushedHead: text("pushed_head", { mode: "json" }).$type<PushedHead>(),
  },
  (t) => [
    index("runs_status_idx").on(t.status, t.createdAt),
    index("runs_flow_idx").on(t.flowId, t.createdAt),
    index("runs_task_idx").on(t.taskId, t.createdAt),
    index("runs_conversation_idx").on(t.conversationId, t.createdAt),
  ],
);

export const runSteps = sqliteTable(
  "run_steps",
  {
    runId: text("run_id").notNull(),
    stepId: text("step_id").notNull(),
    idx: integer("idx").notNull(),
    status: text("status").$type<StepStatus>().notNull(),
    output: text("output"),
    structured: text("structured", { mode: "json" }).$type<unknown>(),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
  },
  (t) => [primaryKey({ columns: [t.runId, t.stepId] })],
);

export const runEvents = sqliteTable(
  "run_events",
  {
    runId: text("run_id").notNull(),
    seq: integer("seq").notNull(),
    ts: integer("ts").notNull(),
    stepId: text("step_id"),
    type: text("type").notNull(),
    payload: text("payload", { mode: "json" }).$type<unknown>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.seq] })],
);

export const findings = sqliteTable(
  "findings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    runId: text("run_id").notNull(),
    stepId: text("step_id").notNull(),
    file: text("file").notNull(),
    line: integer("line").notNull(),
    endLine: integer("end_line"),
    severity: text("severity").$type<"error" | "warning" | "info">().notNull(),
    message: text("message").notNull(),
    ruleId: text("rule_id"),
  },
  (t) => [index("findings_run_idx").on(t.runId)],
);

export const runners = sqliteTable("runners", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  tokenHash: text("token_hash").notNull().unique(),
  ownerUserId: text("owner_user_id"),
  labels: text("labels", { mode: "json" }).$type<string[]>().notNull(),
  capabilities: text("capabilities", { mode: "json" }).$type<RunnerCapabilities>(),
  lastSeenAt: integer("last_seen_at"),
});

export const users = sqliteTable("users", {
  /** GitHub user id (decimal string). */
  id: text("id").primaryKey(),
  login: text("login").notNull().unique(),
  createdAt: integer("created_at").notNull(),
});

/** Personal access tokens for the `/mcp` endpoint (`auth/mcp-tokens.ts`); deleting the row revokes the token. */
export const mcpTokens = sqliteTable(
  "mcp_tokens",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    /** Owner; null for tokens created with `auth.mode === "none"`, which no other mode accepts. */
    userId: text("user_id"),
    /** sha256 of the token; the plaintext is never stored. */
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: integer("created_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    /** Null: never expires. */
    expiresAt: integer("expires_at"),
  },
  (t) => [index("mcp_tokens_user_idx").on(t.userId)],
);

export const webhookDeliveries = sqliteTable("webhook_deliveries", {
  /** `X-GitHub-Delivery`. */
  id: text("id").primaryKey(),
  receivedAt: integer("received_at").notNull(),
});

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  status: text("status").$type<TaskStatus>().notNull(),
  createdBy: text("created_by"),
  settings: text("settings", { mode: "json" }).$type<TaskSettings>().notNull(),
  /** Per repo: integration branch once created, final PR once opened. */
  integration: text("integration", { mode: "json" }).$type<TaskIntegration>().notNull(),
  /** Gitea scratch repository, once `create_scratch_repo` made it. */
  scratchRepo: text("scratch_repo", { mode: "json" }).$type<TaskScratchRepo>(),
  /** Gitea copies of the task's upstream repositories, by `copyKey`. */
  copies: text("copies", { mode: "json" }).$type<TaskCopies>().notNull().default({}),
  /** Highest `task_messages.seq` the manager consumed (`manager.consumed`); later user/event rows are its inbox. */
  inboxAckedSeq: integer("inbox_acked_seq").notNull().default(0),
  /** Current (or last) manager run. */
  managerRunId: text("manager_run_id"),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const taskMessages = sqliteTable(
  "task_messages",
  {
    taskId: text("task_id").notNull(),
    seq: integer("seq").notNull(),
    role: text("role").$type<"user" | "manager" | "event">().notNull(),
    text: text("text").notNull(),
    ts: integer("ts").notNull(),
    runId: text("run_id"),
    event: text("event").$type<TaskEventKind>(),
    choices: text("choices", { mode: "json" }).$type<InterventionChoice[]>(),
    choice: text("choice"),
    answerTo: integer("answer_to"),
  },
  (t) => [primaryKey({ columns: [t.taskId, t.seq] })],
);

/**
 * Matrix room bound to a task; a task may have several rooms. Indexed by task because every manager
 * reply goes to all rooms of its task.
 */
export const matrixRooms = sqliteTable(
  "matrix_rooms",
  {
    roomId: text("room_id").primaryKey(),
    taskId: text("task_id").notNull(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("matrix_rooms_task_idx").on(t.taskId)],
);

/** Matrix bridge key/value state; `sync_since` = last `/sync` `next_batch`. */
export const matrixState = sqliteTable("matrix_state", {
  key: text("key").primaryKey(),
  value: text("value").notNull(),
});

/** Chats with the assistant (`assistant/service.ts`). A user has one open conversation at most. */
export const assistantConversations = sqliteTable(
  "assistant_conversations",
  {
    id: text("id").primaryKey(),
    /** Owner; null: the one user of `auth.mode === "none"`. */
    userId: text("user_id"),
    /** The user's choice; null: `DEFAULT_MODEL`. A new conversation takes it over from the last one. */
    model: text("model"),
    /** Highest `assistant_messages.seq` the assistant consumed; later user/event rows are its inbox. */
    inboxAckedSeq: integer("inbox_acked_seq").notNull().default(0),
    /** `user` rows up to here need no answer: the user stopped it. Unread ones are only context. `event` rows still do. */
    stoppedSeq: integer("stopped_seq").notNull().default(0),
    /**
     * The last stop sent to the runner of the live run, repeated on its `replayed`; `ackedSeq`: `inboxAckedSeq` then,
     * `briefedSeq`: `stoppedSeq` when the run was assigned. The run's brief has the rows stopped up to there, not later ones.
     */
    sentStop: text("sent_stop", { mode: "json" }).$type<{ stopId: string; ackedSeq: number; briefedSeq: number }>(),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** Set by "New chat"; the conversation is read-only from then on. */
    endedAt: integer("ended_at"),
  },
  (t) => [
    index("assistant_conversations_user_idx").on(t.userId, t.createdAt),
    // SQLite treats nulls as distinct; `quote` gives the null user a value (and no user id the same one).
    uniqueIndex("assistant_conversations_open_idx").on(sql`quote(${t.userId})`).where(sql`${t.endedAt} is null`),
  ],
);

export const assistantMessages = sqliteTable(
  "assistant_messages",
  {
    conversationId: text("conversation_id").notNull(),
    seq: integer("seq").notNull(),
    role: text("role").$type<AssistantMessage["role"]>().notNull(),
    text: text("text").notNull(),
    ts: integer("ts").notNull(),
    /** User messages: where they were written, and the page the user was on. */
    channel: text("channel").$type<AssistantChannel>(),
    page: text("page"),
    /** User messages: the user stopped it before its answer was done. Kept, as `stopped_seq` also covers answered ones. */
    stopped: integer("stopped", { mode: "boolean" }).notNull().default(false),
    actionId: text("action_id"),
  },
  (t) => [primaryKey({ columns: [t.conversationId, t.seq] })],
);

/** Tool calls of the assistant that wait for the user's confirmation, and how they ended. */
export const assistantActions = sqliteTable(
  "assistant_actions",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    tool: text("tool").notNull(),
    /** The exact arguments the server runs on confirmation. */
    args: text("args", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    summary: text("summary").notNull(),
    /** The state `summary` is based on, as a fingerprint or as JSON (`basisHolds`); null when the tool has none. */
    basis: text("basis"),
    status: text("status").$type<AssistantActionStatus>().notNull(),
    result: text("result"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
    decidedAt: integer("decided_at"),
    finishedAt: integer("finished_at"),
  },
  (t) => [index("assistant_actions_conversation_idx").on(t.conversationId, t.createdAt), index("assistant_actions_status_idx").on(t.status, t.expiresAt)],
);
