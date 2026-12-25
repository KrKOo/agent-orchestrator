// Thin REST handlers over `run-ops.ts` and `run-queries.ts`: zod-parse the body, call the op, map its result to a
// response. The manager tools (`manager.tool` RPC) and the user tools call the same ops, so all paths validate identically.
import { RunsQuery, SetRunHandlerBody, SetRunModelsBody } from "@orch/protocol";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import type { AppDeps } from "../deps";
import { storedFlow } from "../flow-ops";
import type { Op } from "../ops";
import {
  approveRun,
  cancelRun,
  CreateRunBody,
  ElicitationBody,
  InterventionBody,
  PermissionBody,
  respondElicitation,
  respondIntervention,
  respondPermission,
  RetryBody,
  retryRun,
  setRunHandler,
  setRunModels,
  startUserRun,
} from "../run-ops";
import { listRuns, runDetail, runEventsAfter } from "../run-queries";
import { issueMessages, opError, readJson } from "./util";

/** Maps an op result to a Hono response; successes carry only `{ok: true}`. */
function opResponse(c: Context, op: Op): Response {
  return op.ok ? c.json({ ok: true }) : opError(c, op);
}

/** The request body parsed with `schema`; a malformed or invalid one yields a ready 400 response. */
async function parseBody<S extends z.ZodType>(
  c: Context,
  schema: S,
): Promise<{ ok: true; data: z.output<S> } | { ok: false; response: Response }> {
  const body = await readJson(c);
  if (!body.ok) return body;
  const parsed = schema.safeParse(body.value);
  if (parsed.success) return { ok: true, data: parsed.data };
  return { ok: false, response: c.json({ errors: issueMessages(parsed.error.issues) }, 400) };
}

export function runRoutes(deps: AppDeps): { flowRuns: Hono; runs: Hono } {
  const flowRuns = new Hono();
  flowRuns.post("/:id/runs", async (c) => {
    // A flow that cannot be started is reported before an invalid body.
    const found = storedFlow(deps, c.req.param("id"), "started");
    if (!found.ok) return opError(c, found);
    const body = await parseBody(c, CreateRunBody);
    if (!body.ok) return body.response;
    const out = await startUserRun(deps, found.flow, body.data, c.get("user"));
    return out.ok ? c.json(out.run, 201) : opError(c, out);
  });

  const app = new Hono();

  app.get("/", (c) => {
    const parsed = RunsQuery.safeParse(c.req.query());
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    return c.json(listRuns(deps, parsed.data));
  });

  // An assistant's run is its user's private chat: unknown to everyone else, and read-only here for its owner.
  app.use("/:id/*", async (c, next) => {
    const run = deps.runs.get(c.req.param("id"));
    if (run?.role !== "assistant") return next();
    if (!deps.assistant.ownsRun(run, c.get("user")?.id ?? null)) return c.json({ error: "Run not found" }, 404);
    // Hono answers HEAD with the GET handlers, but shows the real method here.
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return c.json({ error: "This run belongs to your assistant chat; use the chat to control it" }, 409);
    return next();
  });

  app.get("/:id", (c) => {
    const out = runDetail(deps, c.req.param("id"), { assistant: true });
    return out.ok ? c.json(out.detail) : opError(c, out);
  });

  app.get("/:id/events", (c) => {
    const afterSeq = Math.max(0, Number(c.req.query("afterSeq") ?? 0) || 0);
    const out = runEventsAfter(deps, c.req.param("id"), afterSeq, undefined, { assistant: true });
    return out.ok ? c.json(out.events) : opError(c, out);
  });

  app.post("/:id/cancel", (c) => opResponse(c, cancelRun(deps, c.req.param("id"))));

  app.post("/:id/retry", async (c) => {
    const body = await parseBody(c, RetryBody);
    if (!body.ok) return body.response;
    return opResponse(c, retryRun(deps, c.req.param("id"), body.data.fromStepId));
  });

  app.post("/:id/approve", (c) => opResponse(c, approveRun(deps, c.req.param("id"), c.get("user")?.login ?? "local user")));

  app.put("/:id/handler", async (c) => {
    const body = await parseBody(c, SetRunHandlerBody);
    if (!body.ok) return body.response;
    const out = setRunHandler(deps, c.req.param("id"), body.data.handler);
    return out.ok ? c.json(out.run) : opError(c, out);
  });

  app.put("/:id/models", async (c) => {
    const body = await parseBody(c, SetRunModelsBody);
    if (!body.ok) return body.response;
    const out = await setRunModels(deps, c.req.param("id"), body.data);
    return out.ok ? c.json(out.run) : opError(c, out);
  });

  app.post("/:id/permissions/:requestId", async (c) => {
    const { id, requestId } = c.req.param();
    const body = await parseBody(c, PermissionBody);
    if (!body.ok) return body.response;
    return opResponse(c, respondPermission(deps, id, requestId, body.data.optionId));
  });

  app.post("/:id/elicitations/:requestId", async (c) => {
    const { id, requestId } = c.req.param();
    const body = await parseBody(c, ElicitationBody);
    if (!body.ok) return body.response;
    return opResponse(c, respondElicitation(deps, id, requestId, body.data.action, body.data.content));
  });

  app.post("/:id/interventions/:requestId", async (c) => {
    const { id, requestId } = c.req.param();
    const body = await parseBody(c, InterventionBody);
    if (!body.ok) return body.response;
    return opResponse(c, respondIntervention(deps, id, requestId, body.data));
  });

  return { flowRuns, runs: app };
}
