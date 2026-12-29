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
  /** Arguments that are stored as configuration or prompts, so a cut marker in them is refused. */
  complete: readonly string[];
  /** Refuses `raw` arguments before schema validation, for bounds that validation itself cannot enforce cheaply. */
  precheck: (ctx: UserToolContext, raw: unknown) => string | null;
  run(ctx: UserToolContext, args: never): unknown;
}

/** A failure the caller is told about; the message of any other error stays in the server log. */
export class UserToolError extends Error {}

export function defineTool<S extends z.ZodObject>(
  tool: Pick<UserTool, "name" | "description"> &
    Partial<Pick<UserTool, "readOnly" | "destructive" | "webMethods" | "complete" | "precheck">> & {
      args: S;
      /** Its result is shown as JSON and must stay below `RESULT_MAX`. */
      run(ctx: UserToolContext, args: z.output<S>): unknown;
    },
): UserTool {
  return { readOnly: false, destructive: false, webMethods: [], complete: [], precheck: () => null, ...tool, args: tool.args.strict() };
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
