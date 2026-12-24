import { createHmac, timingSafeEqual } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import type { Context, MiddlewareHandler } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { schema } from "../db";
import type { AppDeps } from "../deps";

export const SESSION_COOKIE = "orch_session";
export const SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
/** The single user of `auth.mode === "password"`; GitHub user ids are decimal, so it never clashes with one. */
export const PASSWORD_USER_ID = "password";

export interface SessionUser {
  id: string;
  login: string;
}

declare module "hono" {
  interface ContextVariableMap {
    /** Set by `requireSession`: the session user (GitHub or password login); null with `auth.mode === "none"`. */
    user: SessionUser | null;
  }
}

const SessionPayload = z.object({ uid: z.string(), login: z.string(), exp: z.number() });

function mac(secret: string, data: string): Buffer {
  return createHmac("sha256", secret).update(data).digest();
}

/** `<base64url(JSON {uid, login, exp})>.<base64url(HMAC-SHA256)>` */
export function signSession(secret: string, user: SessionUser, now = Date.now()): string {
  const data = Buffer.from(JSON.stringify({ uid: user.id, login: user.login, exp: now + SESSION_TTL_MS })).toString("base64url");
  return `${data}.${mac(secret, data).toString("base64url")}`;
}

/** The signed user, or null for a malformed, tampered or expired value. */
export function verifySession(secret: string, value: string, now = Date.now()): SessionUser | null {
  const dot = value.indexOf(".");
  if (dot <= 0) return null;
  const data = value.slice(0, dot);
  const sig = Buffer.from(value.slice(dot + 1), "base64url");
  const expected = mac(secret, data);
  if (sig.length !== expected.length || !timingSafeEqual(sig, expected)) return null;
  let payload: z.infer<typeof SessionPayload>;
  try {
    payload = SessionPayload.parse(JSON.parse(Buffer.from(data, "base64url").toString("utf8")));
  } catch {
    return null;
  }
  if (payload.exp <= now) return null;
  return { id: payload.uid, login: payload.login };
}

export function loginAllowed(allowedLogins: string[], login: string): boolean {
  return allowedLogins.some((l) => l.toLowerCase() === login.toLowerCase());
}

/**
 * Inserts or refreshes the user row; a stale row holding the same (renamed-away) login is dropped. The password user
 * keeps its id under every configured username, so unless its row already has this username its MCP tokens are deleted:
 * `authenticateMcp` checks the row's login, and tokens of an earlier username must stay as invalid as its cookies. A
 * GitHub id is one account whatever its login, so a renamed GitHub user keeps the tokens.
 */
export function upsertUser(deps: Pick<AppDeps, "db">, user: SessionUser): void {
  const { mcpTokens, users } = schema;
  deps.db.transaction((tx) => {
    if (user.id === PASSWORD_USER_ID) {
      const stored = tx.select({ login: users.login }).from(users).where(eq(users.id, user.id)).get();
      if (stored?.login !== user.login) tx.delete(mcpTokens).where(eq(mcpTokens.userId, user.id)).run();
    }
    tx.delete(users)
      .where(and(eq(users.login, user.login), ne(users.id, user.id)))
      .run();
    tx.insert(users)
      .values({ id: user.id, login: user.login, createdAt: Date.now() })
      .onConflictDoUpdate({ target: users.id, set: { login: user.login } })
      .run();
  });
}

/**
 * Whether a user may still act under the current auth config: GitHub mode needs a still-allowed GitHub login (never
 * the password user), password mode needs the password user under the configured username. False with
 * `auth.mode === "none"`, which has no users. Sessions and MCP tokens both need it to hold for the stored user row, so
 * whoever has a session can also use a token.
 */
export function userFitsAuth(auth: AppDeps["config"]["auth"], user: SessionUser): boolean {
  if (auth.mode === "none") return false;
  return auth.mode === "github"
    ? user.id !== PASSWORD_USER_ID && loginAllowed(auth.allowedLogins, user.login)
    : user.id === PASSWORD_USER_ID && user.login === auth.username;
}

/**
 * The logged-in user behind the request's `orch_session` cookie, or null when it is absent/invalid, the user row
 * is gone, or the user does not fit the auth mode (`userFitsAuth`: a renamed username invalidates old cookies; a
 * GitHub cookie signed with a reused secret is refused). The login of the user row must fit as well as the cookie's:
 * a later login may have changed it to one that is no longer accepted. The two may differ, so a renamed GitHub user
 * keeps older sessions while both logins are allowed. Always null with `auth.mode === "none"`.
 */
export function sessionUser(deps: Pick<AppDeps, "config" | "db">, c: Context): SessionUser | null {
  const auth = deps.config.auth;
  if (auth.mode === "none") return null;
  const cookie = getCookie(c, SESSION_COOKIE);
  const user = cookie ? verifySession(auth.sessionSecret, cookie) : null;
  if (!user || !userFitsAuth(auth, user)) return null;
  const { users } = schema;
  const row = deps.db.select({ id: users.id, login: users.login }).from(users).where(eq(users.id, user.id)).get();
  return row && userFitsAuth(auth, row) ? user : null;
}

/** `/api/*` guard: with GitHub or password auth a valid session is required (401 otherwise); sets `c.var.user`. */
export function requireSession(deps: Pick<AppDeps, "config" | "db">): MiddlewareHandler {
  return async (c, next) => {
    if (deps.config.auth.mode === "none") {
      c.set("user", null);
      return next();
    }
    const user = sessionUser(deps, c);
    if (!user) return c.json({ error: "unauthorized" }, 401);
    c.set("user", user);
    return next();
  };
}

function cookieOptions(deps: Pick<AppDeps, "config">) {
  return {
    httpOnly: true,
    secure: deps.config.publicUrl.startsWith("https:"),
    sameSite: "Lax" as const,
    path: "/",
  };
}

export function setSessionCookie(c: Context, deps: Pick<AppDeps, "config">, secret: string, user: SessionUser): void {
  setCookie(c, SESSION_COOKIE, signSession(secret, user), { ...cookieOptions(deps), maxAge: SESSION_TTL_MS / 1000 });
}

export function clearSessionCookie(c: Context, deps: Pick<AppDeps, "config">): void {
  deleteCookie(c, SESSION_COOKIE, cookieOptions(deps));
}
