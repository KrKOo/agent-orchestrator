import type { FsListResult } from "@orch/protocol";
import { z } from "zod";
import { CreateRunnerBody, deleteRunner, listRunnerDirectory, listRunners, runnerDependents, registerRunner } from "../runner-ops";
import { currentUser, giteaInfo } from "../server-info";
import { fitEnd, RESULT_MAX, textOf, toJson, valueAt, versionOf } from "./bounded";
import { catalogDocument, loadDocument, show, SOURCES } from "./documents";
import { target } from "./summary";
import { AFTER_TEXT, defineTool, page, ROW_ROOM, rowsAfter, unwrap, UserToolError } from "./tool";

const RunnerId = z.string().min(1).describe("Runner id");
/** Characters of one `read_text` page as JSON; the rest is for the fields around the text. */
const TEXT_ROOM = 45_000;

export const SERVER_TOOLS = [
  defineTool({
    name: "get_current_user",
    description: "Get who you act as (null: the server has no logins) and how the server authenticates users.",
    readOnly: true,
    webMethods: ["me"],
    assistant: "auto",
    args: z.object({}),
    run: ({ deps, user }) => currentUser(deps, user),
  }),
  defineTool({
    name: "get_gitea_info",
    description: "Get the URL and organization of the server's Gitea, or null when none is configured.",
    readOnly: true,
    webMethods: ["gitea"],
    assistant: "auto",
    args: z.object({}),
    run: ({ deps }) => giteaInfo(deps),
  }),
  defineTool({
    name: "get_catalog",
    description: "Get what online runners offer: skills, commands and model ids.",
    readOnly: true,
    webMethods: ["catalog"],
    assistant: "auto",
    args: z.object({}),
    run: (ctx) => show(catalogDocument(ctx), SOURCES.catalog, RESULT_MAX),
  }),
  defineTool({
    name: "list_runners",
    description:
      "List the runners, the hosts that execute runs, with their state, labels and capabilities. When more is true, repeat the call with the fields of next.",
    readOnly: true,
    webMethods: ["listRunners"],
    assistant: "auto",
    args: z.object({ after: z.string().optional().describe(AFTER_TEXT) }),
    run: ({ deps }, { after }) => {
      const { items, ...rest } = page(rowsAfter(listRunners(deps), after), (r) => show(r, SOURCES.runner(r.id), ROW_ROOM), (r) => ({ after: r.id }));
      return { runners: items, ...rest };
    },
  }),
  defineTool({
    name: "create_runner_token",
    description:
      "Register a new runner. Returns its id and its access token, which is shown only this once: the runner's configuration needs it.",
    webMethods: ["createRunnerToken"],
    assistant: "excluded",
    args: CreateRunnerBody,
    run: ({ deps, user }, body) => registerRunner(deps.db, { ...body, ownerUserId: user?.id ?? null }),
  }),
  defineTool({
    name: "delete_runner",
    description: "Delete a runner for good: its token stops working, and the runs it holds, or that only it could continue, fail.",
    destructive: true,
    webMethods: ["deleteRunner"],
    assistant: "confirm",
    args: z.object({ runnerId: RunnerId }),
    summary: ({ deps, user }, { runnerId }) => {
      const runner = listRunners(deps).find((r) => r.id === runnerId);
      if (!runner) throw new UserToolError("Runner not found");
      const { held, queued, ownChat } = runnerDependents(deps, runnerId, user?.id ?? null);
      return [
        `Delete runner ${target(runner.name, runner.id)} for good. Its token stops working.`,
        `It has ${held.length} running runs, which will fail.`,
        ...(queued.length === 0 ? [] : [`${queued.length} queued runs that only it can continue will fail too.`]),
        ...(ownChat ? ["It runs this assistant: the chat stops, and goes on only with another runner."] : []),
      ];
    },
    basis: ({ deps, user }, { runnerId }) => {
      if (!listRunners(deps).some((r) => r.id === runnerId)) return null;
      const { held, queued, ownChat } = runnerDependents(deps, runnerId, user?.id ?? null);
      // Together: a queued run the runner took meanwhile fails as the card says.
      return { runs: [...held, ...queued], ownChat };
    },
    // Runs end and chats idle out on their own; then the deletion does less than the card says. Only more outdates it.
    covers: (shown, now) => now.runs.every((id) => shown.runs.includes(id)) && (shown.ownChat || !now.ownChat),
    run: ({ deps }, { runnerId }) => {
      unwrap(deleteRunner(deps, runnerId));
      return { ok: true };
    },
  }),
  defineTool({
    name: "list_runner_directory",
    description:
      "List the subdirectories of a directory on an online runner's host, to find a workspace path. When more is true, repeat the call with the same path and the fields of next.",
    readOnly: true,
    webMethods: ["listFs"],
    assistant: "auto",
    args: z.object({
      runnerId: RunnerId,
      path: z.string().default("").describe("Absolute path inside the runner's allowed roots; empty lists the roots themselves"),
      after: z.string().optional().describe(AFTER_TEXT),
    }),
    run: async ({ deps }, { runnerId, path, after }) => {
      const { listing } = unwrap(await listRunnerDirectory(deps, runnerId, path));
      const entries = listing.entries.map((e) => ({ ...e, id: e.path }));
      const { items, ...rest } = page(
        rowsAfter(entries, after),
        ({ id: _, ...entry }): FsListResult["entries"][number] => entry,
        (e) => ({ after: e.id }),
      );
      return { path: listing.path, entries: items, ...rest };
    },
  }),
  defineTool({
    name: "read_text",
    description:
      "Read the rest of a value another tool cut. Pass the arguments its cut marker names. A string is returned as it is, anything else as its JSON text; joining the shown part and the pages gives the exact value. When more is true, repeat the call with the same source, pointer and version and the fields of next. Fails when the value changed since it was cut.",
    readOnly: true,
    assistant: "auto",
    args: z.object({
      source: z.string().min(1).describe("source from the cut marker"),
      pointer: z.string().describe("pointer from the cut marker"),
      offset: z.number().int().min(0).describe("offset from the cut marker, or from next of the previous page"),
      version: z.string().min(1).describe("version from the cut marker"),
    }),
    run: async (ctx, { source, pointer, offset, version }) => {
      const document = await loadDocument(ctx, source);
      const value = document === undefined ? undefined : valueAt(toJson(document), pointer);
      if (value === undefined) throw new UserToolError("There is no such value (anymore); repeat the call whose result was cut");
      const text = textOf(value);
      if (versionOf(text) !== version) throw new UserToolError("The value changed since it was cut; repeat the call whose result was cut");
      if (offset > text.length) throw new UserToolError(`offset: the text has only ${text.length} characters`);
      const end = fitEnd(text, offset, TEXT_ROOM);
      const more = end < text.length;
      return { text: text.slice(offset, end), length: text.length, more, ...(more ? { next: { offset: end } } : {}) };
    },
  }),
];
