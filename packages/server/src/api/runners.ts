// Thin REST handlers over `runner-ops.ts`.
import { Hono } from "hono";
import type { AppDeps } from "../deps";
import { buildCatalog, CreateRunnerBody, deleteRunner, listRunnerDirectory, listRunners, registerRunner } from "../runner-ops";
import { issueMessages, opError, readJson } from "./util";

export { FS_LIST_TIMEOUT_MS, registerRunner } from "../runner-ops";

export function runnerRoutes(deps: AppDeps): { runners: Hono; catalog: Hono } {
  const app = new Hono();

  app.get("/", (c) => c.json(listRunners(deps)));

  app.post("/", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = CreateRunnerBody.safeParse(body.value);
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    return c.json(registerRunner(deps.db, { ...parsed.data, ownerUserId: c.get("user")?.id ?? null }), 201);
  });

  app.delete("/:id", (c) => {
    const out = deleteRunner(deps, c.req.param("id"));
    return out.ok ? c.body(null, 204) : opError(c, out);
  });

  app.get("/:id/fs", async (c) => {
    const out = await listRunnerDirectory(deps, c.req.param("id"), c.req.query("path") ?? "");
    return out.ok ? c.json(out.listing) : opError(c, out);
  });

  const catalog = new Hono();
  catalog.get("/", (c) => c.json(buildCatalog(listRunners(deps))));

  return { runners: app, catalog };
}
