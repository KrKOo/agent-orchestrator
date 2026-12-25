import { z } from "zod";
import { BranchName, HarnessModels, InterventionAction, InterventionChoice } from "./flow";

/** `awaiting_input`: an intervention step is paused for the user (the runner still holds the run). */
export const RUN_STATUSES = ["queued", "awaiting_approval", "assigned", "running", "awaiting_input", "succeeded", "failed", "cancelled"] as const;
export const RunStatus = z.enum(RUN_STATUSES);
export type RunStatus = z.infer<typeof RunStatus>;
export const TERMINAL_STATUSES: readonly RunStatus[] = ["succeeded", "failed", "cancelled"];
/** Terminal statuses a run can be retried from (same run, from a step cursor). */
export const RETRYABLE_STATUSES: readonly RunStatus[] = ["failed", "cancelled"];
/** Max run name length (UTF-16 code units, as zod counts), for user-given and agent-generated names alike. */
export const RUN_NAME_MAX = 120;

/**
 * `skipped`: a step the run bypassed: a loop body step after a `value` stop ended the iteration, or a step
 * in the branch of a `condition` step that was not taken.
 */
export const StepStatus = z.enum(["pending", "running", "succeeded", "failed", "cancelled", "skipped"]);
export type StepStatus = z.infer<typeof StepStatus>;

export const Finding = z.object({
  file: z.string().min(1),
  line: z.number().int().min(1),
  endLine: z.number().int().min(1).optional(),
  severity: z.enum(["error", "warning", "info"]),
  message: z.string().max(2000),
  ruleId: z.string().max(100).optional(),
});
export type Finding = z.infer<typeof Finding>;

/** Full commit id (sha1 or sha256 object format). */
export const GitSha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);

/** What a run last pushed to its own branch. */
export const PushedHead = z.object({ branch: BranchName, sha: GitSha });
export type PushedHead = z.infer<typeof PushedHead>;

/** Raw ACP `SessionUpdate`; rendered by the UI as-is. */
export const SessionUpdate = z.looseObject({ sessionUpdate: z.string() });
export type SessionUpdate = { sessionUpdate: string; [k: string]: unknown };

export const SubagentBlock = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("thinking"), text: z.string() }),
  z.object({
    type: z.literal("toolCall"),
    id: z.string(),
    name: z.string(),
    intent: z.string().optional(),
    arguments: z.unknown(),
  }),
  /** `toolCallId`/`isError`: absent on events stored before they were tailed (pair those with calls by order). */
  z.object({ type: z.literal("toolResult"), text: z.string(), toolCallId: z.string().optional(), isError: z.boolean().optional() }),
]);
export type SubagentBlock = z.infer<typeof SubagentBlock>;

const PermissionOption = z.object({ optionId: z.string(), name: z.string(), kind: z.string() });

/** An agent session of the run that an intervention can chat with, and its latest result. */
export const InterventionSession = z.object({ id: z.string(), label: z.string(), output: z.string() });
export type InterventionSession = z.infer<typeof InterventionSession>;

/**
 * Longest text of one `step.input` field, in UTF-16 code units. With at most `STEP_INPUT_MAX_FIELDS` fields even
 * worst-case JSON escaping (6 bytes per unit) stays under the runner outbox's 1 MiB event cap, which would cut the
 * text without recording it.
 */
export const STEP_INPUT_MAX_CHARS = 50_000;
export const STEP_INPUT_MAX_FIELDS = 3;

/**
 * One text a step received, templates resolved:
 * - `prompt`: the whole message of an agent or slash step, with everything the runner adds around the flow's prompt.
 * - `args`: the arguments of a skill or command step, as `prompt` contains them; absent when the command has no
 *   `$ARGUMENTS` and so drops them.
 * - `command`: the script of a shell step.
 * - `message`: the message of a gate (intervention, `ask` loop) or a commit.
 * - `title`, `body`, `base`: of a pull request or comment.
 * - `branch`: the branch a push updates.
 * - `value`: the value a condition tested; empty when absent.
 */
