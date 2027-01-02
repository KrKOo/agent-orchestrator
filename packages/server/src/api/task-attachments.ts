// Staging files for a task that does not exist yet (issue #157): `POST /api/task-attachments` streams the body to disk
// and answers `{id, name, size}`; `POST /api/tasks` with `attachmentIds` makes them the task's (`TaskService.create`).
// There is no download here: a task's files are handed to its runs by a later slice, never served publicly.
import { type Context, Hono } from "hono";
import { AttachmentError, parseAttachmentName } from "../attachments";
import type { AppDeps } from "../deps";
import { originAllowed } from "../ws/browser";
import { accountMatches, liftIdleTimeout } from "./util";

/**
 * Both methods refuse a foreign `Origin` in every auth mode (with auth off, that is all that keeps a website in the
 * user's browser out) and an `X-Orch-Account` that does not name the session's account (`none` with auth off), before
 * anything is written. Null when the request may go on.
 */
function refusal(deps: AppDeps, c: Context, ownerUserId: string | null): Response | null {
  if (!originAllowed(deps, c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
  if (!accountMatches(c, ownerUserId)) return c.json({ error: "account mismatch" }, 403);
  return null;
}

export function taskAttachmentRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  /** `POST /`: the raw `application/octet-stream` body is the file; its name is the `Content-Disposition` file name. */
  app.post("/", async (c) => {
    const ownerUserId = c.get("user")?.id ?? null;
    const denial = refusal(deps, c, ownerUserId);
    if (denial) return denial;
    const name = parseAttachmentName(c.req.header("content-disposition"));
    if (name === null) {
      return c.json({ error: 'Content-Disposition must name the file (filename*=UTF-8\'\'… or an ASCII filename="…"): 1-255 characters, no path separator' }, 400);
    }
    const type = c.req.header("content-type");
    if (type !== undefined && type.split(";")[0]!.trim() !== "application/octet-stream") {
      return c.json({ error: "send the file as application/octet-stream" }, 415);
    }
    const declared = c.req.header("content-length");
    if (declared !== undefined && !/^\d+$/.test(declared)) return c.json({ error: "invalid Content-Length" }, 400);
    // An upload may take minutes; Bun.serve would close the request after 10 s.
    liftIdleTimeout(c);
    try {
      const staged = await deps.attachments.stage({
        stream: c.req.raw.body,
        name,
        ownerUserId,
        contentLength: declared === undefined ? null : Number(declared),
      });
      return c.json(staged, 201);
    } catch (err) {
      if (err instanceof AttachmentError) return c.json({ error: err.message }, err.status);
      throw err;
    }
  });

  /** `DELETE /:id`: a staged file of the caller's; anything else (unknown, another owner's, claimed) is not found. */
  app.delete("/:id", async (c) => {
    const ownerUserId = c.get("user")?.id ?? null;
    const denial = refusal(deps, c, ownerUserId);
    if (denial) return denial;
    if (!(await deps.attachments.remove(c.req.param("id")!, ownerUserId))) return c.json({ error: "Attachment not found" }, 404);
    return c.body(null, 204);
  });

  return app;
}
