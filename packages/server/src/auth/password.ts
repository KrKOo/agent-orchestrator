import { LoginBody, type MeResponse } from "@orch/protocol";
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { issueMessages, readJson } from "../api/util";
import type { AppDeps } from "../deps";
import { clearSessionCookie, setSessionCookie, upsertUser } from "./session";
import { PASSWORD_USER_ID, type SessionUser } from "./users";

const sha256 = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** First lockout after a failed login; each further consecutive failure doubles it, up to the max. */
export const LOGIN_THROTTLE_BASE_MS = 250;
export const LOGIN_THROTTLE_MAX_MS = 15_000;

/**
 * `/auth/login` (GET → web login form, POST → credentials), `/auth/logout`; only mounted with `auth.mode === "password"`.
 * `now` is the throttle's clock (tests inject one).
 */
export function passwordRoutes(deps: AppDeps, now: () => number = Date.now): Hono {
  const app = new Hono();
  const { auth } = deps.config;
  if (auth.mode !== "password") throw new Error("password login needs auth.mode password");
  // Comparing fixed-length digests keeps timingSafeEqual from exiting early or leaking the secrets' lengths.
  const username = sha256(auth.username);
  const password = sha256(auth.password);
  // Brute-force throttle: one global counter, not per client, because there is a single account to guess and
  // client IPs depend on proxy configuration. After a failure every attempt is refused (429) until the delay passes.
  let failures = 0;
  let blockedUntil = 0;

  // `redirectToLogin()` and the streams' 4401 close send the browser here; the form is a web route.
  app.get("/login", (c) => c.redirect("/login", 302));

  app.post("/login", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = LoginBody.safeParse(body.value);
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    // From here to the counter update nothing awaits, so concurrent requests cannot all pass the check.
    const t = now();
    if (t < blockedUntil) {
      c.header("Retry-After", String(Math.ceil((blockedUntil - t) / 1000)));
      return c.json({ error: "too many login attempts" }, 429);
    }
    // Both comparisons always run, so the response time does not reveal which field was wrong.
    const userOk = timingSafeEqual(sha256(parsed.data.username), username);
    const passwordOk = timingSafeEqual(sha256(parsed.data.password), password);
    if (!(userOk && passwordOk)) {
      failures += 1;
      blockedUntil = t + Math.min(LOGIN_THROTTLE_BASE_MS * 2 ** (failures - 1), LOGIN_THROTTLE_MAX_MS);
      console.warn(`[auth] password login rejected (${failures} consecutive failures)`);
      return c.json({ error: "invalid credentials" }, 401);
    }
    failures = 0;
    blockedUntil = 0;
    const user: SessionUser = { id: PASSWORD_USER_ID, login: auth.username };
    upsertUser(deps, user);
    setSessionCookie(c, deps, auth.sessionSecret, user);
    console.log(`[auth] ${user.login} logged in`);
    const me: MeResponse = { authMode: "password", user };
    return c.json(me);
  });

  app.post("/logout", (c) => {
    clearSessionCookie(c, deps);
    return c.body(null, 204);
  });

  return app;
}
