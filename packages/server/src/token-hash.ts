import { createHash } from "node:crypto";

/** What the server stores of a runner or MCP token instead of the token itself. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}
