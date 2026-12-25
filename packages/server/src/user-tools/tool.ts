import type { MeResponse } from "@orch/protocol";
import type { z } from "zod";
import type { AppDeps } from "../deps";
import { type Op, opErrorMessage } from "../ops";
import type { Json } from "./bounded";

export interface UserToolContext {
  deps: AppDeps;
  /** Who acts; null in auth mode `none`. */
  user: MeResponse["user"];
}

export interface UserTool {
  name: string;
  description: string;
  /** Strict: unknown arguments are an error. */
  args: z.ZodObject;
  /** Changes nothing. */
  readOnly: boolean;
  /** Deletes, overwrites or stops something that cannot be brought back. */
  destructive: boolean;
  /** Methods of the web `api` object (`packages/web/src/api.ts`) this tool stands for. */
  webMethods: readonly string[];
  /**
   * What the assistant (`../assistant`) may do with it: `auto` runs it, `confirm` stores the call until the user confirms
   * it, `excluded` hides it. Destructive tools are never `auto`. `/mcp` ignores this: external agents ask for themselves.
   */
  assistant: AssistantPolicy;
  /** `auto` tools: why this call needs a confirmation all the same, or null. It can only make the policy stricter. */
  confirmWhen?(ctx: UserToolContext, args: never): string | null;
  /**
   * Plain-text lines for the user who has to confirm the call: what it does to which target. Needed by every tool that
   * can ask for one. A call that cannot work (no such target) throws a `UserToolError` instead of being proposed.
   */
  summary?(ctx: UserToolContext, args: never): string[];
  /**
   * The current state `summary` describes and the call replaces or relies on. The action is not run when it changed since
   * the user got the card; leave out what may change without making the card wrong. Null when the target is gone.
   */
  basis?(ctx: UserToolContext, args: never): unknown;
  /**
   * For a `basis` that may change without making the card wrong: whether a card that shows `shown` still says all the call
   * would do `now`. Without it, any change outdates the card. Never asked once the target is gone.
   */
  covers?(shown: never, now: never): boolean;
  /** Arguments that are stored as configuration or prompts, so a cut marker in them is refused. */
  complete: readonly string[];
  run(ctx: UserToolContext, args: never): unknown;
}

export type AssistantPolicy = "auto" | "confirm" | "excluded";

/** A failure the caller is told about; the message of any other error stays in the server log. */
export class UserToolError extends Error {}

export function defineTool<S extends z.ZodObject, B>(
  tool: Pick<UserTool, "name" | "description" | "assistant"> &
    Partial<Pick<UserTool, "readOnly" | "destructive" | "webMethods" | "complete">> & {
      args: S;
      confirmWhen?(ctx: UserToolContext, args: z.output<S>): string | null;
      summary?(ctx: UserToolContext, args: z.output<S>): string[];
      basis?(ctx: UserToolContext, args: z.output<S>): B;
      covers?(shown: NonNullable<NoInfer<B>>, now: NonNullable<NoInfer<B>>): boolean;
      /** Its result is shown as JSON and must stay below `RESULT_MAX`. */
      run(ctx: UserToolContext, args: z.output<S>): unknown;
    },
): UserTool {
  return { readOnly: false, destructive: false, webMethods: [], complete: [], ...tool, args: tool.args.strict() };
}

/** The data of a successful operation; its error becomes a `UserToolError`. */
export function unwrap<T extends object>(op: Op<T>): { ok: true } & T {
  if (!op.ok) throw new UserToolError(opErrorMessage(op));
  return op;
}

/** Room for the rows of a list, which leaves some for the fields around them. */
const PAGE_ROOM = 45_000;
/** Room for one row of a list. */
export const ROW_ROOM = 4_000;

/**
 * The first `rows` that fit a result, shown by `render`. `next` holds the arguments to add to the same call for the next
 * page; `moreRows`: there are rows after the last one of `rows`.
 */
export function page<R>(
  rows: readonly R[],
  render: (row: R) => Json,
  cursor: (last: R) => Record<string, Json>,
  moreRows = false,
  room = PAGE_ROOM,
): { items: Json[]; more: boolean; next?: Record<string, Json> } {
  const items: Json[] = [];
  let used = 0;
  for (const row of rows) {
    const item = render(row);
    used += JSON.stringify(item).length + 1;
    if (used > room && items.length > 0) break;
    items.push(item);
  }
  const more = moreRows || items.length < rows.length;
  return { items, more, ...(more ? { next: cursor(rows[items.length - 1]!) } : {}) };
}

/** The rows after the one with id `after`, the last one of the previous page. */
export function rowsAfter<R extends { id: string }>(rows: readonly R[], after: string | undefined): readonly R[] {
  if (after === undefined) return rows;
  const at = rows.findIndex((r) => r.id === after);
  if (at === -1) throw new UserToolError("after: the list has no such entry (anymore); start again without after");
  return rows.slice(at + 1);
}

/** Description of the `after` argument of lists paged by `rowsAfter`. */
export const AFTER_TEXT = "From next of the previous page";
