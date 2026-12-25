// Reads of runs shared by the REST handlers, the run stream (`ws/browser.ts`) and the user tools.
import { type RunDetail, type RunEvent, type RunRow, RUNS_PAGE_SIZE, type RunsQuery } from "@orch/protocol";
import { and, asc, desc, eq, gt, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { schema } from "./db";
import type { AppDeps } from "./deps";
import { type Op, opFailure } from "./ops";
import { eventRow, findingRow, runRow, stepRow } from "./rows";

const { runs, runSteps, runEvents, findings } = schema;

/** Newest first, at most `limit` rows; `before` pages on the same `(createdAt, id)` order. */
export function listRuns(deps: Pick<AppDeps, "db">, query: RunsQuery, limit = RUNS_PAGE_SIZE): RunRow[] {
  const { flowId, status, before, q, taskId, handler } = query;
  // instr() rather than LIKE: the search text is matched literally, with no `%`/`_` escaping to get wrong.
  // Both sides go through SQLite's lower() (ASCII-only folding): lowercasing the needle in JS would fold
  // non-ASCII letters the column side keeps, so e.g. "Échec" could never match itself.
  const needle = q || undefined;
  return deps.db
    .select()
    .from(runs)
    .where(
      and(
        flowId ? eq(runs.flowId, flowId) : undefined,
        status ? inArray(runs.status, status) : undefined,
        before
          ? or(lt(runs.createdAt, before.createdAt), and(eq(runs.createdAt, before.createdAt), lt(runs.id, before.id)))
          : undefined,
        taskId ? eq(runs.taskId, taskId) : undefined,
        // `handler=user`: runs whose requests the user answers — runs outside a task, and task child
        // runs handed to the user ("Take over"); the manager's own runs are never handed back. Approval is
        // always the user's: the manager handles interventions and permission requests, never `awaiting_approval`.
        handler === "user"
          ? or(
              eq(runs.status, "awaiting_approval"),
              and(
                or(isNull(runs.interventionHandler), eq(runs.interventionHandler, "user")),
                sql`coalesce(${runs.role}, '') <> 'manager'`,
              ),
            )
          : undefined,
        handler === "manager" ? eq(runs.interventionHandler, "manager") : undefined,
        needle
          ? or(
              sql`instr(lower(${runs.id}), lower(${needle})) > 0`,
              sql`instr(lower(coalesce(${runs.name}, '')), lower(${needle})) > 0`,
            )
          : undefined,
      ),
    )
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(limit)
    .all()
    .map(runRow);
}

export function runDetail(deps: Pick<AppDeps, "db" | "runs">, id: string): Op<{ detail: RunDetail }> {
  const run = deps.runs.get(id);
  if (!run) return opFailure(404, "Run not found");
  return {
    ok: true,
    detail: {
      run: runRow(run),
      steps: deps.db.select().from(runSteps).where(eq(runSteps.runId, id)).orderBy(asc(runSteps.idx)).all().map(stepRow),
      findings: deps.db.select().from(findings).where(eq(findings.runId, id)).orderBy(asc(findings.id)).all().map(findingRow),
    },
  };
}

/** Persisted events of a run with `seq > afterSeq`, in order; the first `limit` of them when given. */
export function eventsAfter(deps: Pick<AppDeps, "db">, runId: string, afterSeq: number, limit?: number): RunEvent[] {
  const query = deps.db
    .select()
    .from(runEvents)
    .where(and(eq(runEvents.runId, runId), gt(runEvents.seq, afterSeq)))
    .orderBy(asc(runEvents.seq));
  return (limit === undefined ? query : query.limit(limit)).all().map(eventRow);
}

/** `eventsAfter` for a run that must exist. */
export function runEventsAfter(
  deps: Pick<AppDeps, "db" | "runs">,
  runId: string,
  afterSeq: number,
  limit?: number,
): Op<{ events: RunEvent[] }> {
  if (!deps.runs.get(runId)) return opFailure(404, "Run not found");
  return { ok: true, events: eventsAfter(deps, runId, afterSeq, limit) };
}
