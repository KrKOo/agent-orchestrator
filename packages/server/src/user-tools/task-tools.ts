import { CreateTaskBody, PostTaskMessageBody, type TaskMessage, type TaskRow, UpdateTaskBody } from "@orch/protocol";
import { z } from "zod";
import { taskHandoff } from "../handoff";
import { openQuestion, type SettingsEffects, TaskError } from "../tasks";
import { RESULT_MAX } from "./bounded";
import { patchDocument, show, SOURCES, taskDocument } from "./documents";
import { runSummary } from "./run-tools";
import { changes, describe, plainValue, target } from "./summary";
import { AFTER_TEXT, defineTool, page, ROW_ROOM, rowsAfter, UserToolError } from "./tool";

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

/** Lines for what new settings start; `reopens`: the call also sets the status `active`, whose own line has the manager. */
function settingsEffects({ copies, reactivates, manager }: SettingsEffects, reopens: boolean): string[] {
  return [
    ...copies.map((upstream) => `This starts copying ${plainValue(upstream)} to Gitea.`),
    ...(reactivates ? ["This makes the task active again (status: needs_input → active)."] : []),
    ...(manager === "now" && !reopens ? ["This starts the task's manager when messages wait for it."] : []),
    ...(manager === "copied" ? ["The task's manager waits until its first repository is copied, and then starts when messages wait for it."] : []),
  ];
}

export const TASK_TOOLS = [
  defineTool({
    name: "list_tasks",
    description: "List tasks, last updated first. When more is true, repeat the call with the same filter and the fields of next.",
    readOnly: true,
    webMethods: ["listTasks"],
    assistant: "auto",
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
    assistant: "auto",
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
    description: "Create a task: a chat with a manager agent that plans the work and starts runs for it. The manager starts on the first message.",
    webMethods: ["createTask"],
    complete: ["settings"],
    assistant: "auto",
    args: CreateTaskBody,
    confirmWhen: (_ctx, { settings }) => {
      const reasons = [
        ...(settings.autoMergeFinal ? ["its manager may merge into the default branch without asking (autoMergeFinal)"] : []),
        ...(settings.allowNetworkModes.includes("open") ? ["its runs may have open network access (allowNetworkModes)"] : []),
      ];
      return reasons.length === 0 ? null : reasons.join("; ");
    },
    summary: ({ deps }, body) => {
      deps.tasks.checkCreate(body);
      return [`Create task ${plainValue(body.title)}`, `First message: ${plainValue(body.message)}`, ...describe(body.settings)];
    },
    run: ({ deps, user }, body) => showTask(deps.tasks.create(body, user?.id ?? null)),
  }),
  defineTool({
    name: "update_task",
    description:
      "Rename a task, replace its settings, or set its status. settings replaces all settings: start from those get_task returns, with every cut text read in full.",
    // Archiving a task or marking it done stops its manager.
    destructive: true,
    webMethods: ["updateTask"],
    complete: ["settings"],
    assistant: "confirm",
    args: UpdateTaskBody.extend({ taskId: TaskId }),
    summary: ({ deps }, { taskId, ...body }) => {
      const { settings, title, status } = body;
      const task = deps.tasks.get(taskId);
      const started = deps.tasks.updateEffects(taskId, body);
      if (!task || !started) throw new UserToolError("Task not found");
      const effects = {
        active: ["This retries failed repository copies, and starts the task's manager when messages wait for it."],
        done: ["This stops the task's manager."],
        archived: ["This stops the task's manager."],
      };
      return [
        `Change task ${target(task.title, task.id)}`,
        ...(title === undefined ? [] : [`title: ${plainValue(task.title)} → ${plainValue(title)}`]),
        ...(status === undefined ? [] : [`status: ${task.status} → ${status}`]),
        ...(settings === undefined ? [] : changes(task.settings, settings)),
        ...(status === undefined ? [] : effects[status]),
        ...settingsEffects(started, status === "active"),
      ];
    },
    // Only what the call replaces and starts: a task's status and copies change by themselves, which matters to a card
    // only when its lines change with them.
    basis: ({ deps }, { taskId, ...body }) => {
      const { settings, title, status } = body;
      const task = deps.tasks.get(taskId);
      if (!task) return null;
      try {
        const started = deps.tasks.updateEffects(taskId, body);
        return [title === undefined ? null : task.title, status === undefined ? null : task.status, settings === undefined ? null : [task.settings, started]];
      } catch (err) {
        // Settings that were fine when the card was made, and are refused now (the server's Gitea changed).
        if (err instanceof TaskError) return null;
        throw err;
      }
    },
    run: ({ deps }, { taskId, ...body }) => {
      const task = deps.tasks.update(taskId, body);
      if (!task) throw new UserToolError("Task not found");
      return showTask(task);
    },
  }),
  defineTool({
    name: "post_task_message",
    description:
      "Send the manager of a task a message, or answer its open question by picking a choice. Reopens a finished task and restarts a manager that stopped.",
    webMethods: ["postTaskMessage"],
    assistant: "auto",
    args: PostTaskMessageBody.safeExtend({ taskId: TaskId }),
    run: ({ deps }, { taskId, ...body }) => showMessage(deps.tasks.postMessage(taskId, body)),
  }),
  defineTool({
    name: "list_task_messages",
    description:
      "Read the chat of a task in order: messages of the user and the manager, and events of its runs. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["getTaskMessages"],
    assistant: "auto",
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
    assistant: "auto",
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
    assistant: "auto",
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
    assistant: "auto",
    args: z.object({ taskId: TaskId, upstream: Upstream }),
    run: async (ctx, { taskId, upstream }) => {
      const { patch, patchFile, bytes } = await patchDocument(ctx, taskId, upstream);
      return { patchFile, bytes, patch: show(patch, SOURCES.patch(taskId, upstream), RESULT_MAX - PATCH_FRAME) };
    },
  }),
];
