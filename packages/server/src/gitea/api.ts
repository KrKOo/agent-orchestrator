import type { CreateCommentResult, CreatePullRequestParams, CreatePullRequestResult, GitHubIssueInput } from "@orch/protocol";
import { z } from "zod";
import type { GitHubRef, PullStatus } from "../github/api";

/** Deadline of a request, body included: a hung instance must not hold a run's RPC forever. */
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_CHARS = 500;
/** Limits of a pull request's patch: Gitea computes it while the request waits, and it is held in memory. */
const DIFF_TIMEOUT_MS = 5 * 60_000;
const DIFF_MAX_BYTES = 50 * 1024 * 1024;
/** How every non-empty git patch starts. */
const DIFF_START = Buffer.from("diff --git ");
/** Gitea's default `MAX_RESPONSE_ITEMS`: it silently cuts larger pages down to it. */
const PAGE_SIZE = 50;
const MAX_PAGES = 60;
/** How often, and after which pause, `getPullStatus` re-reads a PR that is not mergeable (see there). */
const MERGEABLE_RECHECKS = 2;
const MERGEABLE_RECHECK_MS = 1_000;
/** How often `getSettledPullStatus` re-reads a `dirty` PR, and how many recheck pauses it waits before each. */
const DIRTY_RECHECKS = 2;
const DIRTY_RECHECK_PAUSES = 3;
/** Gitea has no draft flag: a title with one of its (default) work-in-progress prefixes marks the PR as a draft. */
const WIP_TITLE = /^\s*(WIP:|\[WIP\])/i;

export class GiteaError extends Error {
  /**
   * `status` is the HTTP status; 0 for network failures and timeouts. `code` is null for every other failure; only
   * `getPullDiff` tells a `timeout` apart.
   */
  constructor(
    message: string,
    readonly status: number,
    readonly code: "not_found" | "already_exists" | "timeout" | null = null,
  ) {
    super(message);
    this.name = "GiteaError";
  }
}

export interface GiteaRepo {
  private: boolean;
  defaultBranch: string;
  /** Browser URL, built by Gitea from its own ROOT_URL. */
  url: string;
}

export interface GiteaIssue extends GitHubIssueInput {
  /** Oldest first. `author` is null for a deleted account, `createdAt` is ISO 8601. */
  comments: { author: string | null; body: string; createdAt: string }[];
}

const RepoResponse = z.object({ private: z.boolean(), default_branch: z.string().min(1), html_url: z.url() });
/** A created issue or pull request. */
const NumberedResponse = z.object({ number: z.number().int().positive(), html_url: z.url() });
const IssueResponse = NumberedResponse.extend({ title: z.string(), body: z.string().nullish() });
/** Gitea sends `pull_request: null` for a plain issue. */
const IssueKindResponse = z.object({ pull_request: z.unknown().optional() });
const CommentResponse = z.object({ html_url: z.url() });
const CommentsResponse = z.array(
  z.object({ user: z.object({ login: z.string() }).nullish(), body: z.string().nullish(), created_at: z.string() }),
);
const PullResponse = NumberedResponse.extend({
  title: z.string(),
  state: z.string(),
  merged: z.boolean(),
  /** Absent before Gitea 1.22. */
  draft: z.boolean().optional(),
  mergeable: z.boolean(),
  merge_base: z.string().nullish(),
  merge_commit_sha: z.string().nullish(),
  /** `sha` is empty when the branch is gone. */
  head: z.object({ label: z.string(), ref: z.string(), sha: z.string(), repo: z.object({ full_name: z.string() }).nullish() }),
  base: z.object({ ref: z.string(), sha: z.string() }),
});
type PullResponse = z.infer<typeof PullResponse>;
const PullsPage = z.array(
  NumberedResponse.extend({
    id: z.number(),
    head: z.object({ ref: z.string(), repo: z.object({ full_name: z.string() }).nullish() }),
    base: z.object({ ref: z.string() }),
  }),
);
/** One commit status, the latest of its context. The state is in `status`, unlike GitHub's `state`. */
const CommitStatus = z.object({ id: z.number(), status: z.string(), context: z.string() });
type CommitStatus = z.infer<typeof CommitStatus>;
/** Without any status Gitea answers an empty object or `statuses: null`. */
const StatusPage = z.object({ statuses: z.array(CommitStatus).nullish() }).transform((r) => r.statuses ?? []);
const ReviewsPage = z.array(z.object({ id: z.number(), state: z.string(), official: z.boolean(), dismissed: z.boolean(), stale: z.boolean() }));
const BranchResponse = z.object({
  commit: z.object({ id: z.string().min(1) }),
  protected: z.boolean(),
  required_approvals: z.number(),
  enable_status_check: z.boolean(),
  status_check_contexts: z.array(z.string()).nullish(),
  user_can_merge: z.boolean(),
  /** Empty unless the token's user is an admin of the repository. */
  effective_branch_protection_name: z.string().nullish(),
});
const ProtectionResponse = z.object({
  block_on_outdated_branch: z.boolean(),
  block_on_rejected_reviews: z.boolean(),
  block_on_official_review_requests: z.boolean(),
  ignore_stale_approvals: z.boolean().optional(),
  require_signed_commits: z.boolean(),
  protected_file_patterns: z.string(),
});
const ErrorBody = z.object({ message: z.string() });

