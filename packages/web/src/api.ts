import {
  type ApiError,
  type BuiltinFlowRow,
  type Catalog,
  type CreateMcpTokenBody,
  type CreateMcpTokenResponse,
  type CreateRunnerTokenResponse,
  type CreateTaskBody,
  type ElicitationAction,
  type FlowDefinitionInput,
  type FlowListItem,
  type FlowRow,
  type FsListResult,
  type GiteaInfo,
  type InterventionAction,
  type LoginBody,
  type McpTokenRow,
  type MeResponse,
  type ModelProfileBody,
  type ModelProfileRow,
  type PostTaskMessageInput,
  type RunDetail,
  type RunEvent,
  type RunnerRow,
  type RunRow,
  type RunStatus,
  type SetRunHandlerBody,
  type SetRunModelsBody,
  type TaskDetail,
  TaskHandoff,
  type TaskMessage,
  type TaskRow,
  type ThemesResponse,
  type UpdateTaskBody,
} from "@orch/protocol";

export const LOGIN_PATH = "/auth/login";

/** Sends the browser to log in: the server redirects to GitHub or to the `/login` form, depending on its auth mode. */
export function redirectToLogin(): void {
  window.location.assign(LOGIN_PATH);
}

/** Non-2xx response; `errors` carries flow validation messages (HTTP 400). */
export class ApiRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errors: string[] = [],
  ) {
    super(message);
  }
}

interface RequestOptions {
  /** `false` keeps a 401 from leaving the page (the login form's own wrong-credentials answer). */
  authRedirect?: boolean;
  /** Extra request headers, e.g. `X-Orch-Account` for the task draft endpoints. */
  headers?: Record<string, string>;
}

/** The body as JSON; undefined when it is empty or something else. */
async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  try {
    return text ? JSON.parse(text) : undefined;
  } catch {
    return undefined;
  }
}

