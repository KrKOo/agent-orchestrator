import { ModelProfileBody, type ModelProfileRow } from "@orch/protocol";
import { z } from "zod";
import {
  createModelProfile,
  deleteModelProfile,
  listModelProfiles,
  setDefaultModelProfile,
  updateModelProfile,
} from "../model-profile-ops";
import { modelProfileDocument, show, SOURCES } from "./documents";
import { AFTER_TEXT, defineTool, page, ROW_ROOM, rowsAfter, unwrap, type UserToolContext } from "./tool";

const ProfileId = z.string().min(1).describe("Model profile id");
const PROFILE_FIELDS = [
  "name",
  "managerModel",
  "implementation",
  "review",
  "light",
  "pool",
  "implementationPool",
  "reviewPool",
  "lightPool",
  "modelGuidance",
];

const owner = ({ user }: UserToolContext) => user?.id ?? null;
const showProfile = (profile: ModelProfileRow) => show(modelProfileDocument(profile), SOURCES.modelProfile(profile.id), ROW_ROOM);

export const PROFILE_TOOLS = [
  defineTool({
    name: "list_model_profiles",
    description:
      "List your model profiles, oldest first: named sets of models for tasks, with fixed models, shared and per-purpose pools, and modelGuidance user observations (speed, capability, best use; not live benchmark data). taskModels is what a task takes from the profile: its fields belong into settings of create_task, or as a whole into models of update_task. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["listModelProfiles"],
    args: z.object({ after: z.string().optional().describe(AFTER_TEXT) }),
    run: (ctx, { after }) => {
      const { items, ...rest } = page(rowsAfter(listModelProfiles(ctx.deps, owner(ctx)), after), showProfile, (p) => ({ after: p.id }));
      return { profiles: items, ...rest };
    },
  }),
  defineTool({
    name: "create_model_profile",
    description:
      "Create a model profile: the manager's model, a fixed model or the manager's choice for each purpose, the shared pool and optional per-purpose pools (implementationPool, reviewPool, lightPool: null for any model, omitted to inherit the shared pool), and optional modelGuidance entries with your own speed, capability and best-use observations (not live benchmark data). get_catalog has the model ids. Your first profile becomes the default.",
    webMethods: ["createModelProfile"],
    complete: PROFILE_FIELDS,
    args: ModelProfileBody,
    run: (ctx, body) => showProfile(createModelProfile(ctx.deps, owner(ctx), body)),
  }),
  defineTool({
    name: "update_model_profile",
    description:
      "Replace a model profile as a whole, including its per-purpose pools and modelGuidance. Existing tasks keep the models they have; update_task with models switches them.",
    destructive: true,
    webMethods: ["updateModelProfile"],
    complete: PROFILE_FIELDS,
    args: ModelProfileBody.safeExtend({ profileId: ProfileId }),
    run: (ctx, { profileId, ...body }) => showProfile(unwrap(updateModelProfile(ctx.deps, owner(ctx), profileId, body)).profile),
  }),
  defineTool({
    name: "delete_model_profile",
    description: "Delete a model profile. Existing tasks keep its models. When it was the default, your oldest remaining profile becomes the default.",
    destructive: true,
    webMethods: ["deleteModelProfile"],
    args: z.object({ profileId: ProfileId }),
    run: (ctx, { profileId }) => {
      unwrap(deleteModelProfile(ctx.deps, owner(ctx), profileId));
      return { ok: true };
    },
  }),
  defineTool({
    name: "set_default_model_profile",
    description: "Make a model profile the one preselected for new tasks in the web UI.",
    webMethods: ["setDefaultModelProfile"],
    args: z.object({ profileId: ProfileId }),
    run: (ctx, { profileId }) => showProfile(unwrap(setDefaultModelProfile(ctx.deps, owner(ctx), profileId)).profile),
  }),
];
