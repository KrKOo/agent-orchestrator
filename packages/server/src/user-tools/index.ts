// The user tools: every action of the web UI as a tool with a JSON Schema, on the same operations as the REST API. This
// is the registry only; `../mcp.ts` serves it. No Hono and no MCP in here or in anything it imports, so whatever serves
// it stays exchangeable.
import { createHash } from "node:crypto";
import { ASSISTANT_ESCAPED_TAGS, hasEscapedTag } from "@orch/protocol";
import { z } from "zod";
import { HandoffError } from "../handoff";
import { issueMessages } from "../ops";
import { TaskError } from "../tasks";
import { containsCut, CUT_MARK } from "./bounded";
import { FLOW_TOOLS } from "./flow-tools";
import { RUN_TOOLS } from "./run-tools";
import { SERVER_TOOLS } from "./server-tools";
import { TASK_TOOLS } from "./task-tools";
import { SUMMARY_MAX } from "./summary";
import { type UserTool, type UserToolContext, UserToolError } from "./tool";
import { unknownFields } from "./unknown-fields";

export type { UserTool, UserToolContext } from "./tool";

export const USER_TOOLS: readonly UserTool[] = [...FLOW_TOOLS, ...RUN_TOOLS, ...TASK_TOOLS, ...SERVER_TOOLS];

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

/** The JSON Schema of the arguments a caller passes. */
export function userToolJsonSchema(tool: UserTool): Record<string, unknown> {
  return z.toJSONSchema(tool.args, { io: "input" });
}

/** `text`: the tool's result as JSON; `error`: for the caller to read. */
export type UserToolResult = { ok: true; text: string } | { ok: false; error: string };

/** Errors can quote input of any length. */
const ERROR_MAX = 10_000;

function failure(message: string): { ok: false; error: string } {
  return { ok: false, error: message.length > ERROR_MAX ? `${message.slice(0, ERROR_MAX)}… (${message.length - ERROR_MAX} more characters)` : message };
}

/** A call whose tool exists and whose arguments are valid. */
export type UserToolCall = { ok: true; tool: UserTool; args: never } | { ok: false; error: string };

/** Everything that is checked before a tool runs; nothing is executed. */
export function checkUserTool(name: string, args: unknown): UserToolCall {
  const tool = toolsByName.get(name);
  if (!tool) return failure(`Unknown tool "${name}"`);
  const raw = args ?? {};
  // Before parsing: a marker in place of an object would otherwise only be reported as a wrong type.
  for (const field of tool.complete) {
    if (typeof raw === "object" && containsCut((raw as Record<string, unknown>)[field])) {
      return failure(`${field}: contains a cut marker (${CUT_MARK}…); read the cut values in full with read_text and send those`);
    }
  }
  const parsed = tool.args.safeParse(raw);
  if (!parsed.success) return failure(issueMessages(parsed.error.issues).join("; "));
  const unknown = unknownFields(raw, parsed.data);
  if (unknown.length > 0) return failure(unknown.join("; "));
  return { ok: true, tool, args: parsed.data as never };
}

/** An error of tool `name`: the message of an expected one, a generic one for the rest, which is logged. */
function thrown(name: string, err: unknown): { ok: false; error: string } {
  if (err instanceof UserToolError || err instanceof TaskError || err instanceof HandoffError) return failure(err.message);
  console.error(`[user-tools] ${name} failed:`, err);
  return failure("Internal error; the server log has the details");
}

/** Runs a tool for `ctx.user`. Never throws: unexpected errors are logged, and the caller gets a generic message. */
export async function runUserTool(ctx: UserToolContext, name: string, args: unknown): Promise<UserToolResult> {
  try {
    const call = checkUserTool(name, args);
    if (!call.ok) return call;
    return { ok: true, text: JSON.stringify(await call.tool.run(ctx, call.args)) };
  } catch (err) {
    return thrown(name, err);
  }
}

