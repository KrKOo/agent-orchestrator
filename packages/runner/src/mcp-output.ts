import { randomBytes, timingSafeEqual } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import {
  type AssistantToolDef,
  type Finding,
  MANAGER_TOOL_ARGS,
  MANAGER_TOOL_DESCRIPTIONS,
  MANAGER_TOOL_NAMES,
  ManagerToolCall,
} from "@orch/protocol";
import { z } from "zod";
import type { RunnerConfig } from "./config";
import { hostUrl } from "./sandbox/files";

export interface McpOutputServer {
  /** The run's tools and their schemas never change while it is registered: clients keep the tool list of an earlier step. */
  registerRun(runId: string, sink: McpRunSink): { url: string /* sandbox-side URL */; secret: string };
  unregisterRun(runId: string): void;
  stop(): Promise<void>;
}

export interface McpRunSink {
  /** Returns error text (e.g. "No active step") or null on success. */
  submitOutput(value: unknown): string | null;
  reportFinding(f: Finding): string | null;
  /** Manager runs only: one scoped orchestrator tool call, forwarded to the server as `manager.tool`. */
  managerTool?(call: ManagerToolCall): Promise<unknown>;
  /** Assistant runs only: the tools the server sent, each call forwarded to it. A failed call rejects. */
  serverTools?: { defs: AssistantToolDef[]; call(name: string, args: unknown): Promise<string> };
}

const toolText = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], isError });

/**
 * Any JSON value, the same for every step. omp (seen on 19.8.14) gives a new session the tool list it cached during an
 * earlier step and checks calls against it, and this stateless endpoint cannot announce a changed list. So the
 * step's fields are only in its prompt, and `McpRunSink.submitOutput` checks them. The types are spelled out because
 * models tend to send an object as a string of JSON when the schema names no type.
 */
const OUTPUT_SCHEMA = z
  .union([z.looseObject({}), z.array(z.unknown()), z.string(), z.number(), z.boolean(), z.null()])
  .describe(
    "The step's result. If the step's prompt lists fields for submit_output: a JSON object with every one of them (the object itself, not a string of JSON). Otherwise any JSON value.",
  );

/**
 * The tools of an assistant run, passed through as the server described them. The low-level `Server`, because `McpServer`
 * takes zod shapes only; the orchestrator server validates the arguments.
 */
function buildServerTools({ defs, call }: NonNullable<McpRunSink["serverTools"]>): Server {
  const server = new Server({ name: "orchestrator", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: defs }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      return toolText(await call(params.name, params.arguments ?? {}));
    } catch (err) {
      return toolText(err instanceof Error ? err.message : String(err), true);
    }
  });
  return server;
}

function buildServer(sink: McpRunSink): McpServer | Server {
  if (sink.serverTools) return buildServerTools(sink.serverTools);
  const server = new McpServer({ name: "orchestrator", version: "0.1.0" });
  // Manager runs (`sink.managerTool` present) have no step output: they get only the scoped manager
  // tools, each forwarded to the server as one validated `manager.tool` RPC. Step runs get
  // submit_output/report_finding only (with the same schemas in every step, see `OUTPUT_SCHEMA`); the
  // mutual exclusion is how the agent learns which kind of run it is in.
  const managerTool = sink.managerTool?.bind(sink);
  if (managerTool) {
    for (const name of MANAGER_TOOL_NAMES) {
      const shape = MANAGER_TOOL_ARGS[name].shape as Record<string, z.ZodType>;
      server.registerTool(
        name,
        { description: MANAGER_TOOL_DESCRIPTIONS[name], inputSchema: shape },
        async (args) => {
          try {
            // Re-validated here (the MCP layer checked the same schema): this is also what types the
            // discriminated union member handed to the sink.
            const call = ManagerToolCall.parse({ name, args });
            const result = await managerTool(call);
            return toolText(JSON.stringify(result, null, 2));
          } catch (err) {
            return toolText(err instanceof Error ? err.message : String(err), true);
          }
        },
      );
    }
    return server;
  }
  server.registerTool(
    "submit_output",
    {
      description:
        "Submit the structured (JSON) result of the current orchestrator step, with the fields listed in the step's prompt, if any. Later steps can reference it as steps.<id>.structured.",
      inputSchema: { output: OUTPUT_SCHEMA },
    },
    async ({ output }) => {
      const err = sink.submitOutput(output);
      return err ? toolText(err, true) : toolText("ok");
    },
  );
  server.registerTool(
    "report_finding",
    {
      description: "Report a code finding (bug, vulnerability, style issue) at a repository-relative file location.",
      inputSchema: {
        file: z.string().describe("Repository-relative file path"),
        line: z.number().int().min(1),
        endLine: z.number().int().min(1).optional(),
        severity: z.enum(["error", "warning", "info"]),
        message: z.string().max(2000),
        ruleId: z.string().max(100).optional(),
      },
    },
    async (f) => {
      if (!f.file || f.file.startsWith("/") || f.file.split(/[\\/]/).includes("..")) {
        return toolText("file must be a repository-relative path", true);
      }
      if (f.endLine !== undefined && f.endLine < f.line) return toolText("endLine must be >= line", true);
      const err = sink.reportFinding(f);
      return err ? toolText(err, true) : toolText("ok");
    },
  );
  return server;
}

function secretMatches(header: string | null, secret: string): boolean {
  const expected = Buffer.from(`Bearer ${secret}`);
  const got = Buffer.from(header ?? "");
  return got.length === expected.length && timingSafeEqual(got, expected);
}

/**
 * Per-run MCP endpoint `/mcp/<runId>` (stateless Streamable HTTP), reachable from sandboxes via the egress proxy at
 * `sandboxHost` (`SandboxProvider.sandboxHost`).
 */
export async function startMcpServer(cfg: RunnerConfig, sandboxHost: string): Promise<McpOutputServer> {
  const runs = new Map<string, { secret: string; sink: McpRunSink }>();
  const fetch = async (req: Request): Promise<Response> => {
    const m = /^\/mcp\/([^/]+)$/.exec(new URL(req.url).pathname);
    const run = m ? runs.get(m[1]!) : undefined;
    if (!run) return new Response("Not found", { status: 404 });
    if (!secretMatches(req.headers.get("authorization"), run.secret)) return new Response("Unauthorized", { status: 401 });
    const mcp = buildServer(run.sink);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await mcp.connect(transport);
    try {
      return await transport.handleRequest(req);
    } finally {
      void mcp.close();
    }
  };

  let server;
  try {
    server = Bun.serve({ hostname: cfg.hostBind, port: cfg.ports.mcp, idleTimeout: 0, fetch });
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "EADDRINUSE") {
      throw new Error(`Port ${cfg.ports.mcp} in use (mcp); set ports.mcp in runner.json`);
    }
    throw err;
  }
  const bunServer = server;

  return {
    registerRun(runId, sink) {
      const secret = randomBytes(32).toString("base64url");
      runs.set(runId, { secret, sink });
      return { url: `${hostUrl(sandboxHost, cfg.ports.mcp)}/mcp/${runId}`, secret };
    },
    unregisterRun(runId) {
      runs.delete(runId);
    },
    async stop() {
      runs.clear();
      await bunServer.stop(true);
    },
  };
}
