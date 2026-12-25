// Assistant stream `WS /api/assistant/conversations/:id/stream?afterSeq=N`: registered before the REST sub-app like the
// task stream, with the same checks and close codes. Frames are JSON arrays of `AssistantStreamItem`, backlog first.
import type { Hono } from "hono";
import { upgradeWebSocket } from "hono/bun";
import { AssistantError } from "../assistant/service";
import { sessionUser } from "../auth/session";
import type { AppDeps } from "../deps";
import { originAllowed } from "./browser";

export function registerAssistantStream(app: Hono, deps: AppDeps): void {
  app.get(
    "/api/assistant/conversations/:id/stream",
    upgradeWebSocket((c) => {
      const id = c.req.param("id")!;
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
          try {
            const sub = deps.assistant.subscribe(user?.id ?? null, id, afterSeq, (item) => ws.send(JSON.stringify([item])));
            unsubscribe = sub.unsubscribe;
            ws.send(JSON.stringify(sub.backlog));
          } catch (err) {
            if (!(err instanceof AssistantError)) throw err;
            // Somebody else's conversation and a missing one look the same.
            ws.close(4404, "conversation not found");
          }
        },
        onClose() {
          unsubscribe?.();
          unsubscribe = null;
        },
      };
    }),
  );
}
