import { CreateMcpTokenBody } from "@orch/protocol";
import { Hono } from "hono";
import { createMcpToken, listMcpTokens, revokeMcpToken } from "../auth/mcp-tokens";
import type { AppDeps } from "../deps";
import { issueMessages, readJson } from "./util";

/** `/api/mcp-tokens`: the session user's own tokens (owner null with `auth.mode === "none"`, where `/mcp` needs none). */
export function mcpTokenRoutes(deps: AppDeps): Hono {
  const app = new Hono();

  app.get("/", (c) => c.json(listMcpTokens(deps, c.get("user")?.id ?? null)));

  app.post("/", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = CreateMcpTokenBody.safeParse(body.value);
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    return c.json(createMcpToken(deps, c.get("user")?.id ?? null, parsed.data), 201);
  });

  app.delete("/:id", (c) => {
    if (!revokeMcpToken(deps, c.get("user")?.id ?? null, c.req.param("id"))) return c.json({ error: "Token not found" }, 404);
    return c.body(null, 204);
  });

  return app;
}
