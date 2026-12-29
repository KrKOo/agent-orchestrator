// The stored documents tool results are cut from. A cut marker names one of these sources, and `read_text` loads it
// again the same way, so both see the same value as long as it is unchanged.
import { type ModelProfileRow, type RunDetail, taskModelsOf } from "@orch/protocol";
import { getLegacyModelGuidanceRow, getModelGuidance, legacyGuidanceSource } from "../model-guidance-ops";
import { getModelProfile } from "../model-profile-ops";
import { runEventsAfter, runDetail } from "../run-queries";
import { getFlow } from "../flow-ops";
import { handoffPatch, HandoffError, taskHandoff } from "../handoff";
import { buildCatalog, listRunners } from "../runner-ops";
import { isTerminal } from "../runs";
import { taskRow } from "../rows";
import { type Address, bounded, type Json, toJson } from "./bounded";
import { unwrap, UserToolError, type UserToolContext } from "./tool";

const path = (...parts: (string | number)[]) => parts.map((p) => encodeURIComponent(p)).join("/");

export const SOURCES = {
  flow: (id: string) => path("flows", id),
  run: (id: string) => path("runs", id),
  runEvent: (runId: string, seq: number) => path("runs", runId, "events", seq),
  task: (id: string) => path("tasks", id),
  taskMessage: (taskId: string, seq: number) => path("tasks", taskId, "messages", seq),
  handoff: (taskId: string, upstream: string) => path("tasks", taskId, "handoff", upstream),
  patch: (taskId: string, upstream: string) => path("tasks", taskId, "patch", upstream),
  runner: (id: string) => path("runners", id),
  modelProfile: (id: string) => path("model-profiles", id),
  legacyGuidance: legacyGuidanceSource,
  modelGuidance: "model-guidance",
  catalog: "catalog",
};

/** `value`, stored as `source` (or at `pointer` in it), cut to `room` characters. */
export function show(value: unknown, source: string, room: number, pointer = ""): Json {
  const at: Address = { source, pointer };
  return bounded(toJson(value), at, room);
}

/** Largest patch a tool returns; the task page has larger ones. */
const PATCH_MAX_BYTES = 200_000;

/** The run with what the web UI learns from its event stream: the requests waiting for an answer, oldest first. */
export function runDocument({ deps }: UserToolContext, id: string) {
  const { detail } = unwrap(runDetail(deps, id));
  // First, so that no cut of a long run leaves them out.
  return { openRequests: openRequests(deps, detail), ...detail };
}

function openRequests(deps: UserToolContext["deps"], { run }: RunDetail) {
  // An ended run takes no more answers.
  if (isTerminal(run.status)) return { permissions: [], elicitations: [], interventions: [] };
  const view = <P extends object>(e: { stepId?: string; ts: number; payload: P }) => ({ stepId: e.stepId ?? null, ts: e.ts, ...e.payload });
  const open = deps.manager.openRequests(run.id);
  return {
    permissions: open.flatMap((e) => (e.type === "acp.permission_request" ? [view(e)] : [])),
    elicitations: deps.manager.openElicitations(run.id).map(view),
    interventions: open.flatMap((e) => (e.type === "intervention.request" ? [view(e)] : [])),
  };
}

export function taskDocument({ deps }: UserToolContext, id: string) {
  const task = deps.tasks.get(id);
  if (!task) throw new UserToolError("Task not found");
  return taskRow(task);
}

/** A profile of the caller, with what a task takes from it; global guidance is attached by task create/update. */
export function modelProfileDocument(profile: ModelProfileRow) {
  return { ...profile, taskModels: taskModelsOf(profile) };
}

/** The caller's global model guidance, shared by every profile. */
export function modelGuidanceDocument(ctx: UserToolContext) {
  return { guidance: getModelGuidance(ctx.deps, ctx.user?.id ?? null) };
}

export function catalogDocument({ deps }: UserToolContext) {
  return buildCatalog(listRunners(deps));
}

/** The patch as text, only when that loses nothing. */
export async function patchDocument(
  { deps }: UserToolContext,
  taskId: string,
  upstream: string,
): Promise<{ patch: string; patchFile: string; bytes: number }> {
  const { patch, patchFile } = await handoffPatch(deps, taskId, upstream);
  const bytes = patch.length;
  const instead = `Get it with "Take to GitHub" on the task page.`;
  if (bytes > PATCH_MAX_BYTES) throw new UserToolError(`The patch is ${bytes} bytes; a tool returns at most ${PATCH_MAX_BYTES}. ${instead}`);
  try {
    // `ignoreBOM` keeps a byte order mark in the text.
    return { patch: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(patch), patchFile, bytes };
  } catch {
    throw new UserToolError(`The patch (${bytes} bytes) is not valid UTF-8, so its text would not be exact. ${instead}`);
  }
}

/** The document `source` names, or undefined when there is none (anymore). */
export async function loadDocument(ctx: UserToolContext, source: string): Promise<unknown> {
  let parts: string[];
  try {
    parts = source.split("/").map(decodeURIComponent);
  } catch {
    return undefined;
  }
  const { deps } = ctx;
  const [root, id = "", kind, name = ""] = parts;
  try {
    switch (kind === undefined ? root : `${root}/${kind}`) {
      case "flows":
        return unwrap(getFlow(deps, id)).flow;
      case "runs":
        return runDocument(ctx, id);
      case "runs/events":
        return unwrap(runEventsAfter(deps, id, Number(name) - 1, 1)).events.find((e) => String(e.seq) === name);
      case "tasks":
        return taskDocument(ctx, id);
      case "tasks/messages":
        return deps.tasks.messages(id, Number(name) - 1).find((m) => String(m.seq) === name);
      case "tasks/handoff":
        return taskHandoff(deps, id, name);
      case "tasks/patch":
        return (await patchDocument(ctx, id, name)).patch;
      case "runners":
        return listRunners(deps).find((r) => r.id === id);
      case "model-profiles":
        return modelProfileDocument(unwrap(getModelProfile(deps, ctx.user?.id ?? null, id)).profile);
      case "model-guidance-legacy":
        return getLegacyModelGuidanceRow(deps, ctx.user?.id ?? null, id);
      case "model-guidance":
        return modelGuidanceDocument(ctx);
      case "catalog":
        return catalogDocument(ctx);
      default:
        return undefined;
    }
  } catch (err) {
    // A patch Gitea could not deliver is not gone, so its message is worth more than "changed".
    if (err instanceof UserToolError && kind !== "patch") return undefined;
    if (err instanceof HandoffError && err.status === 404) return undefined;
    throw err;
  }
}