export const StepInputField = z.object({
  name: z.enum(["prompt", "args", "command", "message", "title", "body", "base", "branch", "value"]),
  text: z.string().max(STEP_INPUT_MAX_CHARS),
  /** Length of the whole text; set only when `text` is its cut-off start. */
  fullLength: z.number().int().min(1).optional(),
});
export type StepInputField = z.infer<typeof StepInputField>;
export type StepInputName = StepInputField["name"];

/** The field for `text`, cut to `STEP_INPUT_MAX_CHARS` without splitting a surrogate pair. */
export function stepInputField(name: StepInputName, text: string): StepInputField {
  if (text.length <= STEP_INPUT_MAX_CHARS) return { name, text };
  const last = text.charCodeAt(STEP_INPUT_MAX_CHARS - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? STEP_INPUT_MAX_CHARS - 1 : STEP_INPUT_MAX_CHARS;
  return { name, text: text.slice(0, end), fullLength: text.length };
}

const base = {
  runId: z.string(),
  seq: z.number().int().min(1),
  ts: z.number(),
  stepId: z.string().optional(),
};

/** Ends a text that was cut to fit an event or a report, so readers know it is not complete. */
export const TRUNCATED_MARK = "\n… (truncated)";

export const RunEvent = z.discriminatedUnion("type", [
  z.object({
    ...base,
    type: z.literal("run.status"),
    payload: z.object({
      status: RunStatus,
      error: z.string().optional(),
      /** Set on `running`: host workspace (worktree or direct path), orchestrator branch, and origin repo if any. */
      workspace: z.object({ path: z.string(), branch: z.string().optional(), repo: z.string().optional() }).optional(),
      /** Set on the server's retry `queued` event: steps from this one on were reset to pending. */
      resumeFromStepId: z.string().optional(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal("step.started"),
    /** `iteration`: pass of the innermost loop enclosing the step that has repeated; absent while none has. */
    payload: z.object({ iteration: z.number().int().min(2).optional() }),
  }),
  /**
   * What the running step was given in this pass, sent once its templates are resolved (after its `step.started`).
   * Absent when the step takes no text or a template failed to render. Only flow text and values: never the
   * sandbox environment, tokens or the MCP bearer.
   */
  z.object({
    ...base,
    type: z.literal("step.input"),
    payload: z.object({ fields: z.array(StepInputField).min(1).max(STEP_INPUT_MAX_FIELDS) }),
  }),
  z.object({
    ...base,
    type: z.literal("run.name"),
    payload: z.object({ name: z.string().min(1).max(RUN_NAME_MAX) }),
  }),
  /**
   * The run's harness models were switched while it runs (`PUT /api/runs/:id/models`), emitted by the runner
   * once it accepted them. `live`: in effect now; `restart`: the harness reloads (keeping its conversation)
   * before its next agent turn, so an agent turn already running finishes on the previous models.
   */
  z.object({
    ...base,
    type: z.literal("run.models"),
    payload: z.object({ models: HarnessModels, applied: z.enum(["live", "restart"]) }),
  }),
  /**
   * The run pushed its own branch (not a `pushBranch`/`forcePush` override). The server keeps the last one and sends
   * it back with a retry (`AssignedRun.pushedHead`), which may land on a runner that never saw the push.
   */
  z.object({ ...base, type: z.literal("run.pushed"), payload: PushedHead }),
  z.object({
    ...base,
    type: z.literal("step.finished"),
    payload: z.object({
      status: z.enum(["succeeded", "failed", "cancelled", "skipped"]),
      output: z.string().optional(),
      structured: z.unknown().optional(),
      error: z.string().optional(),
    }),
  }),
  /**
   * Loop step `stepId` jumps back to `toStepId`: body steps `stepIds` (from `toStepId` up to, not including,
   * the loop step) are pending again for iteration `iteration` of at most `maxIterations`.
   */
  z.object({
    ...base,
    type: z.literal("loop.repeat"),
    payload: z.object({
      toStepId: z.string(),
      iteration: z.number().int().min(2),
      maxIterations: z.number().int().min(1),
      stepIds: z.array(z.string()),
    }),
  }),
  z.object({ ...base, type: z.literal("acp.update"), payload: z.object({ update: SessionUpdate }) }),
  z.object({
    ...base,
    type: z.literal("acp.permission_request"),
    payload: z.object({ requestId: z.string(), toolCall: z.unknown(), options: z.array(PermissionOption) }),
  }),
  z.object({
    ...base,
    type: z.literal("acp.permission_resolved"),
    payload: z.object({ requestId: z.string(), optionId: z.string().nullable() }),
  }),
  z.object({
    ...base,
    type: z.literal("acp.elicitation_request"),
    payload: z.object({ requestId: z.string(), message: z.string(), requestedSchema: z.unknown() }),
  }),
  z.object({
    ...base,
    type: z.literal("acp.elicitation_resolved"),
    payload: z.object({ requestId: z.string(), action: z.enum(["accept", "decline", "cancel"]) }),
  }),
  z.object({
    ...base,
    type: z.literal("intervention.request"),
    payload: z.object({
      requestId: z.string(),
      message: z.string(),
      /** Sessions the user can chat with, in the order they were opened. */
      sessions: z.array(InterventionSession),
      /** Preselected session: the one the user last chatted with, else the previous step's. */
      session: z.string().optional(),
      /** Why the last chat turn failed. */
      error: z.string().optional(),
      /** Set on `ask` loop gates that can still repeat: `iteration` is the one a repeat starts. */
      repeat: z.object({ toStepId: z.string(), iteration: z.number().int().min(2), maxIterations: z.number().int().min(1) }).optional(),
      /** Set on interventions with choices: `continue` must carry one of these ids as `choice`. */
      choices: z.array(InterventionChoice).optional(),
    }),
  }),
  z.object({
    ...base,
    type: z.literal("intervention.resolved"),
    /** `choice`: the id picked on a gate with choices. */
    payload: z.object({ requestId: z.string(), action: InterventionAction, choice: z.string().optional() }),
  }),
  z.object({
    ...base,
    type: z.literal("sandbox.log"),
    payload: z.object({ stream: z.enum(["stdout", "stderr"]), text: z.string() }),
  }),
  z.object({ ...base, type: z.literal("finding"), payload: Finding }),
  z.object({
    ...base,
    type: z.literal("subagent.started"),
    payload: z.object({ agentId: z.string(), agent: z.string(), task: z.string(), model: z.string().nullable() }),
  }),
  z.object({
    ...base,
    type: z.literal("subagent.message"),
    payload: z.object({
      agentId: z.string(),
      role: z.enum(["user", "assistant", "toolResult"]),
      blocks: z.array(SubagentBlock),
    }),
  }),
  /**
   * Manager and assistant runs: the agent's reply text of one finished turn; projected into the task chat
   * (`role: "manager"`) or the assistant's conversation. Stored events carry the name, so both roles keep it.
   */
  z.object({ ...base, type: z.literal("manager.reply"), payload: z.object({ text: z.string() }) }),
  /** Manager and assistant runs: inbox items up to message `upToSeq` went into a turn; the server stops re-sending them. */
  z.object({ ...base, type: z.literal("manager.consumed"), payload: z.object({ upToSeq: z.number().int().min(0) }) }),
]);
export type RunEvent = z.infer<typeof RunEvent>;
export type RunEventType = RunEvent["type"];
export type RunEventOf<T extends RunEventType> = Extract<RunEvent, { type: T }>;
/** Event before the outbox assigns `seq`. */
export type RunEventDraft = RunEvent extends infer E ? (E extends RunEvent ? Omit<E, "seq"> : never) : never;
