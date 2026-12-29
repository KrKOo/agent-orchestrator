// The user tools: every action of the web UI as a tool with a JSON Schema, on the same operations as the REST API. This
// is the registry only; `../mcp.ts` serves it. No Hono and no MCP in here or in anything it imports, so whatever serves
// it stays exchangeable.
import { z } from "zod";
import { HandoffError } from "../handoff";
import { issueMessages } from "../ops";
import { TaskError } from "../tasks";
import { containsCut, CUT_MARK } from "./bounded";
import { FLOW_TOOLS } from "./flow-tools";
import { PROFILE_TOOLS } from "./profile-tools";
import { RUN_TOOLS } from "./run-tools";
import { SERVER_TOOLS } from "./server-tools";
import { TASK_TOOLS } from "./task-tools";
import { type UserTool, type UserToolContext, UserToolError } from "./tool";
import { unknownFields } from "./unknown-fields";

export type { UserTool, UserToolContext } from "./tool";

export const USER_TOOLS: readonly UserTool[] = [...FLOW_TOOLS, ...RUN_TOOLS, ...TASK_TOOLS, ...PROFILE_TOOLS, ...SERVER_TOOLS];

/** Methods of the web `api` object without a tool, and why. */
export const EXCLUDED_WEB_METHODS: Readonly<Record<string, string>> = {
  login: "Creates a browser session; a tool caller is authenticated before it reaches the registry",
  logout: "Ends a browser session, which a tool caller does not have",
  themes: "Appearance of the web UI, stored per browser",
  listMcpTokens: "A token must not be able to manage tokens",
  createMcpToken: "A token must not be able to mint tokens: a leaked one would survive its revocation",
  revokeMcpToken: "A token must not be able to manage tokens",
};

const toolsByName = new Map(USER_TOOLS.map((tool) => [tool.name, tool]));
const toolInputSchemas = new WeakMap<UserTool, Record<string, unknown>>();

/** The JSON Schema of `tool`'s arguments, computed once per tool. */
function toolInputSchema(tool: UserTool): Record<string, unknown> {
  let schema = toolInputSchemas.get(tool);
  if (!schema) {
    schema = userToolJsonSchema(tool);
    toolInputSchemas.set(tool, schema);
  }
  return schema;
}

/** The JSON Schema of the arguments a caller passes. */
export function userToolJsonSchema(tool: UserTool): Record<string, unknown> {
  return z.toJSONSchema(tool.args, { io: "input" });
}

/** `text`: the tool's result as JSON; `error`: for the caller to read. */
export type UserToolResult = { ok: true; text: string } | { ok: false; error: string };

/** Errors can quote input of any length. */
const ERROR_MAX = 10_000;

function failure(message: string): UserToolResult {
  return { ok: false, error: message.length > ERROR_MAX ? `${message.slice(0, ERROR_MAX)}… (${message.length - ERROR_MAX} more characters)` : message };
}

/** Runs a tool for `ctx.user`. Never throws: unexpected errors are logged, and the caller gets a generic message. */
export async function runUserTool(ctx: UserToolContext, name: string, args: unknown): Promise<UserToolResult> {
  const tool = toolsByName.get(name);
  if (!tool) return failure(`Unknown tool "${name}"`);
  try {
    const raw = args ?? {};
    // Before parsing: a marker in place of an object would otherwise only be reported as a wrong type.
    for (const field of tool.complete) {
      if (typeof raw === "object" && containsCut((raw as Record<string, unknown>)[field])) {
        return failure(`${field}: contains a cut marker (${CUT_MARK}…); read the cut values in full with read_text and send those`);
      }
    }
    const boundsError = tool.precheck(ctx, raw);
    if (boundsError) return failure(boundsError);
    const parsed = tool.args.safeParse(raw);
    if (!parsed.success) return failure(issueMessages(parsed.error.issues).join("; "));
    const unknown = unknownFields(raw, parsed.data, toolInputSchema(tool));
    if (unknown.length > 0) return failure(unknown.join("; "));
    return { ok: true, text: JSON.stringify(await tool.run(ctx, parsed.data as never)) };
  } catch (err) {
    if (err instanceof UserToolError || err instanceof TaskError || err instanceof HandoffError) return failure(err.message);
    console.error(`[user-tools] ${tool.name} failed:`, err);
    return failure("Internal error; the server log has the details");
  }
}
