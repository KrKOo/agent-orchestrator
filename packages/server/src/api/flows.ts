// Thin REST handlers over `flow-ops.ts`.
import { Hono } from "hono";
import type { AppDeps } from "../deps";
import { createFlow, deleteFlow, getFlow, listFlows, promoteFlow, storedFlow, updateFlow } from "../flow-ops";
import { opError, readJson } from "./util";

export function flowRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  app.get("/", (c) => c.json(listFlows(deps)));

  app.post("/", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const out = createFlow(deps, body.value);
    return out.ok ? c.json(out.flow, 201) : opError(c, out);
  });

  app.get("/:id", (c) => {
    const out = getFlow(deps, c.req.param("id"));
    return out.ok ? c.json(out.flow) : opError(c, out);
  });

  app.put("/:id", async (c) => {
    const id = c.req.param("id");
    // A flow that cannot be changed is reported before a malformed body.
    const existing = storedFlow(deps, id, "changed");
    if (!existing.ok) return opError(c, existing);
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const out = updateFlow(deps, id, body.value);
    return out.ok ? c.json(out.flow) : opError(c, out);
  });

  app.delete("/:id", (c) => {
    const out = deleteFlow(deps, c.req.param("id"));
    return out.ok ? c.body(null, 204) : opError(c, out);
  });

  app.post("/:id/promote", (c) => {
    const out = promoteFlow(deps, c.req.param("id"));
    return out.ok ? c.json(out.flow) : opError(c, out);
  });

  return app;
}
