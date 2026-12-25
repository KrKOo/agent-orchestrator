import type { Context } from "hono";
import type { OpError } from "../ops";

export { issueMessages } from "../ops";

export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

/** Parses the request body as JSON; a malformed body yields a ready 400 response. */
export async function readJson(c: Context): Promise<JsonBody> {
  try {
    return { ok: true, value: await c.req.json() };
  } catch {
    return { ok: false, response: c.json({ error: "Request body must be valid JSON" }, 400) };
  }
}

export function opError(c: Context, op: OpError): Response {
  return c.json(op.body, op.status);
}
