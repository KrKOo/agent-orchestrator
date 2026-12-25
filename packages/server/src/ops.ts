// The result convention of every operation the REST handlers, the manager tools, the Matrix bridge and the user tools
// share (`*-ops.ts`). Free of Hono, so no caller depends on the web server.

/** Operation error: an HTTP-shaped body, which other callers flatten with `opErrorMessage`. */
export type OpError = {
  ok: false;
  status: 400 | 403 | 404 | 409 | 502 | 504;
  body: { error: string } | { errors: string[] };
};
/** Operation result: `ok` plus op-specific data, or an error. */
export type Op<T extends object = {}> = ({ ok: true } & T) | OpError;

export function opFailure(status: OpError["status"], error: string): OpError {
  return { ok: false, status, body: { error } };
}

/** The error body as one message. */
export function opErrorMessage(op: Pick<OpError, "body">): string {
  return "error" in op.body ? op.body.error : op.body.errors.join("; ");
}

/** Formats zod issues as `path: message` strings for `{errors}` bodies. */
export function issueMessages(issues: readonly { path: readonly PropertyKey[]; message: string }[]): string[] {
  return issues.map((i) => (i.path.length ? `${i.path.map(String).join(".")}: ${i.message}` : i.message));
}
