import { existsSync, readFileSync, statSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import { THEME_COOKIE, type ThemesResponse } from "@orch/protocol";
import { Webhooks } from "@octokit/webhooks";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { AttachmentService } from "./attachments";
import { flowRoutes } from "./api/flows";
import { mcpTokenRoutes } from "./api/mcp-tokens";
import { modelProfileRoutes } from "./api/model-profiles";
import { runnerRoutes } from "./api/runners";
import { runnerAttachmentRoutes } from "./api/runner-attachments";
import { runRoutes } from "./api/runs";
import { taskRoutes } from "./api/tasks";
import { taskAttachmentRoutes } from "./api/task-attachments";
import { readBoundedBody, refuseOversizedBody } from "./api/util";
import { oauthRoutes } from "./auth/github-oauth";
import { passwordRoutes } from "./auth/password";
import { requireSession, sessionUser } from "./auth/session";
import { DEFAULT_MAX_CONCURRENT_PER_REPO, type ServerConfig } from "./config";
import { CopyService, type CopyOptions } from "./copies";
import { createDb, type Db } from "./db";
import type { AppDeps } from "./deps";
import { GiteaApi } from "./gitea/api";
import { GitHubApi } from "./github/api";
import { CheckReporter } from "./github/checks";
import { credentialsFromConfig, type GitHubCredentials } from "./github/credentials";
import { handleWebhook } from "./github/webhook";
import { Hub } from "./hub";
import { ManagerService } from "./manager";
import { MatrixService } from "./matrix";
import { registerMcp } from "./mcp";
import { RunService } from "./runs";
import { Scheduler } from "./scheduler";
import { managerContext, startManagerRun, TaskService } from "./tasks";
import { opErrorMessage } from "./ops";
import { cancelRun } from "./run-ops";
import { currentUser, giteaInfo } from "./server-info";
import { ThemeStore } from "./themes";
import { registerBrowserWs } from "./ws/browser";
import { registerRunnerWs } from "./ws/runner";
import { registerTaskStream } from "./ws/task-stream";

export const DEFAULT_WEB_DIST = join(import.meta.dir, "../../web/dist");
export const DEFAULT_THEMES_DIR = join(import.meta.dir, "../../web/themes");

export interface DepsOptions {
  db?: Db;
  credentials?: GitHubCredentials;
  github?: GitHubApi;
  webDist?: string;
  builtinThemesDir?: string;
  /** Homeserver `fetch` of the Matrix bridge; tests inject a fake. */
  matrixFetch?: typeof fetch;
  /** `fetch` of the Gitea API client; tests inject a fake. */
  giteaFetch?: typeof fetch;
  /** Pause between the Gitea client's re-reads of an unsettled pull request; tests set 0. */
  giteaRecheckMs?: number;
  /** Remotes, limits and temp dir of repository copies; tests use local repositories. */
  copies?: Partial<CopyOptions>;
}

/**
 * Wires the default dependency graph; tests override pieces (e.g. an in-memory DB, a fake GitHub).
 * The check reporter is attached to the hub, so GitHub-triggered runs report as soon as events flow;
 * the manager service is attached too, so task projections and inbox delivery run on every event.
 */
export function createDeps(config: ServerConfig, opts: DepsOptions = {}): AppDeps {
  const db = opts.db ?? createDb(join(config.dataDir, "orch.sqlite"));
  const hub = new Hub();
  const runs = new RunService(db, hub);
  const gh = config.github;
  // The task service starts manager runs through the whole deps object, which does not exist yet at
  // construction time; the closure reads it lazily on the first call.
  const deps = {} as AppDeps;
  const attachments = new AttachmentService({ db, config: config.attachments, dataDir: config.dataDir });
  const tasks = new TaskService({
    db,
    hub,
    gitea: config.gitea,
    attachments,
    startManagerRun: (task) => startManagerRun(deps, task),
    startCopy: (taskId, upstream) => deps.copies.start(taskId, upstream),
  });
  const manager = new ManagerService(tasks);
  deps.config = config;
  deps.db = db;
  deps.hub = hub;
  deps.runs = runs;
  deps.scheduler = new Scheduler(runs, Date.now, {
    maxConcurrentPerRepo: gh?.maxConcurrentPerRepo ?? DEFAULT_MAX_CONCURRENT_PER_REPO,
  });
  deps.credentials = opts.credentials ?? credentialsFromConfig(gh);
  deps.github = opts.github ?? (gh ? new GitHubApi(fetch, gh.apiBaseUrl, gh.webBaseUrl) : new GitHubApi());
  deps.webhooks = gh?.kind === "app" ? new Webhooks({ secret: gh.webhookSecret }) : null;
  deps.gitea = config.gitea ? new GiteaApi(config.gitea.url, config.gitea.token, opts.giteaFetch, opts.giteaRecheckMs) : null;
  deps.webDist = opts.webDist ?? DEFAULT_WEB_DIST;
  deps.themes = new ThemeStore(opts.builtinThemesDir ?? DEFAULT_THEMES_DIR, config.ui.themesDir);
  deps.tasks = tasks;
  deps.attachments = attachments;
  deps.copies = new CopyService({
    tasks,
    config: config.gitea,
    gitea: deps.gitea,
    dataDir: config.dataDir,
    options: { upstreamUrl: gh?.webBaseUrl ?? "https://github.com", ...opts.copies },
  });
  deps.manager = manager;
  // The scheduler resolves each manager run's context at assign time (`ManagerContext` brief).
  deps.scheduler.managerContext = (taskId) => {
    const task = deps.tasks.get(taskId);
    if (!task) return null;
    return managerContext(db, task, deps.gitea !== null);
  };
  deps.scheduler.managerAssigned = (runId) => manager.onManagerAssigned(runId);
  deps.checks = new CheckReporter(deps);
  deps.checks.attach();
  manager.attach();
  tasks.setCancelRun((runId) => {
    const out = cancelRun(deps, runId);
    if (!out.ok) {
      console.warn(`[tasks] cancel of manager run ${runId} failed: ${opErrorMessage(out)}`);
    }
  });
  // No I/O in the constructor: `main.ts` starts the sync loop.
  deps.matrix = config.matrix ? new MatrixService(deps, opts.matrixFetch ? { fetch: opts.matrixFetch } : {}) : null;
  return deps;
}

function serveWeb(webDist: string, path: string): Response {
  const index = join(webDist, "index.html");
  if (!existsSync(index)) {
    return new Response("Web UI not built. Run `bun run --filter @orch/web build`, or use the Vite dev server.\n", {
      status: 404,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }
  let rel: string;
  try {
    rel = decodeURIComponent(path);
  } catch {
    rel = "/";
  }
  const file = normalize(join(webDist, rel));
  if (file.startsWith(webDist + sep) && existsSync(file) && statSync(file).isFile()) return new Response(Bun.file(file));
  return new Response(Bun.file(index), { headers: { "Content-Type": "text/html; charset=utf-8" } });
}

/**
 * The page's render-blocking `/theme.css`: the `orch_theme` cookie's theme if it exists, else `ui.theme`, else
 * empty (built-in styles). Cached per cookie and always revalidated, so a newly picked or edited theme applies.
 */
function serveTheme(deps: AppDeps, cookie: string | undefined): Response {
  const { theme } = deps.config.ui;
  let file = cookie === undefined ? null : deps.themes.resolve(cookie);
  if (file === null && theme !== null) {
    file = deps.themes.resolve(theme);
    if (file === null) console.warn(`[themes] ui.theme "${theme}" not found; serving the built-in default`);
  }
  let css = "";
  if (file !== null) {
    try {
      css = readFileSync(file, "utf8");
    } catch (err) {
      // Removed between resolve and read.
      console.warn(`[themes] reading ${file} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return new Response(css, {
    headers: { "Content-Type": "text/css; charset=utf-8", "Cache-Control": "no-cache", Vary: "Cookie" },
  });
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.onError((err, c) => {
    console.error(`[http] ${c.req.method} ${c.req.path} failed:`, err);
    return c.json({ error: err instanceof Error ? err.message : "Internal error" }, 500);
  });
  // Before any route: `Bun.serve`'s request limit is raised for file uploads (`main.ts`), and the routes that never
  // read a body would otherwise lose the limit Bun enforced for them (`refuseOversizedBody`).
  app.use("*", refuseOversizedBody());

  // WebSocket routes are registered before the REST sub-apps so `/api/runs/:id/stream` and
  // `/api/tasks/:id/stream` are not shadowed; they authenticate themselves (runner token / session
  // cookie) and close with 4401.
  registerBrowserWs(app, deps);
  registerRunnerWs(app, deps);
  registerTaskStream(app, deps);

  app.get("/api/me", (c) => c.json(currentUser(deps, sessionUser(deps, c))));
  app.use("/api/*", requireSession(deps));
  app.get("/api/themes", (c) => {
    const { theme } = deps.config.ui;
    const res: ThemesResponse = {
      themes: deps.themes.list(),
      // A configured theme whose file is gone is served as the built-in default; say so.
      defaultTheme: theme !== null && deps.themes.resolve(theme) !== null ? theme : null,
    };
    return c.json(res);
  });
  app.get("/api/gitea", (c) => c.json(giteaInfo(deps)));

  const runs = runRoutes(deps);
  const runners = runnerRoutes(deps);
  app.route("/api/flows", flowRoutes(deps));
  app.route("/api/flows", runs.flowRuns);
  app.route("/api/runs", runs.runs);
  app.route("/api/tasks", taskRoutes(deps));
  app.route("/api/task-attachments", taskAttachmentRoutes(deps));
  app.route("/api/runners", runners.runners);
  app.route("/api/catalog", runners.catalog);
  app.route("/api/mcp-tokens", mcpTokenRoutes(deps));
  app.route("/api/model-profiles", modelProfileRoutes(deps));
  app.all("/api/*", (c) => c.json({ error: "Not found" }, 404));
  // A task's attachments for the runner holding one of its runs. Outside `/api/*`, so no session applies: these
  // take the runner token (`api/runner-attachments.ts`), like the runner WebSocket; before the SPA fallback.
  app.route("/runner/runs", runnerAttachmentRoutes(deps));
  app.all("/runner/*", (c) => c.json({ error: "Not found" }, 404));

  if (deps.config.auth.mode === "github") app.route("/auth", oauthRoutes(deps));
  if (deps.config.auth.mode === "password") app.route("/auth", passwordRoutes(deps));

  const webhooks = deps.webhooks;
  if (webhooks) {
    app.post("/github/webhook", async (c) => {
      // Unauthenticated, so the body is bounded before it is read: `Bun.serve`'s own request limit is raised for
      // file uploads (`main.ts`), and this route is not behind `readJson`.
      const body = await readBoundedBody(c);
      if (!body.ok) return body.response;
      const res = await handleWebhook(deps, webhooks, {
        event: c.req.header("x-github-event"),
        deliveryId: c.req.header("x-github-delivery"),
        signature: c.req.header("x-hub-signature-256"),
        body: body.text,
      });
      return c.json(res.body, res.status);
    });
  }

  // Outside `/api/*`: it takes MCP tokens and never the session cookie.
  registerMcp(app, deps);

  // Public like the rest of the web bundle: index.html loads it before any session exists.
  app.get("/theme.css", (c) => serveTheme(deps, getCookie(c, THEME_COOKIE)));
  app.get("*", (c) => serveWeb(deps.webDist, c.req.path));

  return app;
}
