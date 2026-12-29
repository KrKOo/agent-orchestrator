import { ModelGuidance } from "@orch/protocol";
import { type Context, Hono } from "hono";
import type { AppDeps } from "../deps";
import {
  getModelGuidance,
  LEGACY_GUIDANCE_ROW_ROOM,
  legacyGuidanceSource,
  listLegacyModelGuidance,
  setModelGuidance,
} from "../model-guidance-ops";
import { bounded, toJson } from "../user-tools/bounded";
import { issueMessages, readJson } from "./util";

/** `/api/model-guidance`: the session user's global model guidance (owner null with `auth.mode === "none"`). */
export function modelGuidanceRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const owner = (c: Context) => c.get("user")?.id ?? null;

  app.get("/", (c) => c.json(getModelGuidance(deps, owner(c))));

  /** Bounded page of raw legacy per-profile guidance preserved when installing #163 consolidated profiles. */
  app.get("/legacy", (c) => {
    const out = listLegacyModelGuidance(deps, owner(c), c.req.query("after"));
    if (!out.ok) return c.json(out.body, out.status);
    const items = out.rows.map((row) => ({
      ...row,
      guidance: bounded(
        toJson(row.guidance),
        { source: legacyGuidanceSource(row.profileId), pointer: "/guidance" },
        LEGACY_GUIDANCE_ROW_ROOM,
      ),
    }));
    const last = out.rows.at(-1);
    return c.json({ items, more: out.more, ...(out.more && last ? { next: { after: last.profileId } } : {}) });
  });

  app.put("/", async (c) => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = ModelGuidance.safeParse(body.value);
    if (!parsed.success) return c.json({ errors: issueMessages(parsed.error.issues) }, 400);
    return c.json(setModelGuidance(deps, owner(c), parsed.data));
  });

  return app;
}
