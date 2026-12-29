import { CreateTaskBody, PostTaskMessageBody, type TaskMessage, type TaskRow, UpdateTaskBody } from "@orch/protocol";
import { z } from "zod";
import { taskHandoff } from "../handoff";
import { openQuestion } from "../tasks";
import { precheckTaskGuidance, prepareTaskGuidance } from "../task-guidance";
import { RESULT_MAX } from "./bounded";
import { patchDocument, show, SOURCES, taskDocument } from "./documents";
import { runSummary } from "./run-tools";
import { AFTER_TEXT, defineTool, page, ROW_ROOM, rowsAfter, unwrap, UserToolError } from "./tool";

const TaskId = z.string().min(1).describe("Task id");
const Upstream = z.string().min(1).describe('GitHub repository the task works on through a copy, "owner/name" (upstream in the task\'s settings)');

/** Shares of a `get_task` result; what is left is for the fields around them. */
const TASK_ROOM = 16_000;
const QUESTION_ROOM = 8_000;
const MESSAGES_ROOM = 22_000;
/** Room for the text around a patch. */
const PATCH_FRAME = 1_000;

const showTask = (task: TaskRow, room = ROW_ROOM) => show(task, SOURCES.task(task.id), room);
const showMessage = (m: TaskMessage, room = ROW_ROOM) => show(m, SOURCES.taskMessage(m.taskId, m.seq), room);

