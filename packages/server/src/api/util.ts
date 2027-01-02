import type { Context, MiddlewareHandler } from "hono";
import type { OpError } from "../ops";

export { issueMessages } from "../ops";

export type JsonBody = { ok: true; value: unknown } | { ok: false; response: Response };

/**
 * Largest request body accepted outside file uploads: Bun's default request limit. `Bun.serve`'s own limit is raised
 * for uploads (`main.ts`), so every route that reads a body goes through `readBoundedBody`, which never holds more
 * than this much. The GitHub webhook, which no session guards, is one of them.
 */
export const JSON_BODY_MAX_BYTES = 128 * 1024 * 1024;

export type BoundedBody = { ok: true; text: string } | { ok: false; response: Response };

/** The one route that takes a body over `JSON_BODY_MAX_BYTES`: a file upload, bounded by `attachments.maxFileBytes`. */
const UPLOAD_PATH = "/api/task-attachments";

/** What a body stream past `JSON_BODY_MAX_BYTES` fails with; `readBoundedBody` tells it from any other stream failure. */
class BodyTooLargeError extends Error {
  constructor() {
    super("Request body is too large");
    this.name = "BodyTooLargeError";
  }
}

/**
 * The same bytes as `body`, counted as a reader takes them: one past `maxBytes` the stream fails instead of yielding
 * more. It takes the body's reader only when something pulls, so a route that refuses before it reads the body
 * (`/mcp`: origin, then auth) leaves the body untouched (`bodyUsed` stays false), and no byte is held for a route
 * that never reads. `highWaterMark: 0` is what keeps it from pulling: Bun fills a new stream's queue at once
 * otherwise, which would read (and so use up) the body before any route has decided whether to.
 */
function countedBody(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let total = 0;
  const take = (): ReadableStreamDefaultReader<Uint8Array> => (reader ??= body.getReader());
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const { done, value } = await take().read();
        if (done) return controller.close();
        total += value.byteLength;
        if (total > maxBytes) {
          await reader!.cancel().catch(() => {});
          return controller.error(new BodyTooLargeError());
        }
        controller.enqueue(value);
      },
      cancel: (reason) => reader?.cancel(reason),
    },
    { highWaterMark: 0 },
  );
}

/**
 * Restores the request limit Bun enforced before `Bun.serve`'s was raised for file uploads (`main.ts`), for every
 * route that does not bound the body itself. Bun's limit applied to a body as it was read, so a declared
 * `Content-Length` over the limit is refused before any handler runs (nothing is written or acted on), and a body
 * without one (chunked) is counted as whatever reads it takes it, failing past the limit; it is never read ahead of
 * the route and never buffered here. The upload POST is exempt (its own limit is enforced while it streams).
 */
export function refuseOversizedBody(): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "POST" && c.req.path === UPLOAD_PATH) return next();
    const declared = c.req.header("content-length");
    if (declared !== undefined && Number(declared) > JSON_BODY_MAX_BYTES) {
      return c.json({ error: "Request body is too large" }, 413);
    }
    const raw = c.req.raw;
    if (raw.body !== null && declared === undefined) {
      // `duplex` is Bun's (and the fetch spec's) requirement for a stream body; the DOM's `RequestInit` type lacks it.
      const init: RequestInit & { duplex: "half" } = { body: countedBody(raw.body, JSON_BODY_MAX_BYTES), duplex: "half" };
      c.req.raw = new Request(raw, init);
    }
    await next();
  };
}

/**
 * Reads the whole request body as text, but only up to `JSON_BODY_MAX_BYTES`: a longer `Content-Length` is refused
 * before a byte is read, a longer body (also a chunked one) once the limit is passed, so the server never holds more
 * than the limit of a body it then refuses.
 */
export async function readBoundedBody(c: Context): Promise<BoundedBody> {
  const tooLarge = (): BoundedBody => ({ ok: false, response: c.json({ error: "Request body is too large" }, 413) });
  const declared = c.req.header("content-length");
  if (declared !== undefined && Number(declared) > JSON_BODY_MAX_BYTES) return tooLarge();
  const body = c.req.raw.body;
  if (body === null) return { ok: true, text: "" };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      // Stops reading at the limit, so a chunked body cannot make the server buffer more than it.
      if (total > JSON_BODY_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        return tooLarge();
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof BodyTooLargeError) return tooLarge();
    return { ok: false, response: c.json({ error: "Request body could not be read" }, 400) };
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(bytes) };
}

/** Parses the request body as JSON; a malformed body yields a ready 400 response, an oversized one a ready 413. */
export async function readJson(c: Context): Promise<JsonBody> {
  const body = await readBoundedBody(c);
  if (!body.ok) return body;
  try {
    return { ok: true, value: JSON.parse(body.text) };
  } catch {
    return { ok: false, response: c.json({ error: "Request body must be valid JSON" }, 400) };
  }
}

/**
 * `X-Orch-Account` guard for writes that carry files between requests. A client that keeps state across logins
 * (a half-written task with uploads) names the account it staged them under; a request from another account, or
 * with auth off from anyone but the single shared account `none`, is refused before anything is written. Only a
 * consistency check: the session (or `none`) is still what authenticates the request, so an absent header passes.
 */
export function accountMatches(c: Context, userId: string | null): boolean {
  const header = c.req.header("x-orch-account");
  return header === undefined || header === (userId ?? "none");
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
