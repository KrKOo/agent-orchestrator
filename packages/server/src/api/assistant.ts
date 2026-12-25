// Assistant REST (`/api/assistant`): thin handlers over `AssistantService`, always for the session's user.
import { PostAssistantMessageBody, SetAssistantModelBody } from "@orch/protocol";
import { type Context, Hono } from "hono";
import type { z } from "zod";
import { AssistantError } from "../assistant/service";
import type { AppDeps } from "../deps";
import { issueMessages, readJson } from "./util";

const STATUS = { not_found: 404, ended: 409, conflict: 409, unavailable: 503 } as const;

export function assistantRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const service = deps.assistant;
  const userId = (c: Context) => c.get("user")?.id ?? null;

  const answer = async (c: Context, handle: () => Response | Promise<Response>): Promise<Response> => {
    try {
      return await handle();
    } catch (err) {
      if (!(err instanceof AssistantError)) throw err;
      return c.json({ error: err.message }, STATUS[err.code]);
    }
  };
  const parsed = async <S extends z.ZodType>(c: Context, schema: S, handle: (body: z.output<S>) => Response | Promise<Response>) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const out = schema.safeParse(body.value);
    return out.success ? answer(c, () => handle(out.data)) : c.json({ errors: issueMessages(out.error.issues) }, 400);
  };

  /** The user's open conversation, created on the first call. */
  app.get("/conversation", (c) => c.json(service.current(userId(c))));
  /** "New chat". */
  app.post("/conversations", (c) => c.json(service.newConversation(userId(c)), 201));
  app.get("/conversations/:id", (c) => answer(c, () => c.json(service.detail(userId(c), c.req.param("id")))));

  app.post("/conversations/:id/messages", (c) =>
    parsed(c, PostAssistantMessageBody, (body) => c.json(service.post(userId(c), c.req.param("id"), { ...body, channel: "web" }), 201)),
  );
  app.post("/conversations/:id/stop", (c) =>
    answer(c, () => {
      service.stop(userId(c), c.req.param("id"));
      return c.json({ ok: true });
    }),
  );
  app.put("/conversations/:id/model", (c) =>
    parsed(c, SetAssistantModelBody, async ({ model }) => c.json(await service.setModel(userId(c), c.req.param("id"), model))),
  );
  /** Answers once the action is claimed; its result comes through the stream. */
  app.post("/conversations/:id/actions/:actionId/confirm", (c) =>
    answer(c, () => c.json(service.confirm(userId(c), c.req.param("id"), c.req.param("actionId")))),
  );
  app.post("/conversations/:id/actions/:actionId/reject", (c) =>
    answer(c, () => c.json(service.reject(userId(c), c.req.param("id"), c.req.param("actionId")))),
  );

  return app;
}