/** `owner/name` as encoded path segments; a dot segment would resolve to another endpoint. */
function repoPath(repo: string): string {
  const segments = repo.split("/");
  if (segments.length !== 2 || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new GiteaError(`Invalid Gitea repository "${repo}"`, 0);
  }
  return `/repos/${segments.map(encodeURIComponent).join("/")}`;
}

/** Encodes a ref or rule name for a URL path. Slashes of a branch stay separators, as Gitea routes them. */
function encodeName(name: string, keepSlashes: boolean): string {
  const segments = keepSlashes ? name.split("/") : [name];
  if (segments.some((s) => s === "" || s === "." || s === "..")) throw new GiteaError(`Invalid Gitea ref name "${name}"`, 0);
  return segments.map(encodeURIComponent).join("/");
}

/** The head is known to lack commits of the base. */
function isOutdated(pr: PullResponse): boolean {
  return !!pr.merge_base && pr.base.sha !== "" && pr.merge_base !== pr.base.sha;
}

/** Same precedence as `GitHubApi.getPullStatus`. A state this client does not know counts as pending, never as passed. */
function summarizeChecks(statuses: CommitStatus[]): PullStatus["checks"] {
  const failing: string[] = [];
  const pending: string[] = [];
  for (const { status, context } of statuses) {
    if (status === "failure" || status === "error") failing.push(context);
    else if (status !== "success" && status !== "warning" && status !== "skipped") pending.push(context);
  }
  if (failing.length > 0) return { state: "failure", failing, pending: [] };
  if (pending.length > 0) return { state: "pending", failing: [], pending };
  return { state: statuses.length > 0 ? "success" : "none", failing: [], pending: [] };
}

/** Whether a branch protection's required status checks pass. A required check that never reported does not. */
function requiredChecksPass(contexts: string[], statuses: CommitStatus[]): boolean {
  // Stricter than `summarizeChecks`: Gitea does not accept a `warning` for a required check.
  const passed = (s: CommitStatus) => s.status === "success" || s.status === "skipped";
  if (contexts.length === 0) return statuses.length > 0 && statuses.every(passed);
  // Contexts are globs whose `*` also crosses slashes, unlike Bun's; a leading `!` is no negation in Gitea.
  const flat = (text: string) => text.replaceAll("/", "\u0001");
  return contexts.every((context) => {
    const glob = new Bun.Glob(flat(context).replace(/^!/, "\\!"));
    const matching = statuses.filter((s) => s.context === context || glob.match(flat(s.context)));
    return matching.length > 0 && matching.every(passed);
  });
}

function isDraft(pr: PullResponse): boolean {
  return pr.draft ?? WIP_TITLE.test(pr.title);
}

