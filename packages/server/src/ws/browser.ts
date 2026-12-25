import type { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import type { AppDeps } from "../deps";
import { eventsAfter } from "../run-queries";
import { sessionUser } from "../auth/session";

export { eventsAfter } from "../run-queries";

/** Only same-origin browsers (or clients sending no Origin) may subscribe, in every auth mode. */
export function originAllowed(deps: Pick<AppDeps, "config">, origin: string | undefined): boolean {
  return origin === undefined || origin === deps.config.publicUrl;
}

export function registerBrowserWs(app: Hono, deps: AppDeps): void {
  app.get(
    "/api/runs/:id/stream",
    upgradeWebSocket((c) => {
      const runId = c.req.param("id")!;
      const afterSeq = Math.max(0, Number(c.req.query("afterSeq") ?? 0) || 0);
      const allowed = originAllowed(deps, c.req.header("origin"));
      const user = sessionUser(deps, c);
      const authorized = deps.config.auth.mode === "none" || user !== null;
      let unsubscribe: (() => void) | null = null;
      return {
        onOpen(_evt, ws) {
          if (!allowed) {
            ws.close(4403, "origin not allowed");
            return;
          }
          if (!authorized) {
            ws.close(4401, "unauthorized");
            return;
          }
          const run = deps.runs.get(runId);
          // An assistant's run is a private chat: for anyone but its owner it does not exist.
          if (!run || (run.role === "assistant" && !deps.assistant.ownsRun(run, user?.id ?? null))) {
            ws.close(4404, "run not found");
            return;
          }
          // DB reads and publishes are synchronous, so nothing can slip between the replay and the subscription.
          // Every message is a JSON array of events; the backlog goes out as one message so a page refresh
          // renders the whole history in a single pass instead of event by event.
          const backlog = eventsAfter(deps, runId, afterSeq);
          let last = backlog.at(-1)?.seq ?? afterSeq;
          if (backlog.length > 0) ws.send(JSON.stringify(backlog));
          unsubscribe = deps.hub.subscribe(runId, (ev) => {
            if (ev.seq <= last) return;
            last = ev.seq;
            ws.send(JSON.stringify([ev]));
          });
        },
        onClose() {
          unsubscribe?.();
          unsubscribe = null;
        },
      };
    }),
  );
}