/** The 2xx response, its body unread; anything else throws an `ApiRequestError`. */
async function send(method: string, path: string, body?: unknown, opts: RequestOptions = {}): Promise<Response> {
  const headers = { ...(body === undefined ? {} : { "content-type": "application/json" }), ...opts.headers };
  const res = await fetch(path, {
    method,
    headers: Object.keys(headers).length === 0 ? undefined : headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.ok) return res;
  if (res.status === 401 && opts.authRedirect !== false) redirectToLogin();
  const err = ((await readJson(res)) ?? {}) as ApiError;
  const errors = err.errors ?? [];
  throw new ApiRequestError(res.status, err.error ?? errors[0] ?? `${res.status} ${res.statusText || "error"}`, errors);
}

async function request<T>(method: string, path: string, body?: unknown, opts?: RequestOptions): Promise<T> {
  return (await readJson(await send(method, path, body, opts))) as T;
}

const enc = encodeURIComponent;

export const api = {
  me: () => request<MeResponse>("GET", "/api/me"),
  login: (body: LoginBody) => request<MeResponse>("POST", "/auth/login", body, { authRedirect: false }),
  logout: () => request<void>("POST", "/auth/logout"),
  themes: () => request<ThemesResponse>("GET", "/api/themes"),
  gitea: () => request<GiteaInfo | null>("GET", "/api/gitea"),

  listFlows: () => request<FlowListItem[]>("GET", "/api/flows"),
  /** `id` must be a built-in one (`isBuiltinFlowId`); `getFlow` takes the others. */
  getBuiltinFlow: (id: string) => request<BuiltinFlowRow>("GET", `/api/flows/${enc(id)}`),
  getFlow: (id: string) => request<FlowRow>("GET", `/api/flows/${enc(id)}`),
  createFlow: (def: FlowDefinitionInput) => request<FlowRow>("POST", "/api/flows", def),
  updateFlow: (id: string, def: FlowDefinitionInput) => request<FlowRow>("PUT", `/api/flows/${enc(id)}`, def),
  deleteFlow: (id: string) => request<void>("DELETE", `/api/flows/${enc(id)}`),
  startRun: (flowId: string, inputs: Record<string, string>, opts?: { name?: string; autoName?: boolean }) =>
    request<RunRow>("POST", `/api/flows/${enc(flowId)}/runs`, { inputs, ...opts }),

  /** One page of runs, newest first (`RUNS_PAGE_SIZE` max); `before` is the previous page's `runsCursor`. */
  listRuns: (query: { flowId?: string; status?: readonly RunStatus[]; q?: string; before?: string; taskId?: string; handler?: "user" | "manager" } = {}) => {
    const params = new URLSearchParams();
    if (query.flowId) params.set("flowId", query.flowId);
    if (query.status?.length) params.set("status", query.status.join(","));
    if (query.q) params.set("q", query.q);
    if (query.before) params.set("before", query.before);
    if (query.taskId) params.set("taskId", query.taskId);
    if (query.handler) params.set("handler", query.handler);
    const qs = params.toString();
    return request<RunRow[]>("GET", `/api/runs${qs ? `?${qs}` : ""}`);
  },
  getRun: (id: string) => request<RunDetail>("GET", `/api/runs/${enc(id)}`),
  getRunEvents: (id: string, afterSeq = 0) =>
    request<RunEvent[]>("GET", `/api/runs/${enc(id)}/events?afterSeq=${afterSeq}`),
  cancelRun: (id: string) => request<{ ok: true }>("POST", `/api/runs/${enc(id)}/cancel`),
  retryRun: (id: string, fromStepId?: string) =>
    request<{ ok: true }>("POST", `/api/runs/${enc(id)}/retry`, fromStepId === undefined ? {} : { fromStepId }),
  approveRun: (id: string) => request<{ ok: true }>("POST", `/api/runs/${enc(id)}/approve`),
  setRunModels: (id: string, models: SetRunModelsBody) => request<RunRow>("PUT", `/api/runs/${enc(id)}/models`, models),
  respondPermission: (runId: string, requestId: string, optionId: string | null) =>
    request<{ ok: true }>("POST", `/api/runs/${enc(runId)}/permissions/${enc(requestId)}`, { optionId }),
  respondElicitation: (
    runId: string,
    requestId: string,
    action: ElicitationAction,
    content?: Record<string, unknown>,
  ) => request<{ ok: true }>("POST", `/api/runs/${enc(runId)}/elicitations/${enc(requestId)}`, { action, content }),
  respondIntervention: (
    runId: string,
    requestId: string,
    body: { stepId: string; action: InterventionAction; session?: string; text?: string; choice?: string },
  ) => request<{ ok: true }>("POST", `/api/runs/${enc(runId)}/interventions/${enc(requestId)}`, body),

  /** "Take over" (or hand back) a task child run's interventions and permission requests. */
  setRunHandler: (id: string, body: SetRunHandlerBody) => request<RunRow>("PUT", `/api/runs/${enc(id)}/handler`, body),

  /** Promotes a manager-created flow to a user flow: it keeps working once the task is gone. */
  promoteFlow: (id: string) => request<FlowRow>("POST", `/api/flows/${enc(id)}/promote`),

  listTasks: (archived = false) => request<TaskRow[]>("GET", `/api/tasks${archived ? "?archived=1" : ""}`),
  getTask: (id: string) => request<TaskDetail>("GET", `/api/tasks/${enc(id)}`),
  /**
   * `attachmentIds` are the staged uploads of `POST /api/task-attachments`, in selection order; left out when there are
   * none, so a task without files is created exactly as before. `account` is the `X-Orch-Account` value of the draft
   * (the id of `/api/me`'s user, or `none` with auth disabled), which the server compares with its session.
   * `attachmentIds` is not on `CreateTaskBody` yet: the protocol type lands with #157's protocol slice.
   */
  createTask: (body: CreateTaskBody, opts: { account: string; attachmentIds?: string[] }) =>
    request<TaskRow>(
      "POST",
      "/api/tasks",
      opts.attachmentIds?.length ? { ...body, attachmentIds: opts.attachmentIds } : body,
      { headers: { "X-Orch-Account": opts.account } },
    ),
  updateTask: (id: string, body: UpdateTaskBody) => request<TaskRow>("PATCH", `/api/tasks/${enc(id)}`, body),
  postTaskMessage: (id: string, body: PostTaskMessageInput) =>
    request<TaskMessage>("POST", `/api/tasks/${enc(id)}/messages`, body),
  getTaskMessages: (id: string, afterSeq: number) =>
    request<TaskMessage[]>("GET", `/api/tasks/${enc(id)}/messages?afterSeq=${afterSeq}`),
  getTaskRuns: (id: string) => request<RunRow[]>("GET", `/api/tasks/${enc(id)}/runs`),
  /** Finished work on the copy of `upstream` (404: no such copy, 409: no final pull request yet). */
  taskHandoff: async (id: string, upstream: string): Promise<TaskHandoff> => {
    // Parsed, not cast: its values end up in shell commands the user runs.
    const parsed = TaskHandoff.safeParse(await request("GET", `/api/tasks/${enc(id)}/handoff?upstream=${enc(upstream)}`));
    if (parsed.success) return parsed.data;
    const issues = parsed.error.issues.map((i) => (i.path.length > 0 ? `${i.path.join(".")}: ${i.message}` : i.message));
    throw new Error(`The server sent an invalid answer (${issues.join("; ")})`);
  },
  /** Fetched instead of linked: a download link would save an error answer as the patch. */
  taskPatch: async (id: string, upstream: string): Promise<Blob> =>
    (await send("GET", `/api/tasks/${enc(id)}/handoff/patch?upstream=${enc(upstream)}`)).blob(),

  listRunners: () => request<RunnerRow[]>("GET", "/api/runners"),
  createRunnerToken: (name: string, labels: string[]) =>
    request<CreateRunnerTokenResponse>("POST", "/api/runners", { name, labels }),
  deleteRunner: (id: string) => request<void>("DELETE", `/api/runners/${enc(id)}`),
  listFs: (runnerId: string, path: string) =>
    request<FsListResult>("GET", `/api/runners/${enc(runnerId)}/fs?path=${enc(path)}`),
  catalog: () => request<Catalog>("GET", "/api/catalog"),

  listModelProfiles: () => request<ModelProfileRow[]>("GET", "/api/model-profiles"),
  createModelProfile: (body: ModelProfileBody) => request<ModelProfileRow>("POST", "/api/model-profiles", body),
  updateModelProfile: (id: string, body: ModelProfileBody) => request<ModelProfileRow>("PUT", `/api/model-profiles/${enc(id)}`, body),
  deleteModelProfile: (id: string) => request<void>("DELETE", `/api/model-profiles/${enc(id)}`),
  setDefaultModelProfile: (id: string) => request<ModelProfileRow>("POST", `/api/model-profiles/${enc(id)}/default`),

  listMcpTokens: () => request<McpTokenRow[]>("GET", "/api/mcp-tokens"),
  createMcpToken: (body: CreateMcpTokenBody) => request<CreateMcpTokenResponse>("POST", "/api/mcp-tokens", body),
  revokeMcpToken: (id: string) => request<void>("DELETE", `/api/mcp-tokens/${enc(id)}`),
};

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
