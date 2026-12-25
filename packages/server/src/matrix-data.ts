// Loads what `matrix-view.ts` shows. The number of queries does not depend on the number of tasks or runs, and flow
// definitions stay in SQLite, which only hands out the names and steps needed.
import type { TaskRow } from "@orch/protocol";
import { and, asc, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { schema } from "./db";
import type { AppDeps } from "./deps";
import {
  activeRuns,
  DASHBOARD_RUNS_MAX,
  DASHBOARD_TASKS_MAX,
  type DashboardDetail,
  orderTasks,
  type RunOverview,
  type RunState,
  type TaskOverview,
  taskSelector,
} from "./matrix-view";
import { isTerminal } from "./runs";
import { OPEN_TASK_STATUSES, repoCopy } from "./tasks";

const { runs, runSteps, taskMessages, tasks } = schema;

type Deps = Pick<AppDeps, "db" | "manager">;
type TaskFields = Pick<TaskRow, "id" | "title" | "status" | "settings" | "copies" | "managerRunId" | "inboxAckedSeq">;

/** The runs and message cursors of each task by task id, manager runs apart from the workers. */
function taskStates(deps: Deps, tasks: readonly TaskFields[]) {
  const ids = tasks.map((t) => t.id);
  const rows = Map.groupBy(
    deps.db
      .select({
        id: runs.id,
        taskId: runs.taskId,
        role: runs.role,
        status: runs.status,
        handler: runs.interventionHandler,
        createdAt: runs.createdAt,
        finishedAt: runs.finishedAt,
      })
      .from(runs)
      .where(inArray(runs.taskId, ids))
      .orderBy(desc(runs.createdAt), desc(runs.id))
      .all(),
    (r) => r.taskId,
  );
  const seqs = new Map(
    deps.db
      .select({
        taskId: taskMessages.taskId,
        question: sql<number | null>`max(case when ${taskMessages.role} = 'manager' and ${taskMessages.choices} is not null and ${isNull(taskMessages.answerTo)} then ${taskMessages.seq} end)`,
        user: sql<number | null>`max(case when ${taskMessages.role} = 'user' then ${taskMessages.seq} end)`,
        inbox: sql<number | null>`max(case when ${taskMessages.role} <> 'manager' then ${taskMessages.seq} end)`,
      })
      .from(taskMessages)
      .where(inArray(taskMessages.taskId, ids))
      .groupBy(taskMessages.taskId)
      .all()
      .map((r) => [r.taskId, r] as const),
  );
  // A permission request or form leaves the run `running`; an intervention has a status of its own.
  const running = [...rows.values()].flat().filter((r) => r.role !== "manager" && r.status === "running");
  const asking = deps.manager.unansweredRequestsOf(running.map((r) => r.id));
  return new Map(
    tasks.map((task) => {
      const own = rows.get(task.id) ?? [];
      const seq = seqs.get(task.id);
      const managers = own.filter((r) => r.role === "manager");
      const busy = (seq?.inbox ?? 0) > task.inboxAckedSeq;
      const managed = hasManager(task, managers, busy);
      const workers = own
        .filter((r) => r.role !== "manager")
        .map(({ id, status, handler, createdAt, finishedAt }): RunState => {
          const requests = asking.get(id);
          // Only a user can approve a run or fill in a form.
          const forUser = status === "awaiting_approval" || requests?.some((r) => r.type === "acp.elicitation_request");
          const waits = forUser || status === "awaiting_input" || requests !== undefined;
          const waitsFor = !waits ? null : forUser || !managed ? "user" : (handler ?? task.settings.interventions);
          return { id, status, waitsFor, createdAt, finishedAt };
        });
      return [task.id, { workers, managers, busy, openQuestion: (seq?.question ?? 0) > (seq?.user ?? 0) }] as const;
    }),
  );
}

type ManagerRun = Pick<typeof runs.$inferSelect, "id" | "status">;

/**
 * Whether a manager is there to answer the task's runs, or will start without the user doing anything
 * (`TaskService.ensureManager`). Else what the runs ask is up to the user, whoever handles them. `managers`: newest first.
 */
function hasManager(task: TaskFields, managers: readonly ManagerRun[], busy: boolean): boolean {
  if (task.status === "done" || task.status === "archived") return false;
  if (managers.some((r) => !isTerminal(r.status))) return true;
  const last = managers[0]?.status;
  const stopped = task.status === "needs_input" && (last === "failed" || last === "cancelled");
  return busy && !stopped && unfinishedCopy(task) !== "failed";
}

/** The recorded manager run while it is live, else the newest live one, else the last one (`TaskService.liveManagerRun`). `managers`: newest first. */
function currentManager(task: TaskFields, managers: readonly ManagerRun[]): ManagerRun | undefined {
  const live = managers.filter((r) => !isTerminal(r.status));
  return live.find((r) => r.id === task.managerRunId) ?? live[0] ?? managers[0];
}

/** The first repository's copy while no manager can work on it (`waitsForCopy` in `tasks.ts`). */
function unfinishedCopy(task: TaskFields): TaskOverview["copy"] {
  const status = repoCopy(task, task.settings.repos[0]!)?.status;
  return status === undefined || status === "ready" ? null : status;
}

/** One overview per task, in the given order. */
export function taskOverviews(deps: Deps, tasks: readonly TaskFields[]): TaskOverview[] {
  if (tasks.length === 0) return [];
  const states = taskStates(deps, tasks);
  return tasks.map((t) => {
    const { workers, managers, busy, openQuestion } = states.get(t.id)!;
    return {
      id: t.id,
      title: t.title,
      status: t.status,
      openQuestion,
      manager: { status: currentManager(t, managers)?.status ?? null, busy },
      copy: unfinishedCopy(t),
      runs: workers,
    };
  });
}

/** The states of the task's worker runs. */
export function taskRunStates(deps: Deps, task: TaskFields): RunState[] {
  return taskStates(deps, [task]).get(task.id)!.workers;
}

/** The overviews of `states`, in the given order. */
export function runOverviews(deps: Deps, states: readonly RunState[]): RunOverview[] {
  if (states.length === 0) return [];
  const ids = states.map((r) => r.id);
  const rows = new Map(
    deps.db
      .select({
        id: runs.id,
        name: runs.name,
        flowName: sql<string>`json_extract(${runs.definition}, '$.name')`,
        total: sql<number>`json_array_length(${runs.definition}, '$.steps')`,
        error: runs.error,
        startedAt: runs.startedAt,
        resumeFrom: runs.resumeFrom,
      })
      .from(runs)
      .where(inArray(runs.id, ids))
      .all()
      .map((r) => [r.id, r] as const),
  );
  const field = (name: "name" | "kind") => sql<string | null>`json_extract(${runs.definition}, '$.steps[' || ${runSteps.idx} || '].' || ${name})`;
  const steps = Map.groupBy(
    deps.db
      .select({
        runId: runSteps.runId,
        id: runSteps.stepId,
        idx: runSteps.idx,
        status: runSteps.status,
        name: field("name"),
        // A pull request step's output is the pull request's URL.
        url: sql<string | null>`case when ${field("kind")} in ('github_pr', 'gitea_pr') then ${runSteps.output} end`,
      })
      .from(runSteps)
      .innerJoin(runs, eq(runs.id, runSteps.runId))
      // -1: a step the definition does not have.
      .where(and(inArray(runSteps.runId, ids), gte(runSteps.idx, 0)))
      .orderBy(asc(runSteps.idx))
      .all(),
    (s) => s.runId,
  );
  return states.flatMap((state) => {
    const row = rows.get(state.id);
    if (!row) return [];
    const own = steps.get(state.id) ?? [];
    const at = isTerminal(state.status) ? state.status : "running";
    const step = at === "succeeded" ? undefined : own.findLast((s) => s.status === at);
    return {
      ...state,
      name: row.name ?? row.flowName,
      startedAt: row.startedAt,
      retried: row.resumeFrom !== null,
      error: row.error,
      step: step ? { id: step.id, name: step.name ?? step.id, position: step.idx + 1, total: row.total } : null,
      pullRequests: own.flatMap((s) => (s.url !== null && /^https?:\/\/\S+$/.test(s.url.trim()) ? [s.url.trim()] : [])),
    };
  });
}

/** What `dashboardView` shows: all open tasks, those needing the user first, and the details of the first ones. */
export function dashboardData(deps: Deps): { tasks: TaskOverview[]; details: DashboardDetail[] } {
  const open = deps.db
    .select({
      id: tasks.id,
      title: tasks.title,
      status: tasks.status,
      settings: tasks.settings,
      copies: tasks.copies,
      managerRunId: tasks.managerRunId,
      inboxAckedSeq: tasks.inboxAckedSeq,
    })
    .from(tasks)
    .where(inArray(tasks.status, [...OPEN_TASK_STATUSES]))
    // Not by `updatedAt`, as `!tasks` does: every chat message would then move tasks around in the message.
    .orderBy(desc(tasks.createdAt), desc(tasks.id))
    .all();
  const ordered = orderTasks(taskOverviews(deps, open));
  const shown = ordered.slice(0, DASHBOARD_TASKS_MAX).map((t) => ({ id: t.id, runs: activeRuns(t).slice(0, DASHBOARD_RUNS_MAX) }));
  const overviews = new Map(runOverviews(deps, shown.flatMap((t) => t.runs)).map((r) => [r.id, r] as const));
  // Closed tasks too: commands take the start of any task's id.
  const ids = deps.db.select({ id: tasks.id }).from(tasks).all().map((t) => t.id);
  return {
    tasks: ordered,
    details: shown.map((t) => ({ selector: taskSelector(t.id, ids), runs: t.runs.flatMap((r) => overviews.get(r.id) ?? []) })),
  };
}
