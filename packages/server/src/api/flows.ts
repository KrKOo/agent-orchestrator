import { type FlowListItem, isBuiltinFlowId, validateFlow } from "@orch/protocol";
import { desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { ulid } from "ulid";
import { BUILTIN_FLOW_ROWS, builtinRefusal } from "../builtin-catalog";
import { schema } from "../db";
import type { AppDeps } from "../deps";
import { flowRow } from "../rows";
import { readJson } from "./util";

const { flows } = schema;

export function flowRoutes(deps: AppDeps): Hono {
  const { db } = deps;
  const app = new Hono();

  /** Stored flows, last updated first, then the built-in ones. */
  app.get("/", (c) => {
    const stored = db.select().from(flows).orderBy(desc(flows.updatedAt)).all().map(flowRow);
    return c.json([...stored, ...BUILTIN_FLOW_ROWS] satisfies FlowListItem[]);
  });

  app.post("/", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const v = validateFlow(body.value);
    if (!v.ok) return c.json({ errors: v.errors }, 400);
    const now = Date.now();
    const row = db
      .insert(flows)
      .values({ id: ulid(), name: v.flow.name, definition: v.flow, version: 1, createdAt: now, updatedAt: now })
      .returning()
      .get();
    return c.json(flowRow(row), 201);
  });

  app.get("/:id", (c) => {
    const id = c.req.param("id");
    if (isBuiltinFlowId(id)) {
      const builtin = BUILTIN_FLOW_ROWS.find((b) => b.id === id);
      return builtin ? c.json(builtin) : c.json({ error: "Flow not found" }, 404);
    }
    const row = db.select().from(flows).where(eq(flows.id, id)).get();
    return row ? c.json(flowRow(row)) : c.json({ error: "Flow not found" }, 404);
  });

  app.put("/:id", async (c) => {
    const id = c.req.param("id");
    const refused = builtinRefusal(id, "changed");
    if (refused) return c.json({ error: refused }, 409);
    const existing = db.select().from(flows).where(eq(flows.id, id)).get();
    if (!existing) return c.json({ error: "Flow not found" }, 404);
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const v = validateFlow(body.value);
    if (!v.ok) return c.json({ errors: v.errors }, 400);
    const row = db
      .update(flows)
      .set({ name: v.flow.name, definition: v.flow, version: existing.version + 1, updatedAt: Date.now() })
      .where(eq(flows.id, id))
      .returning()
      .get();
    return c.json(flowRow(row));
  });

  app.delete("/:id", (c) => {
    const id = c.req.param("id");
    const refused = builtinRefusal(id, "deleted");
    if (refused) return c.json({ error: refused }, 409);
    const deleted = db.delete(flows).where(eq(flows.id, id)).returning({ id: flows.id }).all();
    return deleted.length ? c.body(null, 204) : c.json({ error: "Flow not found" }, 404);
  });

  /** `POST /:id/promote`: a flow the manager created becomes a normal user flow (no task scope). */
  app.post("/:id/promote", (c) => {
    const id = c.req.param("id");
    const refused = builtinRefusal(id, "promoted");
    if (refused) return c.json({ error: refused }, 409);
    const row = db.select().from(flows).where(eq(flows.id, id)).get();
    if (!row) return c.json({ error: "Flow not found" }, 404);
    if (row.origin === "user") return c.json({ error: "Flow is already a user flow" }, 409);
    const updated = db.update(flows).set({ origin: "user", taskId: null }).where(eq(flows.id, id)).returning().get();
    return c.json(flowRow(updated ?? row));
  });

  return app;
}
