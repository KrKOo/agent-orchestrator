// Who may act under the auth config. Free of Hono, so what serves no HTTP can check it too.
import type { AppDeps } from "../deps";

/** The single user of `auth.mode === "password"`; GitHub user ids are decimal, so it never clashes with one. */
export const PASSWORD_USER_ID = "password";

export interface SessionUser {
  id: string;
  login: string;
}

export function loginAllowed(allowedLogins: string[], login: string): boolean {
  return allowedLogins.some((l) => l.toLowerCase() === login.toLowerCase());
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