/** What a call asked for by the assistant needs; `summary` is the text the user decides on, `basis` is for `basisHolds`. */
export type AssistantCall = { ok: true; policy: "auto" } | { ok: true; policy: "confirm"; summary: string; basis: string | null } | { ok: false; error: string };

/**
 * The state the card of a call is based on, as it is now: a fingerprint, or its JSON when the tool compares it itself
 * (`covers`). Null when nothing the call touches can outdate the card.
 */
function basisOf(ctx: UserToolContext, tool: UserTool, args: never): string | null {
  if (!tool.basis) return null;
  const state = JSON.stringify(tool.basis(ctx, args));
  return tool.covers ? state : createHash("sha256").update(state).digest("hex");
}

/** Whether a card with the stored basis `shown` still says what the call would do now. Synchronous, like the claim after it. */
export function basisHolds(ctx: UserToolContext, name: string, args: unknown, shown: string | null): boolean {
  const call = checkUserTool(name, args);
  const now = call.ok ? basisOf(ctx, call.tool, call.args) : null;
  if (now === shown) return true;
  if (!call.ok || !call.tool.covers || shown === null || now === null) return false;
  const [before, after] = [JSON.parse(shown), JSON.parse(now)];
  return before !== null && after !== null && call.tool.covers(before as never, after as never);
}

/** Paths of the strings in `value`, keys included, that hold a tag as the assistant is shown it (`escapeTags`). */
function escapedTagFields(value: unknown, path = ""): string[] {
  if (typeof value === "string") return hasEscapedTag(value, ASSISTANT_ESCAPED_TAGS) ? [path] : [];
  if (value === null || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, v]) => {
    const at = path === "" ? key : `${path}.${key}`;
    return hasEscapedTag(key, ASSISTANT_ESCAPED_TAGS) ? [at] : escapedTagFields(v, at);
  });
}

/**
 * Applies the tool's `assistant` policy to a call. Synchronous, so nothing changes between this and a call that follows
 * at once. Whatever is not clearly allowed is refused: a tool without a policy counts as `excluded`.
 */
export function checkAssistantCall(ctx: UserToolContext, name: string, args: unknown): AssistantCall {
  try {
    const known = toolsByName.get(name);
    if (!known) return failure(`Unknown tool "${name}"`);
    const policy = known.assistant;
    if (policy !== "auto" && policy !== "confirm") return failure(`${name} is not available to the assistant; the user can do this in the web UI`);
    const call = checkUserTool(name, args);
    if (!call.ok) return call;
    // Copied from a tool result or a message: stored like this, the text would be damaged. Not undone here, since a text
    // may really contain "&lt;". The error names the tags without "<": it is escaped itself before the agent reads it.
    const escaped = escapedTagFields(args);
    if (escaped.length > 0) {
      return failure(
        `"&lt;" in front of a tag name (${ASSISTANT_ESCAPED_TAGS.join(", ")}) is only how you are shown "<". Send the call again with a plain "<" there; if the text really has "&lt;", the user can do this in the web UI. Fields: ${escaped.join("; ")}`,
      );
    }
    const { tool } = call;
    const reason = policy === "auto" ? (tool.confirmWhen?.(ctx, call.args) ?? null) : null;
    if (policy === "auto" && reason === null) return { ok: true, policy };
    if (!tool.summary) throw new Error(`${name} has no summary`);
    const text = [...tool.summary(ctx, call.args), `Tool: ${name}`, ...(reason === null ? [] : [`Needs confirmation because ${reason}.`])];
    const summary = text.join("\n");
    // The user must see all of what they confirm.
    if (summary.length > SUMMARY_MAX) return failure(`${name}: too long to show the user in full, so it was not proposed; the user can do this in the web UI`);
    return { ok: true, policy: "confirm", summary, basis: basisOf(ctx, tool, call.args) };
  } catch (err) {
    return thrown(name, err);
  }
}
