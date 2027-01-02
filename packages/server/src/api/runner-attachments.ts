// A task's attachments for the runner holding one of its runs (issue #157): the runner fetches the list and then each
// file on demand, so no file contents ever travel in `job.assign`, an event or a prompt. The bytes are the task's, so
// the scope is the task of the run the authenticated runner holds right now: the task is derived from that run, never
// from the request, and an id the task did not claim is not found, whatever it is (staged, expired, another task's).
// Both routes take the runner token only, never a session cookie, and refuse a foreign `Origin` like the browser
// routes, so a website cannot make a logged-in browser's network fetch a file through the runner's credentials either.
import { type Context, Hono } from "hono";
import type { BunFile } from "bun";
import type { FileHandle } from "node:fs/promises";
import { AttachmentFileError } from "../attachments";
import type { AppDeps } from "../deps";
import { liftIdleTimeout } from "./util";
import { originAllowed } from "../ws/browser";
import { authenticateRunner } from "../ws/runner";
import { ACTIVE_STATUSES } from "../scheduler";

/** What a run's holder learns about an attachment: the id to fetch it by, the name as sent, and the size. */
export interface RunnerAttachment {
  id: string;
  name: string;
  size: number;
}

const NOT_FOUND = { error: "Not found" } as const;

/**
 * The task whose files the authenticated runner may read for this request: the task of run `runId` when the runner
 * holds it live (`runs.runnerId` is this runner and the status is one of `ACTIVE_STATUSES`, the runs the scheduler
 * counts against a runner's slots), it is a manager or worker of that task, and it is an owner-trust run. Everything
 * else is not found: a run another runner holds (also after a reassignment), a run that is queued, awaiting
 * approval, terminal or not yet assigned, a run outside any task, an untrusted run, an unknown id. `awaiting_input`
 * is held: a worker may read its files while it waits for an answer. Read from the database on every request, so a
 * run that ended, was reassigned or retried a moment ago is refused.
 */
function heldTaskId(deps: AppDeps, runnerId: string, runId: string): string | null {
  const run = deps.runs.get(runId);
  if (!run || run.runnerId !== runnerId || !(ACTIVE_STATUSES as readonly string[]).includes(run.status)) return null;
  if (run.trust !== "owner" || run.taskId === null) return null;
  // Defense in depth: an anomalous owner row with a taskId but no valid task role gets no files either.
  if (run.role !== "manager" && run.role !== "worker") return null;
  return run.taskId;
}

export function runnerAttachmentRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  const refused = (c: Context): Response | null => {
    if (!originAllowed(deps, c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    return null;
  };

  /** `GET /`: the task's attachments in staging order; id, name and size only. */
  app.get("/:runId/attachments", (c) => {
    const denial = refused(c);
    if (denial) return denial;
    // The token is looked up by its hash and never logged; a missing, malformed or unknown one is the same
    // refusal, so nothing learns which tokens exist.
    const runnerId = authenticateRunner(deps, c.req.header("authorization"));
    const taskId = runnerId === null ? null : heldTaskId(deps, runnerId, c.req.param("runId")!);
    if (taskId === null) return c.json(NOT_FOUND, 404);
    const attachments: RunnerAttachment[] = deps.attachments.forTask(taskId).map((row) => ({ id: row.id, name: row.name, size: row.size }));
    return c.json({ attachments });
  });

  /**
   * `GET /:runId/attachments/:attachmentId`: the original bytes, `application/octet-stream`, with their exact length.
   * The body is the verified descriptor as `/dev/fd/<fd>` (`AttachmentService.fileOf`), which Bun streams from disk
   * with backpressure and sends with its exact size as `Content-Length`, also for an empty file.
   * `Cache-Control: no-store` keeps a shared cache from holding a task's file. A file that is gone, replaced, or not
   * the recorded size when it is checked (`fileOf` reads the size twice) is not served; the one limit of that check,
   * a write into the file in place after the second read, is documented at `fileOf`.
   *
   * A request with a `Range` header is refused (`416`) before anything is read: Bun.serve answers a range itself,
   * with a `206` and a part of the body, for a `Bun.file` response, and it reads the header off the wire, so neither
   * `Accept-Ranges: none` nor a rewritten request stops it. Refusing is the one way to keep a client from getting a
   * part of a file instead of the whole of it.
   *
   * A reader that pauses mid-body longer than Bun's idle window (10 s) keeps its download and gets the whole file:
   * the request's idle timeout is lifted below, one event-loop turn after the response was returned. Bun.serve gives
   * no signal when a `Bun.file` body has been sent (checked on Bun 1.4.4), and closing the verified descriptor before
   * Bun has opened its own cuts the request short (`ENOENT` on `/dev/fd/<fd>`); Bun opens it when it starts sending,
   * which was after the handler returned and before the next turn in every probe on Bun 1.4.4, with 30 downloads at
   * once as well. So both happen on that turn: the descriptor is closed, which is what keeps a finished download from
   * holding one, and the idle timeout is lifted, which Bun honours for a `Bun.file` body only once the response is on
   * its way (called before the handler returns, Bun resets an idle reader anyway; checked the same way). A body that
   * kept an exact length on its own and survived an idle reader without this does not exist on Bun 1.4.4: a stream
   * goes out `Transfer-Encoding: chunked` whatever `Content-Length` it is given.
   */
  app.get("/:runId/attachments/:attachmentId", async (c) => {
    const denial = refused(c);
    if (denial) return denial;
    if (c.req.header("range") !== undefined) return c.body(null, 416);
    const runnerId = authenticateRunner(deps, c.req.header("authorization"));
    const runId = c.req.param("runId")!;
    const taskId = runnerId === null ? null : heldTaskId(deps, runnerId, runId);
    if (taskId === null) return c.json(NOT_FOUND, 404);
    // Membership is proven for this task before the id is used: `pathOf` is called for this row's id only.
    const row = deps.attachments.inTask(taskId, c.req.param("attachmentId")!);
    if (!row) return c.json(NOT_FOUND, 404);
    let handle: FileHandle;
    let file: BunFile;
    try {
      ({ file, handle } = await deps.attachments.fileOf(row));
    } catch (err) {
      if (err instanceof AttachmentFileError) {
        console.warn(`[attachments] run ${runId}: ${err.message}`);
        return c.json({ error: "Attachment not available" }, 500);
      }
      throw err;
    }
    // The handle is held until Bun has opened its own descriptor and is closed then (see `fileOf`); a client that
    // goes away before that only makes Bun fail its own send, which closes Bun's descriptor as well.
    setTimeout(() => {
      void handle.close().catch(() => {});
      liftIdleTimeout(c);
    }, 0);
    return new Response(file, {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": "attachment",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      },
    });
  });

  return app;
}
