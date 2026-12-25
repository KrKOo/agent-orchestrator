// `/mcp`: the user tools (`user-tools/`) over MCP, for the agents users connect themselves. Not related to the runner's
// per-run MCP server. Stateless Streamable HTTP: a new server and transport per request, no session ids, JSON responses.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import type { Hono } from "hono";
import { liftIdleTimeout } from "./api/util";
import { authenticateMcp } from "./auth/mcp-tokens";
import type { AppDeps } from "./deps";
import { runUserTool, USER_TOOLS, type UserToolContext, userToolJsonSchema } from "./user-tools";
import { originAllowed } from "./ws/browser";

const TOOLS: Tool[] = USER_TOOLS.map((tool) => ({
  name: tool.name,
  description: tool.description,
  // The arguments of every tool are a `z.object`.
  inputSchema: userToolJsonSchema(tool) as Tool["inputSchema"],
  annotations: { readOnlyHint: tool.readOnly, destructiveHint: tool.destructive },
}));

/**
 * The low-level `Server`, because `McpServer` would build its own schemas from the zod shapes and lose their strictness
 * and refinements; `runUserTool` validates the arguments.
 */
function buildServer(ctx: UserToolContext): Server {
  const server = new Server({ name: "agent-orchestrator", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const out = await runUserTool(ctx, params.name, params.arguments);
    return { content: [{ type: "text", text: out.ok ? out.text : out.error }], isError: !out.ok };
  });
  return server;
}

async function serveMcp(ctx: UserToolContext, req: Request): Promise<Response> {
  const server = buildServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  // A request the client cancels in the same batch is never answered, and there is no idle timeout to end it: stop
  // waiting when the client is gone. A tool that already runs finishes, as with REST.
  const gone = Promise.withResolvers<Response>();
  const onAbort = () => gone.resolve(new Response(null, { status: 499 }));
  req.signal.addEventListener("abort", onAbort, { once: true });
  try {
    await server.connect(transport);
    return await Promise.race([transport.handleRequest(req), gone.promise]);
  } finally {
    req.signal.removeEventListener("abort", onAbort);
    await server.close();
  }
}

export function registerMcp(app: Hono, deps: AppDeps): void {
  app.all("/mcp", async (c) => {
    // In every auth mode: with `none` any website open in the user's browser could otherwise control this server. MCP
    // clients outside a browser send no Origin.
    if (!originAllowed(deps, c.req.header("origin"))) return c.json({ error: "origin not allowed" }, 403);
    if (c.req.method !== "POST") return c.json({ error: "method not allowed" }, 405, { Allow: "POST" });
    // The Authorization header only: neither a session cookie nor a token in the URL opens this endpoint.
    const auth = authenticateMcp(deps, c.req.header("authorization"));
    if (!auth) return c.json({ error: "unauthorized" }, 401, { "WWW-Authenticate": "Bearer" });
    // Tools may take minutes (the patch of a handoff).
    liftIdleTimeout(c);
    return serveMcp({ deps, user: auth.user }, c.req.raw);
  });
}
