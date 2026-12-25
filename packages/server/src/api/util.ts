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

/**
 * `Bun.serve` closes a request that is silent for 10 seconds; this lifts the limit for one that may take longer. Hono
 * passes the server as `env`; `app.request()` in tests has none.
 */
export function liftIdleTimeout(c: Context): void {
  const server = c.env as { timeout?: (req: Request, seconds: number) => void } | undefined;
  server?.timeout?.(c.req.raw, 0);
}
