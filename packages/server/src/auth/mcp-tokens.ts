import type { CreateMcpTokenBody, CreateMcpTokenResponse, McpTokenRow } from "@orch/protocol";
import { and, desc, eq, isNull } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { ulid } from "ulid";
import { schema } from "../db";
import type { AppDeps } from "../deps";
import { hashToken } from "../ws/runner";
import { type SessionUser, userFitsAuth } from "./session";

const { mcpTokens, users } = schema;

/** Makes a leaked token recognizable (e.g. to secret scanners) and tells it apart from a runner token. */
export const MCP_TOKEN_PREFIX = "orch_mcp_";
/** `lastUsedAt` is written at most this often per token, not on every request. */
export const LAST_USED_INTERVAL_MS = 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** `userId = NULL` is never true in SQL; null owns the tokens made with `auth.mode === "none"`. */
const ownedBy = (userId: string | null) => (userId === null ? isNull(mcpTokens.userId) : eq(mcpTokens.userId, userId));

/** Creates a token for `userId`; only its sha256 is stored, so the returned plaintext cannot be read again. */
export function createMcpToken(
  deps: Pick<AppDeps, "db">,
  userId: string | null,
  body: CreateMcpTokenBody,
  now = Date.now(),
): CreateMcpTokenResponse {
  const token = MCP_TOKEN_PREFIX + randomBytes(32).toString("base64url");
  const row: McpTokenRow = {
    id: ulid(),
    name: body.name,
    createdAt: now,
    lastUsedAt: null,
    expiresAt: body.expiresInDays === undefined ? null : now + body.expiresInDays * DAY_MS,
  };
  deps.db.insert(mcpTokens).values({ ...row, userId, tokenHash: hashToken(token) }).run();
  return { ...row, token };
}

/** The tokens of `userId`, newest first, expired ones included. */
export function listMcpTokens(deps: Pick<AppDeps, "db">, userId: string | null): McpTokenRow[] {
  return deps.db
    .select({
      id: mcpTokens.id,
      name: mcpTokens.name,
      createdAt: mcpTokens.createdAt,
      lastUsedAt: mcpTokens.lastUsedAt,
      expiresAt: mcpTokens.expiresAt,
    })
    .from(mcpTokens)
    .where(ownedBy(userId))
    .orderBy(desc(mcpTokens.createdAt), desc(mcpTokens.id))
    .all();
}

/** Deletes a token of `userId`; false when there is none with this id (also when it is somebody else's). */
export function revokeMcpToken(deps: Pick<AppDeps, "db">, userId: string | null, id: string): boolean {
  const deleted = deps.db
    .delete(mcpTokens)
    .where(and(eq(mcpTokens.id, id), ownedBy(userId)))
    .returning({ id: mcpTokens.id })
    .all();
  return deleted.length > 0;
}

/**
 * Authenticates a request to `/mcp` (and only there: `/api/*` and the WebSockets never call this) by its
 * `Authorization` header; null = unauthorized. With `auth.mode === "none"` everyone is let in without a user, like
 * `requireSession` does. Otherwise the header needs a known, unexpired Bearer token whose owner's user row exists and
 * still fits the auth mode, checked on every call, so a login removed from `allowedLogins` loses access at once.
 */
export function authenticateMcp(
  deps: Pick<AppDeps, "config" | "db">,
  authorization: string | undefined,
  now = Date.now(),
): { user: SessionUser | null } | null {
  const { auth } = deps.config;
  if (auth.mode === "none") return { user: null };
  const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? "")?.[1];
  if (!token?.startsWith(MCP_TOKEN_PREFIX)) return null;
  // The inner join drops tokens without an owner (made in mode `none`) and those whose user row is gone.
  const row = deps.db
    .select({ id: mcpTokens.id, lastUsedAt: mcpTokens.lastUsedAt, expiresAt: mcpTokens.expiresAt, userId: users.id, login: users.login })
    .from(mcpTokens)
    .innerJoin(users, eq(users.id, mcpTokens.userId))
    .where(eq(mcpTokens.tokenHash, hashToken(token)))
    .get();
  if (!row || (row.expiresAt !== null && row.expiresAt <= now)) return null;
  const user: SessionUser = { id: row.userId, login: row.login };
  if (!userFitsAuth(auth, user)) return null;
  if (row.lastUsedAt === null || now - row.lastUsedAt >= LAST_USED_INTERVAL_MS) {
    deps.db.update(mcpTokens).set({ lastUsedAt: now }).where(eq(mcpTokens.id, row.id)).run();
  }
  return { user };
}
