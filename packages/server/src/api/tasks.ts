// Tasks REST (`/api/tasks`): list/create tasks, read/update one, the chat log and its runs.
// Validation happens in `tasks.ts` (`TaskService`), so the routes stay thin.
import { CreateTaskBody, PostTaskMessageBody, UpdateTaskBody } from "@orch/protocol";
import { Hono } from "hono";
import type { AppDeps } from "../deps";
import { HandoffError, handoffPatch, taskHandoff } from "../handoff";
import { TaskError } from "../tasks";
import { originAllowed } from "../ws/browser";
import { accountMatches, issueMessages, liftIdleTimeout, readJson } from "./util";

export function taskRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  /** All tasks, newest `updatedAt` first; `?archived=1` includes archived ones. */
  app.get("/", (c) => c.json(deps.tasks.list(c.req.query("archived") === "1")));

  app.post("/", async (c) => {
    const userId = c.get("user")?.id ?? null;
    // Both before the body is read. The origin check holds even with auth off, where nothing else would stop another
    // site's page from posting a task; the account check guards a draft with uploads made under another account.
    if (!originAllowed(deps, c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    if (!accountMatches(c, userId)) return c.json({ error: "account mismatch" }, 403);
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = CreateTaskBody.safeParse(body.value);
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    try {
      return c.json(deps.tasks.create(parsed.data, userId), 201);
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      return c.json({ error: err.message }, 400);
    }
  });

  app.get("/:id", (c) => {
    const detail = deps.tasks.detail(c.req.param("id")!);
    return detail ? c.json(detail) : c.json({ error: "Task not found" }, 404);
  });

  app.patch("/:id", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = UpdateTaskBody.safeParse(body.value);
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    try {
      const task = deps.tasks.update(c.req.param("id")!, parsed.data);
      return task ? c.json(task) : c.json({ error: "Task not found" }, 404);
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      return c.json({ error: err.message }, 400);
    }
  });

  /** The chat log with `seq > afterSeq`, ascending. */
  app.get("/:id/messages", (c) => {
    const id = c.req.param("id")!;
    if (!deps.tasks.get(id)) return c.json({ error: "Task not found" }, 404);
    const afterSeq = Math.max(0, Number(c.req.query("afterSeq") ?? 0) || 0);
    return c.json(deps.tasks.messages(id, afterSeq));
  });

  app.post("/:id/messages", async (c) => {
    const id = c.req.param("id")!;
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = PostTaskMessageBody.safeParse(body.value);
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    try {
      return c.json(deps.tasks.postMessage(id, parsed.data), 201);
    } catch (err) {
      if (!(err instanceof TaskError)) throw err;
      if (err.code === "not_found") return c.json({ error: err.message }, 404);
      return c.json({ error: err.message }, err.code === "archived" ? 409 : 400);
    }
  });

  /** `TaskHandoff` of the finished work on the copy of `?upstream=owner/name`. */
  app.get("/:id/handoff", (c) => {
    try {
      return c.json(taskHandoff(deps, c.req.param("id")!, c.req.query("upstream")));
    } catch (err) {
      if (!(err instanceof HandoffError)) throw err;
      return c.json({ error: err.message }, err.status);
    }
  });

  /** The patch of the same work, as a file. */
  app.get("/:id/handoff/patch", async (c) => {
    // Gitea may need minutes.
    liftIdleTimeout(c);
    try {
      const { patch, patchFile } = await handoffPatch(deps, c.req.param("id")!, c.req.query("upstream"));
      return c.body(patch, 200, {
        "Content-Type": "text/x-patch",
        "Content-Disposition": `attachment; filename="${patchFile}"`,
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
      });
    } catch (err) {
      if (!(err instanceof HandoffError)) throw err;
      return c.json({ error: err.message }, err.status);
    }
  });

  app.get("/:id/runs", (c) => {
    const id = c.req.param("id")!;
    if (!deps.tasks.get(id)) return c.json({ error: "Task not found" }, 404);
    return c.json(deps.tasks.taskRuns(id));
  });

  return app;
}
