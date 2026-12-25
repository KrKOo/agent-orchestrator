import {
  PR_DIFF_PATH,
  pullRequestInputOf,
  UNTRUSTED_PREAMBLE,
  unwrapUntrustedText,
  wrapUntrustedText,
  type FlowDefinition,
  type PullRequestInput,
  type RunDefinition,
  type RunOverrides,
  type RunStatus,
  type Trigger,
} from "@orch/protocol";
import { ulid } from "ulid";
import { schema } from "./db";
import type { AppDeps } from "./deps";
import type { PullRequestInfo } from "./github/api";

const { runs, runSteps } = schema;

export interface RunOrigin {
  triggerKind: "manual" | "github";
  createdBy?: string | null;
  /** App installation for token scoping, when known (webhook runs). */
  installationId?: number;
  /** Webhook dedupe: one run per flow/PR/head. Manual runs pass no key. */
  dedupeKey?: string;
  /** Initial run status; `awaiting_approval` for fork PRs under `require_approval`. */
  status?: RunStatus;
  /** Task runs only: the owning task, the run's role in it, and the child-run handler/overrides. */
  taskId?: string;
  role?: "manager" | "worker" | "assistant";
  /** Assistant runs only: the conversation they answer. */
  conversationId?: string;
  /** Task child runs: who answers interventions and permission requests. */
  interventionHandler?: "user" | "manager";
  /** Task child runs: workspace/push overrides sent with `job.assign`. */
  overrides?: RunOverrides;
}

/**
 * Initial status of a PR run under the flow's `forkPolicy`, or null when the policy skips it. Only
 * PR-triggered flows have a policy; other flows run fork PRs as queued.
 */
export function initialPullRunStatus(trigger: Trigger, untrustedSource: boolean): RunStatus | null {
  if (!untrustedSource || trigger.kind !== "github_pull_request") return "queued";
  switch (trigger.forkPolicy) {
    case "skip":
      return null;
    case "require_approval":
      return "awaiting_approval";
    case "run":
      return "queued";
  }
}

/** Resolved value of a `github_pull_request` input; title and body are wrapped as untrusted text. */
export function pullRequestInput(pr: PullRequestInfo): PullRequestInput {
  return {
    url: pr.url,
    repo: pr.repo,
    number: pr.number,
    title: wrapUntrustedText(pr.title),
    body: wrapUntrustedText(pr.body),
    baseSha: pr.baseSha,
    headSha: pr.headSha,
    diffPath: PR_DIFF_PATH,
  };
}

/** Manual naming chosen at creation: a fixed name, or `autoName` to have the runner's model pick one. */
export interface RunName {
  /** User-provided display name; takes precedence (mutually exclusive with `autoName`). */
  name?: string;
  /** Ask the assigned runner's model to generate a name from the inputs. */
  autoName?: boolean;
}

/** Max characters of one untrusted input value quoted in the naming prompt. */
const NAME_PROMPT_VALUE_MAX = 200;

/**
 * Composes the headless prompt the runner runs to name the run: flow name plus one line per input.
 * GitHub titles and text inputs are untrusted data, so each is wrapped exactly once, clipped before
 * wrapping so a cut never drops a closing tag; the instruction pins the answer to a short name so
 * models do not narrate.
 */
export function runNamePrompt(def: Pick<FlowDefinition, "name" | "inputs">, inputs: Record<string, unknown>): string {
  const lines: string[] = [UNTRUSTED_PREAMBLE, `Flow: ${def.name}`];
  for (const input of def.inputs) {
    const value = inputs[input.key];
    // `ref` (repo#number and GitHub's URL) is server-resolved; only `text` is untrusted.
    let ref = "";
    let text: string;
    if (input.type === "github_issue" || input.type === "github_pull_request") {
      if (typeof value !== "object" || value === null) continue;
      const v = value as { title?: unknown; url?: unknown; repo?: unknown; number?: unknown };
      if (typeof v.title !== "string" || typeof v.url !== "string" || typeof v.repo !== "string" || typeof v.number !== "number") continue;
      ref = `${v.repo}#${v.number} (${v.url}) `;
      // PR titles are stored wrapped (`pullRequestInput`); unwrap so every title is clipped and wrapped once.
      text = unwrapUntrustedText(v.title);
    } else if (typeof value === "string" && value.trim()) {
      text = value.trim();
    } else if (typeof value === "number" || typeof value === "boolean") {
      text = String(value);
    } else {
      continue;
    }
    const clipped = text.length > NAME_PROMPT_VALUE_MAX ? `${text.slice(0, NAME_PROMPT_VALUE_MAX)}…` : text;
    lines.push(`${input.label || input.key}: ${ref}${wrapUntrustedText(clipped)}`);
  }
  lines.push(
    "Reply with a short human-readable name for this run only (max 6 words, no quotes, no explanation, no list).",
  );
  return lines.join("\n");
}

/**
 * Inserts a run of `flow` with resolved `inputs` and one pending row per step. A flow with a pull request
 * input yields an untrusted run whose `runs.github` pins that PR (checkout, check run, review, per-repo cap).
 * Returns the run id, or null when the insert lost a dedupe race.
 */
export function insertRun(
  deps: Pick<AppDeps, "db">,
  flow: { id: string; version: number; definition: RunDefinition },
  inputs: Record<string, unknown>,
  origin: RunOrigin,
  name: RunName = {},
): string | null {
  // No flow can have this workspace (`FlowDefinition`), and nothing but the assistant may run without a repository.
  if ((flow.definition.workspace.kind === "empty") !== (origin.role === "assistant" && origin.conversationId !== undefined)) {
    throw new Error("An empty workspace is for assistant runs only, and they have no other");
  }
  const prDef = pullRequestInputOf(flow.definition);
  const pr = prDef ? (inputs[prDef.key] as PullRequestInput) : undefined;
  const id = ulid();
  const inserted = deps.db.transaction((tx) => {
    const rows = tx
      .insert(runs)
      .values({
        id,
        flowId: flow.id,
        flowVersion: flow.version,
        definition: flow.definition,
        inputs,
        status: origin.status ?? "queued",
        trust: pr ? "untrusted" : "owner",
        triggerKind: origin.triggerKind,
        ...(origin.dedupeKey !== undefined ? { dedupeKey: origin.dedupeKey } : {}),
        createdBy: origin.createdBy ?? null,
        ...(pr
          ? {
              github: {
                ...(origin.installationId !== undefined ? { installationId: origin.installationId } : {}),
                repo: pr.repo,
                number: pr.number,
                headSha: pr.headSha,
                baseSha: pr.baseSha,
              },
            }
          : {}),
        createdAt: Date.now(),
        name: name.name ?? null,
        autoName: name.autoName ?? false,
        ...(origin.taskId !== undefined ? { taskId: origin.taskId } : {}),
        ...(origin.role !== undefined ? { role: origin.role } : {}),
        ...(origin.conversationId !== undefined ? { conversationId: origin.conversationId } : {}),
        ...(origin.interventionHandler !== undefined ? { interventionHandler: origin.interventionHandler } : {}),
        ...(origin.overrides !== undefined ? { overrides: origin.overrides } : {}),
      })
      .onConflictDoNothing()
      .returning({ id: runs.id })
      .all();
    if (rows.length === 0) return false;
    tx.insert(runSteps)
      .values(flow.definition.steps.map((s, idx) => ({ runId: id, stepId: s.id, idx, status: "pending" as const })))
      .run();
    return true;
  });
  return inserted ? id : null;
}
