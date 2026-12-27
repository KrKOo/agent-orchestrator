import { ModelProfileBody } from "@orch/protocol";
import { type Context, Hono } from "hono";
import type { AppDeps } from "../deps";
import {
  createModelProfile,
  deleteModelProfile,
  listModelProfiles,
  setDefaultModelProfile,
  updateModelProfile,
} from "../model-profile-ops";
import { issueMessages, opError, readJson } from "./util";

/** `/api/model-profiles`: the session user's own profiles (owner null with `auth.mode === "none"`). */
export function modelProfileRoutes(deps: AppDeps): Hono {
  const app = new Hono();
  const owner = (c: Context) => c.get("user")?.id ?? null;

  /** The profile in the request body, or the 400 response. */
  const readProfile = async (c: Context): Promise<ModelProfileBody | Response> => {
    const body = await readJson(c);
    if (!body.ok) return body.response;
    const parsed = ModelProfileBody.safeParse(body.value);
    return parsed.success ? parsed.data : c.json({ errors: issueMessages(parsed.error.issues) }, 400);
  };

  app.get("/", (c) => c.json(listModelProfiles(deps, owner(c))));

  app.post("/", async (c) => {
    const profile = await readProfile(c);
    return profile instanceof Response ? profile : c.json(createModelProfile(deps, owner(c), profile), 201);
  });

  app.put("/:id", async (c) => {
    const profile = await readProfile(c);
    if (profile instanceof Response) return profile;
    const out = updateModelProfile(deps, owner(c), c.req.param("id")!, profile);
    return out.ok ? c.json(out.profile) : opError(c, out);
  });

  app.delete("/:id", (c) => {
    const out = deleteModelProfile(deps, owner(c), c.req.param("id")!);
    return out.ok ? c.body(null, 204) : opError(c, out);
  });

  app.post("/:id/default", (c) => {
    const out = setDefaultModelProfile(deps, owner(c), c.req.param("id")!);
    return out.ok ? c.json(out.profile) : opError(c, out);
  });

  return app;
}
