import type {
  ApiError,
  Catalog,
  CreateRunnerTokenResponse,
  CreateTaskBody,
  ElicitationAction,
  FlowDefinitionInput,
  FlowRow,
  FsListResult,
  GiteaInfo,
  InterventionAction,
  LoginBody,
  MeResponse,
  PostTaskMessageInput,
  RunDetail,
  RunEvent,
  RunnerRow,
  RunRow,
  RunStatus,
  SetRunHandlerBody,
  SetRunModelsBody,
  TaskDetail,
  TaskMessage,
  TaskRow,
  ThemesResponse,
  UpdateTaskBody,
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

/** `authRedirect: false` keeps a 401 from leaving the page (the login form's own wrong-credentials answer). */
async function request<T>(method: string, path: string, body?: unknown, opts: { authRedirect?: boolean } = {}): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  let data: unknown = undefined;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = undefined;
    }
  }
  if (res.status === 401 && opts.authRedirect !== false) redirectToLogin();
  if (!res.ok) {
    const err = (data ?? {}) as ApiError;
    const errors = err.errors ?? [];
    throw new ApiRequestError(res.status, err.error ?? errors[0] ?? `${res.status} ${res.statusText || "error"}`, errors);
  }
  return data as T;
}

const enc = encodeURIComponent;

export const api = {
  me: () => request<MeResponse>("GET", "/api/me"),
  login: (body: LoginBody) => request<MeResponse>("POST", "/auth/login", body, { authRedirect: false }),
  logout: () => request<void>("POST", "/auth/logout"),
  themes: () => request<ThemesResponse>("GET", "/api/themes"),
  gitea: () => request<GiteaInfo | null>("GET", "/api/gitea"),

  listFlows: () => request<FlowRow[]>("GET", "/api/flows"),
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
  createTask: (body: CreateTaskBody) => request<TaskRow>("POST", "/api/tasks", body),
  updateTask: (id: string, body: UpdateTaskBody) => request<TaskRow>("PATCH", `/api/tasks/${enc(id)}`, body),
  postTaskMessage: (id: string, body: PostTaskMessageInput) =>
    request<TaskMessage>("POST", `/api/tasks/${enc(id)}/messages`, body),
  getTaskMessages: (id: string, afterSeq: number) =>
    request<TaskMessage[]>("GET", `/api/tasks/${enc(id)}/messages?afterSeq=${afterSeq}`),
  getTaskRuns: (id: string) => request<RunRow[]>("GET", `/api/tasks/${enc(id)}/runs`),

  listRunners: () => request<RunnerRow[]>("GET", "/api/runners"),
  createRunnerToken: (name: string, labels: string[]) =>
    request<CreateRunnerTokenResponse>("POST", "/api/runners", { name, labels }),
  deleteRunner: (id: string) => request<void>("DELETE", `/api/runners/${enc(id)}`),
  listFs: (runnerId: string, path: string) =>
    request<FsListResult>("GET", `/api/runners/${enc(runnerId)}/fs?path=${enc(path)}`),
  catalog: () => request<Catalog>("GET", "/api/catalog"),
};

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