export const TASK_TOOLS = [
  defineTool({
    name: "list_tasks",
    description: "List tasks, last updated first. When more is true, repeat the call with the same filter and the fields of next.",
    readOnly: true,
    webMethods: ["listTasks"],
    args: z.object({
      archived: z.boolean().default(false).describe("Include archived tasks"),
      after: z.string().optional().describe(AFTER_TEXT),
    }),
    run: ({ deps }, { archived, after }) => {
      const { items, ...rest } = page(rowsAfter(deps.tasks.list(archived), after), (t) => showTask(t), (t) => ({ after: t.id }));
      return { tasks: items, ...rest };
    },
  }),
  defineTool({
    name: "get_task",
    description:
      "Get one task: its state and settings, the manager's open question (answer it with post_task_message: choice and answerTo = its seq, or text), and the latest messages of its chat, oldest first. earlierMessages says whether the chat has older ones: list_task_messages has all, list_task_runs the runs.",
    readOnly: true,
    webMethods: ["getTask"],
    args: z.object({ taskId: TaskId }),
    run: (ctx, { taskId }) => {
      const task = taskDocument(ctx, taskId);
      const messages = ctx.deps.tasks.messages(taskId);
      const question = openQuestion(messages);
      const latest = page(messages.toReversed(), (m) => showMessage(m), () => ({}), false, MESSAGES_ROOM);
      return {
        task: showTask(task, TASK_ROOM),
        openQuestion: question ? showMessage(question, QUESTION_ROOM) : null,
        latestMessages: latest.items.reverse(),
        earlierMessages: latest.more,
      };
    },
  }),
  defineTool({
    name: "create_task",
    description:
      "Create a task: a chat with a manager agent that plans the work and starts runs for it. The manager starts on the first message. To use a model profile, put the fields of its taskModels (list_model_profiles; create_task attaches your current global model guidance) into settings.",
    webMethods: ["createTask"],
    complete: ["settings"],
    precheck: (ctx, raw) => precheckTaskGuidance(ctx.deps, ctx.user?.id ?? null, raw),
    args: CreateTaskBody,
    run: ({ deps, user }, body) => {
      const owner = user?.id ?? null;
      const prepared = prepareTaskGuidance(deps, owner, body);
      if (prepared.error) throw new UserToolError(prepared.error);
      return showTask(deps.tasks.create(prepared.body, owner));
    },
  }),
  defineTool({
    name: "update_task",
    description:
      "Rename a task, replace its settings, change only its models, or set its status. settings replaces all settings: start from those get_task returns, with every cut text read in full. models switches the model profile: pass taskModels of list_model_profiles (the current global model guidance is attached automatically); a live manager switches now (or at its next agent turn when its harness must restart), while child runs already started keep their models.",
    // Archiving a task or marking it done stops its manager.
    destructive: true,
    webMethods: ["updateTask"],
    complete: ["settings", "models"],
    precheck: (ctx, raw) => {
      const taskId = raw !== null && typeof raw === "object" && "taskId" in raw ? raw.taskId : undefined;
      const existing = typeof taskId === "string" ? ctx.deps.tasks.get(taskId) : undefined;
      return precheckTaskGuidance(ctx.deps, ctx.user?.id ?? null, raw, existing?.settings);
    },
    args: UpdateTaskBody.extend({ taskId: TaskId }),
    run: async ({ deps, user }, { taskId, ...body }) => {
      const existing = deps.tasks.get(taskId);
      const prepared = prepareTaskGuidance(deps, user?.id ?? null, body, existing?.settings);
      if (existing && prepared.error) throw new UserToolError(prepared.error);
      return showTask(unwrap(await deps.tasks.updateTask(taskId, prepared.body)).task);
    },
  }),
  defineTool({
    name: "post_task_message",
    description:
      "Send the manager of a task a message, or answer its open question by picking a choice. Reopens a finished task and restarts a manager that stopped.",
    webMethods: ["postTaskMessage"],
    args: PostTaskMessageBody.safeExtend({ taskId: TaskId }),
    run: ({ deps }, { taskId, ...body }) => showMessage(deps.tasks.postMessage(taskId, body)),
  }),
  defineTool({
    name: "list_task_messages",
    description:
      "Read the chat of a task in order: messages of the user and the manager, and events of its runs. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["getTaskMessages"],
    args: z.object({
      taskId: TaskId,
      afterSeq: z.number().int().min(0).default(0).describe("Only messages after this seq; from next of the previous page"),
    }),
    run: ({ deps }, { taskId, afterSeq }) => {
      if (!deps.tasks.get(taskId)) throw new UserToolError("Task not found");
      const { items, ...rest } = page(deps.tasks.messages(taskId, afterSeq), (m) => showMessage(m), (m) => ({ afterSeq: m.seq }));
      return { messages: items, ...rest };
    },
  }),
  defineTool({
    name: "list_task_runs",
    description:
      "List the runs of a task, newest first, those of its manager (role manager) included. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["getTaskRuns"],
    args: z.object({ taskId: TaskId, after: z.string().optional().describe(AFTER_TEXT) }),
    run: ({ deps }, { taskId, after }) => {
      if (!deps.tasks.get(taskId)) throw new UserToolError("Task not found");
      const { items, ...rest } = page(rowsAfter(deps.tasks.taskRuns(taskId), after), runSummary, (r) => ({ after: r.id }));
      return { runs: items, ...rest };
    },
  }),
  defineTool({
    name: "get_task_handoff",
    description:
      "Get what the user needs to open the upstream pull request for finished work on a copy: title, description, base commit, and names for the branch and the patch file. get_task_patch has the patch.",
    readOnly: true,
    webMethods: ["taskHandoff"],
    args: z.object({ taskId: TaskId, upstream: Upstream }),
    run: ({ deps }, { taskId, upstream }) => {
      const handoff = taskHandoff(deps, taskId, upstream);
      return show(handoff, SOURCES.handoff(taskId, handoff.upstream), RESULT_MAX);
    },
  }),
  defineTool({
    name: "get_task_patch",
    description:
      "Get the patch of finished work on a copy, as text. Only for patches that are valid UTF-8 and at most 200,000 bytes; the task page has the others.",
    readOnly: true,
    webMethods: ["taskPatch"],
    args: z.object({ taskId: TaskId, upstream: Upstream }),
    run: async (ctx, { taskId, upstream }) => {
      const { patch, patchFile, bytes } = await patchDocument(ctx, taskId, upstream);
      return { patchFile, bytes, patch: show(patch, SOURCES.patch(taskId, upstream), RESULT_MAX - PATCH_FRAME) };
    },
  }),
];