/** The body of `res`, or null (and the download is stopped) when it is larger than `max` bytes. */
async function readBody(res: Response, max: number): Promise<Buffer<ArrayBuffer> | null> {
  if (Number(res.headers.get("content-length")) > max) {
    void res.body?.cancel().catch(() => {});
    return null;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (res.body) {
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  }
  return Buffer.concat(chunks, size);
}

function toRepo(r: z.infer<typeof RepoResponse>): GiteaRepo {
  return { private: r.private, defaultBranch: r.default_branch, url: r.html_url };
}

/**
 * The Gitea REST calls the server makes, all as the configured token's user. Methods `GitHubApi` has too take the
 * same parameters without its leading `token`, and return the same shapes.
 */
export class GiteaApi {
  constructor(
    /** Base URL without a trailing slash; may carry a path prefix. */
    private readonly url: string,
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly recheckMs = MERGEABLE_RECHECK_MS,
  ) {}

  /** Throws `GiteaError` `not_found` for a missing repository, and for one the token's user cannot see. */
  async getRepo(repo: string): Promise<GiteaRepo> {
    return toRepo(await this.request("GET", repoPath(repo), RepoResponse));
  }

  /**
   * Creates a repository in `org`; with `autoInit` it gets an initial commit, so `defaultBranch` exists right away.
   * Throws `GiteaError` `already_exists` when the name is taken.
   */
  async createOrgRepo(org: string, opts: { name: string; private: boolean; autoInit: boolean; defaultBranch: string }): Promise<GiteaRepo> {
    const created = await this.request("POST", `/orgs/${encodeURIComponent(org)}/repos`, RepoResponse, {
      name: opts.name,
      private: opts.private,
      auto_init: opts.autoInit,
      default_branch: opts.defaultBranch,
    });
    return toRepo(created);
  }

  /** `base: null` targets the default branch; `draft` prefixes the title with `WIP: ` unless it is marked already. */
  async createPullRequest(params: Omit<CreatePullRequestParams, "runId">): Promise<CreatePullRequestResult> {
    const base = params.base ?? (await this.getRepo(params.repo)).defaultBranch;
    const pull = await this.request("POST", `${repoPath(params.repo)}/pulls`, NumberedResponse, {
      head: params.head,
      base,
      title: params.draft && !WIP_TITLE.test(params.title) ? `WIP: ${params.title}` : params.title,
      body: params.body,
    });
    return { url: pull.html_url, number: pull.number };
  }

  /** An issue with its whole conversation (Gitea does not paginate the comments of one issue). */
  async getIssue(ref: GitHubRef): Promise<GiteaIssue> {
    const path = `${repoPath(ref.repo)}/issues/${ref.number}`;
    const [issue, comments] = await Promise.all([
      this.request("GET", path, IssueResponse),
      this.request("GET", `${path}/comments`, CommentsResponse),
    ]);
    return {
      url: issue.html_url,
      repo: ref.repo,
      number: issue.number,
      title: issue.title,
      body: issue.body ?? "",
      comments: comments.map((c) => ({ author: c.user?.login ?? null, body: c.body ?? "", createdAt: c.created_at })),
    };
  }

  async createIssue(repo: string, issue: { title: string; body: string }): Promise<{ url: string; number: number }> {
    const created = await this.request("POST", `${repoPath(repo)}/issues`, NumberedResponse, { title: issue.title, body: issue.body });
    return { url: created.html_url, number: created.number };
  }

  /** True when issue `number` of `repo` is a pull request (the issues API marks PRs with `pull_request`). */
  async isPullRequest(repo: string, number: number): Promise<boolean> {
    const issue = await this.request("GET", `${repoPath(repo)}/issues/${number}`, IssueKindResponse);
    return issue.pull_request !== undefined && issue.pull_request !== null;
  }

  /** Comments on an issue or pull request conversation (PRs share the issue comments API). */
  async createIssueComment(repo: string, number: number, body: string): Promise<CreateCommentResult> {
    const created = await this.request("POST", `${repoPath(repo)}/issues/${number}/comments`, CommentResponse, { body });
    return { url: created.html_url };
  }

  async getDefaultBranch(repo: string): Promise<string> {
    return (await this.getRepo(repo)).defaultBranch;
  }

  /** Head sha of `branch`, or null when it does not exist (404). */
  async getBranchSha(repo: string, branch: string): Promise<string | null> {
    try {
      return (await this.getBranch(repo, branch)).commit.id;
    } catch (err) {
      if (err instanceof GiteaError && err.code === "not_found") return null;
      throw err;
    }
  }

  /** Creates `branch` at `sha`; resolves when the branch exists already (a concurrent creation). */
  async createBranch(repo: string, branch: string, sha: string): Promise<void> {
    try {
      await this.request("POST", `${repoPath(repo)}/branches`, z.unknown(), { new_branch_name: branch, old_ref_name: sha });
    } catch (err) {
      // Gitea also answers 409 for a tag of that name and for a branch that is a path prefix of it.
      if (err instanceof GiteaError && err.status === 409 && (await this.getBranchSha(repo, branch)) !== null) return;
      throw err;
    }
  }

  /**
   * PR state with GitHub's `mergeable`/`mergeableState` semantics, plus the commit statuses of the head.
   *
   * Gitea's `mergeable` is one boolean, false for a conflict but also while it still checks for one (after every push
   * to the head or base), after a failed check, and for drafts. So a false one is read again a few times, and is
   * `dirty` only when it stays false and the head lacks commits of the base (otherwise no conflict is possible).
   * A check slower than that still reads as `dirty`; what is never reported is `clean` for an unknown state.
   */
  async getPullStatus(repo: string, number: number): Promise<PullStatus> {
    let pr = await this.getPull(repo, number);
    for (let i = 0; i < MERGEABLE_RECHECKS && pr.state === "open" && !pr.mergeable && !isDraft(pr); i++) {
      await Bun.sleep(this.recheckMs);
      pr = await this.getPull(repo, number);
    }
    const statuses =
      pr.head.sha === ""
        ? []
        : await this.listAll(`${repoPath(repo)}/commits/${encodeName(pr.head.sha, false)}/status?`, StatusPage);
    const checks = summarizeChecks(statuses);
    const mergeableState = await this.mergeableState(repo, pr, statuses, checks);
    return {
      url: pr.html_url,
      number: pr.number,
      state: pr.state === "open" ? "open" : "closed",
      merged: pr.merged,
      draft: isDraft(pr),
      // As on GitHub, about conflicts only: a blocked, outdated or unstable PR has none.
      mergeable: mergeableState === "dirty" ? false : mergeableState === "unknown" || mergeableState === "draft" ? null : true,
      mergeableState,
      outdated: pr.state === "open" && isOutdated(pr),
      head: {
        // Once the head branch is deleted Gitea replaces `ref` with `refs/pull/<n>/head`; GitHub keeps the name.
        // Only for merged PRs: an open one without that branch has nothing to push to under the name.
        ref: pr.merged && pr.head.ref.startsWith("refs/pull/") ? pr.head.label : pr.head.ref,
        sha: pr.head.sha,
        repo: pr.head.repo?.full_name ?? null,
      },
      base: { ref: pr.base.ref, sha: pr.base.sha },
      checks,
    };
  }

  /**
   * `getPullStatus` for a caller about to act on a conflict: a `dirty` PR is read again after longer pauses, since a
   * slow conflict check reads as `dirty` too. A real conflict costs the whole wait.
   */
  async getSettledPullStatus(repo: string, number: number): Promise<PullStatus> {
    let status = await this.getPullStatus(repo, number);
    for (let i = 0; i < DIRTY_RECHECKS && status.mergeableState === "dirty"; i++) {
      await Bun.sleep(this.recheckMs * DIRTY_RECHECK_PAUSES);
      status = await this.getPullStatus(repo, number);
    }
    return status;
  }

  /**
   * Squash-merges a PR. Gitea answers 405 for an unmergeable PR (also a draft, a protected base, or a conflict check
   * still running) and 409 for a conflict or a head that is not `sha` anymore, like GitHub.
   */
  async mergePullRequest(
    repo: string,
    number: number,
    opts: { method: "squash"; sha?: string; commitTitle?: string },
  ): Promise<{ sha: string }> {
    try {
      await this.request("POST", `${repoPath(repo)}/pulls/${number}/merge`, z.unknown(), {
        Do: opts.method,
        ...(opts.sha !== undefined ? { head_commit_id: opts.sha } : {}),
        ...(opts.commitTitle !== undefined ? { MergeTitleField: opts.commitTitle } : {}),
      });
    } catch (err) {
      // This 409 is no `already_exists`.
      if (err instanceof GiteaError && err.status === 409) throw new GiteaError(err.message, err.status);
      throw err;
    }
    // The merge response has no body. Status 0 below: the merge itself was not refused.
    const what = `Gitea merged ${repo}#${number}, but its merge commit could not be read`;
    const pr = await this.getPull(repo, number).catch((err: unknown) => {
      throw new GiteaError(`${what}: ${err instanceof Error ? err.message : String(err)}`, 0);
    });
    if (!pr.merge_commit_sha) throw new GiteaError(what, 0);
    return { sha: pr.merge_commit_sha };
  }

  /** The open PR from `head` (branch in `repo`) into `base`, or null when there is none. */
  async findOpenPull(repo: string, head: string, base: string): Promise<{ number: number; url: string } | null> {
    // Gitea's list has no head filter, and its lookup by base and head also returns closed pull requests.
    for await (const pr of this.list(`${repoPath(repo)}/pulls?state=open&`, PullsPage)) {
      // A fork's branch of the same name is not it. Gitea names are case-insensitive.
      const own = pr.head.repo?.full_name.toLowerCase() === repo.toLowerCase();
      if (own && pr.head.ref === head && pr.base.ref === base) return { number: pr.number, url: pr.html_url };
    }
    return null;
  }

  /**
   * The patch of a pull request, open or merged, byte for byte (it may hold binary files and any encoding), complete or
   * not at all: a failure is a `GiteaError`, with `code` `timeout` past the deadline. Empty when nothing changed.
   */
  async getPullDiff(repo: string, number: number, limits: { timeoutMs?: number; maxBytes?: number } = {}): Promise<Buffer<ArrayBuffer>> {
    const { timeoutMs = DIFF_TIMEOUT_MS, maxBytes = DIFF_MAX_BYTES } = limits;
    const path = `${repoPath(repo)}/pulls/${number}.diff?binary=true`;
    const what = `Gitea GET ${path}`;
    const signal = AbortSignal.timeout(timeoutMs);
    let res: Response;
    let body: Buffer<ArrayBuffer> | null;
    try {
      res = await this.fetchFn(`${this.url}/api/v1${path}`, {
        headers: { Accept: "text/plain", Authorization: `token ${this.token}` },
        // See `request`.
        redirect: "error",
        signal,
      });
      body = await readBody(res, maxBytes);
    } catch (err) {
      if (signal.aborted) throw new GiteaError(`${what} took longer than ${timeoutMs / 1000} seconds`, 0, "timeout");
      throw new GiteaError(`${what} failed: ${this.clean(err instanceof Error ? err.message : String(err))}`, 0);
    }
    if (!res.ok) throw this.responseError(what, res.status, body?.toString() ?? "");
    if (body === null) throw new GiteaError(`${what}: the patch is larger than ${maxBytes / 1024 / 1024} MiB`, res.status);
    // Anything else is a login or error page of a proxy, or was cut off.
    const complete = body.subarray(0, DIFF_START.length).equals(DIFF_START) && body.at(-1) === 0x0a;
    if (body.length > 0 && !complete) throw new GiteaError(`${what} → ${res.status}: the response is not a complete patch`, res.status);
    return body;
  }

  private getPull(repo: string, number: number): Promise<PullResponse> {
    return this.request("GET", `${repoPath(repo)}/pulls/${number}`, PullResponse);
  }

  private getBranch(repo: string, branch: string): Promise<z.infer<typeof BranchResponse>> {
    return this.request("GET", `${repoPath(repo)}/branches/${encodeName(branch, true)}`, BranchResponse);
  }

  /** GitHub's `mergeable_state` for `pr`; `unknown` whenever Gitea does not tell enough to call it mergeable. */
  private async mergeableState(
    repo: string,
    pr: PullResponse,
    statuses: CommitStatus[],
    checks: PullStatus["checks"],
  ): Promise<"clean" | "dirty" | "blocked" | "behind" | "unstable" | "unknown" | "draft"> {
    if (pr.state !== "open" || pr.head.sha === "" || pr.base.sha === "" || !pr.merge_base) return "unknown";
    if (isDraft(pr)) return "draft";
    const outdated = isOutdated(pr);
    if (!pr.mergeable) return outdated ? "dirty" : "unknown";

    // `mergeable` ignores the protection of the base branch.
    const base = await this.getBranch(repo, pr.base.ref);
    if (!base.user_can_merge) return "blocked";
    if (base.protected) {
      if (base.enable_status_check && !requiredChecksPass(base.status_check_contexts ?? [], statuses)) return "blocked";
      const rule = await this.getProtection(repo, base.effective_branch_protection_name);
      if (base.required_approvals > 0 || rule?.block_on_rejected_reviews || rule?.block_on_official_review_requests) {
        const all = await this.listAll(`${repoPath(repo)}/pulls/${pr.number}/reviews?`, ReviewsPage);
        const reviews = all.filter((r) => r.official && !r.dismissed);
        const approvals = reviews.filter((r) => r.state === "APPROVED" && !(rule?.ignore_stale_approvals && r.stale));
        if (approvals.length < base.required_approvals) return "blocked";
        if (rule?.block_on_rejected_reviews && reviews.some((r) => r.state === "REQUEST_CHANGES")) return "blocked";
        if (rule?.block_on_official_review_requests && reviews.some((r) => r.state === "REQUEST_REVIEW")) return "blocked";
      }
      if (rule?.block_on_outdated_branch && outdated) return "behind";
      // Rules that cannot be read, or whose outcome only Gitea knows (signing key, changed protected files).
      if (!rule || rule.require_signed_commits || rule.protected_file_patterns !== "") return "unknown";
    }
    return checks.state === "failure" || checks.state === "pending" ? "unstable" : "clean";
  }

  /** The protection rule `name`, or null when the token's user may not read it (repository admins only). */
  private async getProtection(repo: string, name: string | null | undefined): Promise<z.infer<typeof ProtectionResponse> | null> {
    if (!name) return null;
    try {
      return await this.request("GET", `${repoPath(repo)}/branch_protections/${encodeName(name, false)}`, ProtectionResponse);
    } catch (err) {
      if (err instanceof GiteaError && (err.status === 403 || err.status === 404)) return null;
      throw err;
    }
  }

  private async listAll<T extends { id: number }>(path: string, schema: z.ZodType<T[]>): Promise<T[]> {
    return Array.fromAsync(this.list(path, schema));
  }

  /**
   * The items of a paginated list; `path` ends with `?` or `&`. It ends at a page without new items, not at a short
   * one: the instance may be configured with smaller pages than asked for. Too many pages throw, since a result from a
   * truncated list could miss the one failing check.
   */
  private async *list<T extends { id: number }>(path: string, schema: z.ZodType<T[]>): AsyncGenerator<T> {
    const seen = new Set<number>();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const before = seen.size;
      for (const item of await this.request("GET", `${path}page=${page}&limit=${PAGE_SIZE}`, schema)) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        yield item;
      }
      if (seen.size === before) return;
    }
    throw new GiteaError(`Gitea GET ${path} has more than ${MAX_PAGES} pages; cannot evaluate them all`, 0);
  }

  /** Error texts reach run transcripts and logs; a proxy or a fetch error could echo the request. */
  private clean(text: string): string {
    return text.split(this.token).join("[redacted]").slice(0, MAX_ERROR_CHARS);
  }

  /** The error for a response with a failure status and body `text`. */
  private responseError(what: string, status: number, text: string): GiteaError {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const detail = this.clean(ErrorBody.safeParse(json).data?.message || text);
    const code = status === 404 ? "not_found" : status === 409 ? "already_exists" : null;
    return new GiteaError(`${what} → ${status}${detail ? `: ${detail}` : ""}`, status, code);
  }

  private async request<T>(method: "GET" | "POST", path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const what = `Gitea ${method} ${path}`;
    let res: Response;
    let text: string;
    try {
      res = await this.fetchFn(`${this.url}/api/v1${path}`, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `token ${this.token}`,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        // Gitea redirects a renamed or transferred repository to its new place, which may be outside the repository
        // the run was authorized for (and another host would see the request).
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      text = await res.text();
    } catch (err) {
      throw new GiteaError(`${what} failed: ${this.clean(err instanceof Error ? err.message : String(err))}`, 0);
    }
    if (!res.ok) throw this.responseError(what, res.status, text);
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
      throw new GiteaError(`${what} → ${res.status}: unexpected response (${fields})`, res.status);
    }
    return parsed.data;
  }
}
