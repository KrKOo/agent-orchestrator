import type { CreatePullRequestParams, CreatePullRequestResult } from "@orch/protocol";
import { z } from "zod";

/** Deadline of a request, body included: a hung instance must not hold a run's RPC forever. */
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ERROR_CHARS = 500;
/** Gitea has no draft flag: a title with one of its (default) work-in-progress prefixes marks the PR as a draft. */
const WIP_TITLE = /^\s*(WIP:|\[WIP\])/i;

export class GiteaError extends Error {
  /** `status` is the HTTP status; 0 for network failures and timeouts. `code` is null for every other failure. */
  constructor(
    message: string,
    readonly status: number,
    readonly code: "not_found" | "already_exists" | null = null,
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

const RepoResponse = z.object({ private: z.boolean(), default_branch: z.string().min(1), html_url: z.url() });
const PullResponse = z.object({ number: z.number().int().positive(), html_url: z.url() });
const ErrorBody = z.object({ message: z.string() });

/** `owner/name` as encoded path segments; a dot segment would resolve to another endpoint. */
function repoPath(repo: string): string {
  const segments = repo.split("/");
  if (segments.length !== 2 || segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new GiteaError(`Invalid Gitea repository "${repo}"`, 0);
  }
  return `/repos/${segments.map(encodeURIComponent).join("/")}`;
}

function toRepo(r: z.infer<typeof RepoResponse>): GiteaRepo {
  return { private: r.private, defaultBranch: r.default_branch, url: r.html_url };
}

/** The Gitea REST calls the server makes, all as the configured token's user. */
export class GiteaApi {
  constructor(
    /** Base URL without a trailing slash; may carry a path prefix. */
    private readonly url: string,
    private readonly token: string,
    private readonly fetchFn: typeof fetch = fetch,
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
    const pull = await this.request("POST", `${repoPath(params.repo)}/pulls`, PullResponse, {
      head: params.head,
      base,
      title: params.draft && !WIP_TITLE.test(params.title) ? `WIP: ${params.title}` : params.title,
      body: params.body,
    });
    return { url: pull.html_url, number: pull.number };
  }

  private async request<T>(method: "GET" | "POST", path: string, schema: z.ZodType<T>, body?: unknown): Promise<T> {
    const what = `Gitea ${method} ${path}`;
    // Error texts reach run transcripts and logs; a proxy or a fetch error could echo the request.
    const clean = (text: string): string => text.split(this.token).join("[redacted]").slice(0, MAX_ERROR_CHARS);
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
      throw new GiteaError(`${what} failed: ${clean(err instanceof Error ? err.message : String(err))}`, 0);
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    if (!res.ok) {
      const detail = clean(ErrorBody.safeParse(json).data?.message || text);
      const code = res.status === 404 ? "not_found" : res.status === 409 ? "already_exists" : null;
      throw new GiteaError(`${what} → ${res.status}${detail ? `: ${detail}` : ""}`, res.status, code);
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => i.path.join(".") || "(root)").join(", ");
      throw new GiteaError(`${what} → ${res.status}: unexpected response (${fields})`, res.status);
    }
    return parsed.data;
  }
}
