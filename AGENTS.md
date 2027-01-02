# Repository Guidelines

## Project Overview

Agent Orchestrator runs multi-step AI-agent **flows** (prompt → skill → command → slash command → git commit/push/PR, or PR review → GitHub review) inside hardened Docker sandboxes, with a web UI that streams agent output live.

Glossary:
- **flow**: versioned pipeline definition (zod `FlowDefinition`).
- **run**: one execution of a flow; it has one `run_steps` row per step.
- **runner**: worker host that executes runs.
- **workspace**: where a run works: a git worktree or direct mount of a host path (`local_path`), a PR checkout (`github_checkout`), or a GitHub or Gitea (`host: "gitea"`) repo prepared in the runner data dir (`github_repo`).
- **intervention**: step that pauses the run (`awaiting_input`) for human chat; optionally offers choices; the pick is `structured.choice`.
- **loop**: step (`kind: "loop"`) that jumps back to an earlier step `to`, repeating the body up to `maxIterations` (stop: fixed count, a body value, or ask).
- **condition**: step (`kind: "condition"`, "If…") that compares a template path (`ref`) and runs its then-block (through `thenEnd`) or its optional else-block (through `elseEnd`); the other branch is `skipped`.
- **trust**: `owner` vs untrusted (e.g. fork PRs).
- **task**: a chat with a long-lived **manager agent** (`tasks`, `task_messages`); the manager plans work and drives **child runs** (`runs.taskId`, `role: "worker"`) but never implements: its workspace is read-only and every write goes through the manager tools.
- **manager run**: the run behind a task (`runs.role = "manager"`, flow id `builtin:manager`); it idles out after 30 min and is respawned on the next inbox item.
- **integration branch**: `orch/task-<task id, lowercased>` per task and repo; worker PRs target it, the manager squash-merges them and opens one final PR to the default branch.
- **copy**: private Gitea repository the server fills with a public GitHub repository's (the **upstream**) branches and tags, for a task repo sent with `copy: true` (`tasks.copies`).
- **model profile**: a user's named set of models for tasks (`model_profiles`, web `/settings`): the manager's model, a fixed model or "manager picks" for implementation (`harness.model`), review (`harness.modelRoles.slow`) and light subtasks (`harness.smolModel`), and the pool the manager picks from.
- **model policy**: the copy of a profile's rules in a task (`TaskSettings.modelPolicy`), enforced on every run its manager starts or retries.
- **binding**: `bindings` entry (flow-level field path or step field → input key) that lets a non-GitHub input set a flow setting; applied by `materializeFlow` at run creation, an empty input keeps the field's value.

## Architecture & Data Flow

Bun monorepo with four workspaces: `@orch/protocol`, `@orch/server`, `@orch/runner`, `@orch/web`.

```mermaid
flowchart LR
  Web[web: React SPA] -- REST /api/* + WS /api/runs/:id/stream, /api/tasks/:id/stream --> Server
  GH[GitHub webhooks] --> Server
  Server[server: Hono + SQLite] -- WS /runner/ws job.assign / manager.inbox / rpc.call --> Runner
  Runner -- job.* events via outbox, RPC github.* / manager.tool --> Server
  Runner --> Sandbox[Docker sandbox: omp acp]
  Sandbox -- MCP submit_output/report_finding, manager tools --> Runner
  Sandbox -- only route out --> Egress[squid egress per run]
  Server -- check runs / comments --> GH
```

- **Run lifecycle**:
  1. Flow stored in `flows` (JSON `definition`).
  2. `createRun.ts:insertRun` creates the run and its pending `runSteps`. Its `runs.definition` is the materialized copy (`materializeFlow`: input values written into bound fields, bindings removed, revalidated), so scheduler, runner and retry only see final values.
  3. `scheduler.ts` (`kick()` every 5s + on demand) assigns queued runs, oldest first, to the least-loaded eligible runner. Eligibility checks: labels, `maxConcurrentJobs` (manager runs count against `maxManagers` instead, so a manager never blocks its own children), `maxConcurrentPerRepo`, trust, and `allowedRoots` containment (`local_path` only; a `github_repo` lives in the runner's own `dataDir`).
  4. The runner streams `job.events`.
  5. `RunService.ingest` (`runs.ts`) persists into `run_events` and projects into `runs`/`run_steps`/`findings`.
  6. `Hub` (`hub.ts`) fans out to browser subscribers.
  - A write to a run's status that no `RunEvent` reports (assign, requeue, approve, `job.finished`) must call `hub.publishRunChange`, or the live Matrix dashboard (`matrix-dashboard.ts`) and the task stream's run list miss it; `setRunModels` calls it too, since the task page shows each run's models.
  - `runs.definition` is the run's own copy of the flow; `PUT /api/runs/:id/models` rewrites its `harness` models even while the run is live. For a live run the holding runner switches first (`job.setModels`); its `run.models` event is projected into `runs.definition` too, so the stored models follow the runner even when the API call timed out.
  - `runs.pushedHead` is the last commit the run pushed to its own branch (`run.pushed`, projected also on finished runs, kept by retries). `job.assign` carries it, so a step-0 retry on another runner can lease against it.
- **Wire protocol** (`protocol/src/wire.ts`, `WIRE_PROTOCOL = 16`):
  - Handshake: `hello` → `welcome {lastAckedSeq}` → runner replays its outbox → `replayed`. The server assigns no jobs before `replayed` (`hub.setReplayed`). On `welcome` the runner reconciles (`JobManager.reconcileHeld`): runs listed that it has no job for (it restarted) are reported as `job.rejected` `runner_restarted`, so they end with a `run.status` event instead of staying live; local jobs the server no longer lists (it ended them) are silenced and aborted, freeing their slot.
  - Events are at-least-once, deduped by `(runId, seq)`, and acked via `job.ack`.
  - `step.input` reports the texts a step received in one pass, templates resolved (`emitInput` in `job.ts`, bounded by `stepInputField`). Never put the sandbox env, tokens or the MCP bearer in it. Not projected by the server; the web maps it with the step definition in `web/src/stepInput.ts`.
  - The runner re-sends `hello` when capabilities change (skills/commands rescan, gateway models).
- **RPC**:
  - runner→server: `github.token`, `github.createPullRequest`, `github.createComment`, `gitea.token`, `gitea.createPullRequest`, `manager.tool`. Authorization lives in `server/src/ws/runner.ts:handleRunnerRpc` (`manager.tool`: `manager-tools.ts`). Comment targets are resolved server-side, never taken from the runner. Both `createPullRequest` RPCs return the run's already open pull request for a duplicate (`ensurePullRequest` in `repo-api.ts`), so a retry from step 0 passes its PR step. `gitea.*` is only for owner runs on their own `github_repo` workspace with `host: "gitea"`, for a task's run only when that is one of its task's Gitea repos or the task's scratch repo (`giteaAccess`); the Gitea token itself is not repo-scoped, so it must stay out of sandboxes, and host git carrying it follows no redirects and ignores the host's git config (`remoteGit` in `runner/src/git.ts`).
  - The web UI gets the Gitea `url` and `org` from `GET /api/gitea` (null when not configured), behind the session check: never the token, and neither value in the public `/api/me`. `web/src/gitHost.ts` holds the host rules of the UI (workspace select, PR step conversion, links built on the configured `url`, never on a URL from step output). Compare `host === "gitea"`; the field is absent on older GitHub flows.
  - server→runner: `fs.list` and `job.setModels` (`Hub.rpc`, typed by `ServerRpcMethods`). `DELETE /api/runners/:id` sends `job.cancel` for held runs, deletes the row (revoking the token) and closes the link with 4401 (`Hub.disconnectRunner`).
- **MCP tokens** (`server/src/auth/mcp-tokens.ts`, table `mcp_tokens`, REST `api/mcp-tokens.ts`, web `/settings`): personal access tokens (`orch_mcp_…`) for the server's own `/mcp` endpoint (below); unrelated to the runner's per-run MCP server. Only the sha256 is stored; the plaintext is in the create response and nowhere else. `authenticateMcp` is their only consumer: it re-checks the owner's user row on every call with `userFitsAuth` (`auth/session.ts`), as `sessionUser` does (which also checks the cookie's login), and with auth mode `none` lets everyone in as `{ user: null }`. The password user has one id under every username, so `upsertUser` deletes its tokens when the username changes; tokens survive a changed `password` or `sessionSecret`. `lastUsedAt` is written at most once a minute. The web page is `/settings` because `/mcp` belongs to the endpoint.
- **MCP endpoint** (`server/src/mcp.ts`, `/mcp`): serves the user tools to the agents users connect themselves. Stateless Streamable HTTP with a new SDK `Server` and transport per request, always closed; JSON responses, POST only (405 otherwise). It is the low-level `Server`, since `McpServer` would rebuild the schemas and lose strictness: `tools/list` maps `USER_TOOLS`, `tools/call` goes through `runUserTool`, and its errors are results with `isError`. Checks run before the body is read: `originAllowed` (403), method, `authenticateMcp` (401). Tools act as the token's user. `liftIdleTimeout` (`api/util.ts`) lifts the 10 s idle timeout of `Bun.serve`.
- **Shared operations** (`server/src/ops.ts`): what a user can do is a plain function returning `Op<T>` (`ok` plus data, or an HTTP-shaped `OpError`), free of Hono: `flow-ops.ts`, `model-profile-ops.ts`, `run-ops.ts` (writes, with their request body schemas), `run-queries.ts` (list, detail, events), `runner-ops.ts`, `server-info.ts`; tasks use `TaskService` and `handoff.ts`. REST handlers only parse, call and map; put logic and database writes into the operation, since the manager tools, the Matrix bridge and the user tools call the same ones.
- **User tools** (`server/src/user-tools/`): the registry `USER_TOOLS` has a tool for every action of the web UI, run by `runUserTool(ctx, name, args)` for the acting user. It is the registry only; `mcp.ts` serves it.
  - **A new method of the web `api` object needs a tool (its `webMethods`) or an entry with a reason in `EXCLUDED_WEB_METHODS`**; `user-tools.test.ts` fails otherwise. What the UI learns only over a WebSocket must be reachable too: `get_run` has the open requests (`ManagerService.openRequests` plus `openElicitations`), `get_task` the open question.
  - Neither Hono nor MCP may be in its module graph (tested).
  - Arguments are strict at every level (`unknownFields` finds nested keys zod would strip). Throw `UserToolError` for failures the caller should read; any other error is logged and answered with a generic message.
  - Results stay below `RESULT_MAX`. Show stored values with `show(value, source, room, pointer)` (`documents.ts`), which cuts them (`bounded.ts`) and leaves markers naming the `read_text` call for the rest; a new source needs a case in `loadDocument` that yields the same value. Page lists with `page`. List arguments that are stored as configuration or prompts in the tool's `complete`, so a cut marker is never saved.
  - Only `create_flow` carries the schema of a flow definition; its texts are the `.describe()`s in `protocol/src/flow.ts` and `task.ts`. Do not describe schemas the manager tools share (`InterventionAnswer`, `InterventionChoice`, `RepoHost`) in place: that changes the manager tools' JSON Schemas.
- **Tasks** (`protocol/src/task.ts`, `server/src/tasks.ts`, `manager.ts`, `manager-tools.ts`, `runner/src/manager-loop.ts`):
  - `task_messages` is both the chat log and the manager's inbox: `user`/`event` rows with `seq > tasks.inboxAckedSeq` are unconsumed. `TaskService.deliverInbox` sends all of them as `manager.inbox` to the runner holding the live manager run (or starts one); a new manager gets them right behind its `job.assign` (`Scheduler.managerAssigned`), and they are re-sent on the manager's `running` and on runner `replayed` until the runner reports `manager.consumed` (runner dedupes by seq).
  - The manager run gets a server-rendered brief (`ManagerContext`: settings, child-run ledger, consumed chat history) in `job.assign`; agent sessions never resume, so that is how a respawned manager rehydrates. Each turn ends with `manager.reply` (projected into the chat) and `manager.consumed`.
  - `ManagerService` (on `hub.onEvent`, like `CheckReporter`) turns child runs' terminal status, interventions and permission requests (when `runs.interventionHandler = "manager"`) into `event` messages; "Take over" (`PUT /api/runs/:id/handler`) hands them to the user, and handing a run back re-delivers its still-open requests (`ManagerService.onHandlerChanged`).
  - Task repos (`TaskRepo`): with `localPath` a local clone (`local_path` workspaces inside it), without one a `github_repo` workspace the runner clones; never both. `taskRepoWorkspace` (`builtin-flows.ts`) builds the workspace for the manager (first repo, `ro`), resolve-conflicts and the brief; `repoForWorkspace` (`manager-tools.ts`) is the reverse check, always on the materialized definition. Compare repos with `sameRepo` (host and name; stored settings may lack `host`), look up `tasks.integration` with `storedIntegrationKey`. A `host: "gitea"` repo never has a `localPath` (`TaskRepo` refuses it: `local_path` pushes use GitHub credentials) and must be in the configured organization (`normalizeRepos` in `TaskService.create`/`update`, `giteaWorkspaceError` on the materialized workspace).
  - Host calls of the manager tools go through `repoApi` (`server/src/repo-api.ts`), one `RepoApi` for GitHub and Gitea, so authorization in `manager-tools.ts` exists once; never call `deps.github`/`deps.gitea` there for task repos. Tools take `repo` and an optional `host`; a name the task has on both hosts is refused without it (`namedRepo`). Gitea links are built on the configured `url`, and `parseIssueRef` reads them back as `github_issue` inputs (stored with `host: "gitea"`). `getSettledPullStatus` re-reads a `dirty` Gitea PR before resolve-conflicts.
  - Copies (`TaskRepo.copy`, `server/src/copies.ts` `CopyService`, `server/src/git.ts`): `normalizeRepos` (`tasks.ts`) rewrites a `copy` entry to its stored form `{host: "gitea", github: <org>/copy-<task id>-…, upstream}` and adds a `copying` record to `tasks.copies` (key `copyKey(upstream)`) in the same write. `CopyService` clones anonymously into `os.tmpdir()`, pushes, and reports to `TaskService.finishCopy`, which drops the outcome of an outdated `attempt`. The push is `--force --prune`, so it may only ever run for a `copying` record; a `ready` one is never pushed to again. Until the first repo is `ready`, `ensureManager` waits (the inbox stays); `assertRepoReady` (`manager-tools.ts`) guards every tool that starts a run. Server git goes through `runGit` only: allowlisted env, no host config, the Gitea token on pushes only and never with redirects.
  - The upstream of a copy is off limits: the anonymous `getUpstreamIssue` (`repo-api.ts`) for `get_issue` is the only API call to it. `namedUpstream` (`manager-tools.ts`) resolves it there only; `namedRepo`, `taskRepo`, `checkIssueInputs` and the `github.*` RPC checks refuse it, since they compare host and name. Never call `tokenFor` for an upstream.
  - `import_repo` (`TaskService.importRepo`) adds a copy to the current settings, with no `await` between read and write. Code runs on a copy use the integration branch in every merge mode (`codeRunBase`), and `merge_pr` refuses its final PR even with `autoMergeFinal`. The brief carries these rules (`copyRules`) whenever Gitea is configured, since the manager may import mid-session.
  - Handoff (`TaskHandoff`, `server/src/handoff.ts`): `open_final_pr` stores the upstream PR text in the copy's record (`tasks.copies[…].handoff`), un-neutralized and without bare `Closes #n` lines. `GET /api/tasks/:id/handoff` and `…/handoff/patch` read `tasks.copies`, not the settings. The patch comes from `GiteaApi.getPullDiff`: raw bytes (never decode it as text), 5 minutes, 50 MiB, buffered whole so a failure is an error and not a partial file; the route lifts `Bun.serve`'s 10 s idle timeout with `server.timeout(req, 0)`.
  - Manager tools (`MANAGER_TOOL_ARGS`) are MCP tools in the sandbox, forwarded as `manager.tool` and authorized against the task (archived or done tasks take none): own child runs only, task repos only, flows on a task repo or on the task's scratch repo, `merge_pr`/`resolve_conflicts` only on the task's own PRs (opened by its worker runs, or its final PR) with `orch/*` heads, merges into the integration branch (into the default branch only with `autoMergeFinal`).
  - Startable built-in flows (`STARTABLE_BUILTIN_FLOWS` in `builtin-flows.ts`: `builtin:implement`, `builtin:investigate`): built per task repo with the task's `managerModels`, never stored in `flows`; `start_run` takes `repo`/`host` for them (`flowToStart`), and `allowNetworkModes` applies as for manager-created flows. `builtin:manager` and `builtin:resolve-conflicts` are not startable. `BUILTIN_FLOW_ROWS` (`builtin-catalog.ts`) shows all four in `GET /api/flows` (after the stored flows) and `GET /api/flows/:id` as `BuiltinFlowRow`: built by the same definition functions, but without `workspace`, `harness` and `trigger`, which the task decides, so a placeholder never reaches the UI. A new built-in flow needs an entry there with a user-facing description. The web shows them read-only (`routes/BuiltinFlow.tsx`), and the REST writes and run start refuse `builtin:` ids with 409. In `builtin:implement` the review loop has `onExhausted: "fail"`, so unapproved work never becomes a PR; its prompts repeat the requirements because a retry starts a new agent session. `list_flows` returns `{ flows, models }`; `create_flow`/`update_flow` return `warnings` (`flowWarnings`), never a refusal for them.
  - Model profiles (`protocol/src/model-policy.ts`, `server/src/model-profile-ops.ts`, REST `/api/model-profiles`): per user like `mcp_tokens` (`ownedBy`, null owner in auth mode `none`), exactly one default per owner while any exist. A task stores a snapshot, never a reference: `taskModelsOf` is the only place that turns a profile into `{ managerModels, modelPolicy }`. Clients switch a task with `PATCH /api/tasks/:id` `{ models }`, which changes only these two on the settings stored then; sending whole `settings` could undo an `import_repo`.
  - Matrix (`matrix-draft.ts`, `matrix.ts`): the draft and the plain-text shortcut read only the profiles of `matrixTaskOwner` (with GitHub login the ownerless ones) and apply one with `taskModelsOf`, replacing `matrix.taskSettings`' `managerModels` and `modelPolicy`. A draft stores the profile's id, read again at `!create`; a deleted one refuses, never falls back. A way of creating tasks from Matrix must apply the default profile, or it creates tasks without limits.
  - Model policy (`server/src/model-policy.ts`, applied in `manager-tools.ts`): `withModelPolicy` writes the fixed models into the materialized definition and refuses any other model outside `allowedModels`; it never replaces one silently. The manager's own model is not implicitly allowed, and `managerModels` are only defaults that are checked too. It runs inside the start queue against the live task, and once more right before the insert. `resolve_conflicts` picks its models with `conflictModels`; `retry_run` checks the stored ones without rewriting them. `create_flow`/`update_flow`, runs a user starts and `PUT /api/runs/:id/models` are not restricted. Tasks without a policy skip all of it.
  - Under a policy, unset `slow` and `smol` are written out as the main model (`pinModels`): with `slow` unset, omp runs its `advisor` on a catalog model. A retry never rewrites the stored models, so for `strictModels` runs the runner fills in an unset `slow` as well (`harnessRoleModels`). Every other unset chat role follows `default`, `slow` or `smol`. `job.assign` carries `strictModels`, for which the runner empties `retry.fallbackChains` of omp's helper roles, or they would try catalog models when theirs fails (`harness/omp.ts`; checked with omp 18.22.2 and 19.8.14). Not covered: omp's `web`, `image` and `judge` roles may pick special-purpose catalog models; only the gateway could block that. Older runners drop `strictModels` without an error (no `WIRE_PROTOCOL` bump), so runners must be upgraded too for what it does; the server's own check of a run's models works with any runner.
  - `modelPolicyBrief` is the policy's text in the brief. When `TaskService.update` changes that text while a manager already has its brief, the manager gets it as a `note`; closed tasks and tasks without a live manager get none, unless a note about an older policy is still unread: the new one is then stored behind it without waking anyone, so the last thing a manager reads is the current policy. Without a policy the brief says so when earlier notes named one.
  - Scratch repo (`tasks.scratchRepo`, tool `create_scratch_repo`): one private Gitea repo per task, `<org>/scratch-<task id, lowercased>`. `isTaskScratchWorkspace` (`gitea/workspace.ts`) is the one scope check, always on the materialized definition; child runs on it get no overrides and push `orch/<run id>`.
  - Attachments (issue #157, `attachments.ts` `AttachmentService`, `api/task-attachments.ts`, table `task_attachments`): `POST /api/task-attachments` streams the raw body to `<dataDir>/attachments/<ULID>` (`0600` in a `0700` dir; the id is the file name, the untrusted `Content-Disposition` name is metadata only) and stores a staged row; `POST /api/tasks` with `CreateTaskBody.attachmentIds` (≤ `TASK_ATTACHMENT_IDS_MAX`) claims them in the creation transaction (`claimForTask`: all or none, owner-bound, unexpired, unclaimed). Bytes and names never reach a prompt, a message or a model; `forTask`/`pathOf` are the internal lookup for the runner slice (no download route). Limits in `config.attachments` (`maxFileBytes` 5 GiB, `quotaBytes` 20 GiB per owner incl. in-flight, `maxConcurrentUploads` 4 per owner, `stagingTtlMs`, `sweepIntervalMs`); `main.ts` raises `Bun.serve`'s `maxRequestBodySize` to `max(JSON_BODY_MAX_BYTES, maxFileBytes + 1)`, and every other route keeps the old `JSON_BODY_MAX_BYTES`: `readJson`/`readBoundedBody` while reading a body, `refuseOversizedBody` (`api/util.ts`, registered first in `createApp`) from a declared `Content-Length` before any handler. Both routes and `POST /api/tasks` check `X-Orch-Account` (`accountMatches`) against the session (`none` with auth off) and refuse a foreign `Origin` in every mode; the header is a consistency check, not authentication. `user-tools.test.ts`'s rule is untouched: no new web `api` method.
  - Child runs carry `RunOverrides` (`job.assign.overrides`): `workspaceRoot` (the task repo's local clone, absent for `github_repo` runs; the runner rejects a realpathed workspace outside it — the server only checks the path text and rejects `..`); the runner fetches remote branches on the host into `refs/orch/remote/<branch>` (never `refs/remotes/*`), starts the worktree or run repo from `baseBranch`, pushes to `pushBranch` (`--force-with-lease` only for `orch/*`) and opens PRs into `prBase`. The built-in resolve-conflicts flow (`builtin-flows.ts`) rebases a PR branch this way.
- **Runner job** (`runner/src/job.ts:runJob`):
  - Re-validates trust runner-side (`rejectReason`), then loops over steps with a `TemplateContext` (`{{inputs.x}}`, `{{steps.<id>.output}}` via `renderTemplate`).
  - Agent steps run `omp acp` over ACP (`acp-session.ts`). Output and findings come back through the per-run MCP server (`mcp-output.ts`, `/mcp/<runId>`, bearer secret).
  - Model switches (`model-switch.ts` `HarnessModelState`, `applyModels` in `job.ts`): config files are rewritten at once, the main model switches live via `session/set_config_option`; other roles restart `omp acp` before the next agent turn and `session/load` the same session (omp 18.22.2 only finds it after `prepareLoadArgv` links it into its default session dir).
  - `github_repo` runs (`workspace.ts:prepareGitHubRepo`) use a shared bare cache `dataDir/repos/<owner>/<name>.git` (lowercased, no configured remote, no token on disk, `gc.auto=0`/`maintenance.auto=false`, never pruned) and one independent run repo `dataDir/worktrees/<runId>` (`git init` plus `.git/objects/info/alternates`, not a `git worktree`). The host fetches under a per-repo lock; the sandbox mounts the cache read-only. Host git on the run repo pins `GIT_DIR`/`GIT_COMMON_DIR`/`GIT_WORK_TREE`; `git_commit` for `github_repo` runs inside the sandbox (`commitInSandbox`) so host git never writes into a `.git` the sandbox can modify.
  - `git_push` of a `github_repo` run never points host git at the run repo: `bundleInSandbox` exports the run's own commits from inside, and `git.ts:pushBundle` fetches the bundle into a throwaway host-only quarantine repo and pushes the resolved sha. The history below comes from the repo cache (alternates) and the shas the run fetched (`push-base.json` in the run dir; missing: full bundle). The quarantine also fetches the current tips of those branches, or a moved base would make git send the full history. A push of the run's own branch is leased against the commit the run last pushed (`push-head.json` or `pushedHead`), never plain `--force`.
- **Sandbox resources**: a flow's `sandbox.cpus`/`memoryMb` are optional without a schema default; built-in flows never set them. `runJob` resolves each on its own: flow value, else `sandbox.resources.manager` (manager runs) or `.sandbox` of the runner config. Quantities are parsed only in `runner/src/resources.ts`. `.egress` sizes the kubernetes squid pod; the docker egress container has no limits. The chart renders `runners.*.sandbox.resources` into runner.json (`runners.*.resources` is the runner pod itself).
- **Sandbox** (`SandboxProvider` in `runner/src/sandbox/types.ts`; `config.sandbox.provider` picks docker or kubernetes in `main.ts`). The provider's `sandboxHost` is where the sandbox reaches the runner's MCP/gateway ports (`hostUrl` in `sandbox/files.ts`; squid acl, MCP URL, models.yml); `reap()` removes leftovers at startup.
  - Docker (`sandbox/docker.ts`), per run: `--internal` network `orch-net-<runId>`, squid `orch-egress-<runId>` (`renderSquidConf` in `sandbox/egress.ts`), run container `orch-run-<runId>`, home volume `orch-home-<runId>` (removed in `destroy()` and by `reap()`). `sandboxHost` is `host.docker.internal`.
  - Hardening: `--cap-drop ALL`, no-new-privileges, host uid, no root inside; `$HOME` is the per-run volume (not tmpfs, which counts against `--memory`), `/tmp` tmpfs.
  - Syscall guard (`docker/sandbox-omp/orch-guard.c`, design comment at the top): a seccomp launcher at `/usr/local/bin/orch-guard` that refuses what `RuntimeDefault` forbids plus `ptrace`/`process_vm_*`, without a seccomp audit or AppArmor log entry on the node. `docker exec`/`kubectl exec` bypass the image ENTRYPOINT, so `Sandbox.exec` of both providers prefixes it (`probeGuard` in `sandbox/files.ts`, one probe per sandbox); an image without it runs unguarded with a run-log line. It takes effect only with both the sandbox image and the runner updated. `orch-guard.test.ts` evaluates the filter in a BPF interpreter: never make a denied call to test it. Tools that only make such calls are stubs (`blocked-tool.sh`).
  - Secrets: passed via `-e NAME` (docker env), never in argv. The gateway bearer is the only secret inside the sandbox; GitHub credentials stay on the server.
  - Kubernetes (`sandbox/kubernetes.ts`, design comment at the top; `deploy/kubernetes.md`): `kubectl` behind `KubeClient`. Per run (`<r>` lowercased run id, labels `orch.runner`/`orch.run`/`orch.role`): NetworkPolicies `orch-run-<r>`/`orch-egress-<r>` first, then squid.conf Secret + egress Pod + ClusterIP Service `orch-egress-<r>`, then env Secret (`envFrom`) + sandbox Pod `orch-run-<r>` (restricted pod security, runner uid, pinned to `NODE_NAME`). Mounts are subPaths of the data PVC (`dataClaim`, mounted at `dataDir` in the runner pod; `mountToSubPath`); `$HOME` is `runs/<runId>/home`, recreated per attempt and seeded from the image's `/home/agent` by an init container; `/tmp` is a memory emptyDir. `destroy()`/`reap()` delete `RUN_OBJECT_KINDS` by label. The provider's `sandboxHost` comes from `sandbox.kubernetes.sandboxHost` (default `POD_IP`). A run with `DEFAULT_SANDBOX_IMAGE` (managers, built-in flows, untouched flows) gets the runner's `sandbox.kubernetes.sandboxImage`.
  - Runner `dataDir` layout: `repos/<owner>/<name>.git` (shared bare caches; Gitea: `repos/@gitea/<base URL hash>/<owner>/<name>.git`), `worktrees/<runId>` (independent `github_repo` run repos, kept for retries; a manager's is removed when it ends), `runs/<runId>` (run dirs, snapshots, context), `checkouts/<runId>` (PR checkouts). Never prune `repos/`: live run repos borrow its objects through alternates. These four are `RUNNER_OWNED_DIRS` (`config.ts`): `allowedRoots` entries inside them are dropped at load, and `resolveWorkspacePath` refuses a `local_path` that is inside or contains one. On kubernetes they must be real directories on the PVC (`mountToSubPath` names them when a mount resolves off the claim).
- **Retry**: reuses the same run id with a `resumeFrom` cursor. `resumeRunnerId` pins `local_path` and `github_repo` runs to the runner holding the worktree/run repo, except from step 0: a `github_repo` run then starts afresh on any runner and replaces its own remote branch (`pushedHead`). ACP sessions do not resume; agent steps restart fresh.

## Key Directories

| Path | Purpose |
|---|---|
| `packages/protocol/src` | Pure zod schemas shared by everything: `flow.ts` (Step union, Workspace/Sandbox/Trigger), `events.ts` (`RunEvent`, `RUN_STATUSES`), `wire.ts`, `api.ts` (REST DTOs), `task.ts` (tasks, manager tools, run overrides), `model-policy.ts` (model profiles and policies), `template.ts` |
|`packages/server/src`|`copies.ts` + `git.ts` (Gitea copies of upstreams; the only place the server runs git), `*-ops.ts` + `run-queries.ts` (operations shared by REST and tools), `user-tools/` (tool registry), `mcp.ts` (the `/mcp` endpoint serving it), `api/` REST routes, `ws/` runner + browser sockets, `github/` (webhook, credentials, checks, report, sanitize), `gitea/` (API client, workspace check), `auth/` (HMAC cookie session, OAuth, MCP tokens), `db/` (drizzle schema + migrator) |
| `packages/server/drizzle/` | Generated SQL migrations `0000_init.sql`…; applied automatically at startup |
| `packages/runner/src` | `connection.ts` (WS + backoff + RPC), `outbox.ts` (durable seq'd events), `job.ts`, `acp-session.ts`, `harness/omp.ts`, `sandbox/`, `gateway.ts` (supervises `omp auth-broker`/`auth-gateway`), `mcp-output.ts`, `workspace.ts`, `git.ts`, `fs-rpc.ts`, `library.ts` (skills/commands scan) |
| `packages/web/src` | `main.tsx` (router + QueryClient), `routes/` (Flows, FlowEditor, BuiltinFlow, Runs, RunView, Runners, Settings), `components/`, `api.ts`, `ws.ts`, `runState.ts` |
| `docker/sandbox-omp`, `docker/egress` | Sandbox image (debian trixie, build tools, sha256-pinned `omp`/`mise`/`rustup`; runtimes pinned in `mise.toml`; `sandbox-guide.md` → `~/.omp/agent/AGENTS.md`; `orch-guard.c` syscall guard) and squid egress image |
| `deploy/` | `server.Dockerfile`, `runner.Dockerfile` (kubernetes runner: omp + sha-pinned kubectl, uid 1000, `HOME=/data/home`), `compose.yml` + `Caddyfile`, `orch-runner.service` (systemd), `*.example.json` configs, `kubernetes.md` (kubernetes runner: pod requirements, RBAC, NetworkPolicy CNI), `gitea/` (shared Gitea: compose; on Kubernetes it is part of the Helm chart) |
| `deploy/helm/agent-orchestrator` | Helm chart: server Deployment + one StatefulSet per kubernetes runner, RBAC, NetworkPolicies, Ingress, optional shared Gitea (`gitea.*`, `templates/gitea/`, own namespace, never the runners'); `ci/example-values.yaml`, `ci/gitea-values.yaml`; checked by `packages/runner/test/helm-chart.test.ts` (skipped without `helm`) |
| `scripts/build-images.ts` | Builds the images named in argv (`sandbox`, `egress`, `runner`, `server`; default `sandbox egress`) as `<--repository>/<--name image=name>:<--tag>` (default `orch/<name>:latest`) for `--platform` (default: host arch); `bun run images:k8s` builds all four |

## Development Commands

```sh
bun install
bun run images                     # build sandbox + egress Docker images (needs Docker)
echo '{}' > orch.server.json       # server defaults: 127.0.0.1:7800, ./data, auth none
bun packages/server/src/main.ts runner-token create --name laptop [--labels a,b] [--owner <login>]
bun run dev                        # server :7800 (watch), runner, vite :5173
bun run typecheck                  # tsc -p tsconfig.json --noEmit (src, test, scripts)
bun test                           # all tests
bun test packages/server/test/api.test.ts   # single file
bun test -t "flows API"            # filter by name
bun run db:generate                # after editing packages/server/src/db/schema.ts
cd packages/web && bun run build   # web dist served by server at runtime
```

There is no lint or format tooling (no biome/eslint/prettier). CI (`.github/workflows/ci.yml`) gates on typecheck, tests, the web build, `shellcheck` of `*.sh` and `helm lint` of the chart.

## Code Conventions & Common Patterns

- **Validate with zod at every boundary**: config, REST bodies, WS frames (`ServerMessage.safeParse`), and MCP tool args.
  - Unions use `z.discriminatedUnion` on a literal tag (`kind`/`type`/`t`/`method`).
  - Each schema `X` has an inferred type with the same name.
  - Put shared shapes in `@orch/protocol`, never duplicate them per package.
- **API errors**: `{ error: string }` or `{ errors: ["path: message"] }` (`server/src/ops.ts:issueMessages`). Web `api.ts` throws `ApiRequestError(status, message, errors)`; a 401 redirects to `/auth/login`.
- **Dependency injection**: manual, with no framework.
  - Server: one `AppDeps` interface (`server/src/deps.ts`), built by `createDeps(config, opts)`, consumed by `createApp(deps)`, plus plain classes taking deps in the constructor (`Hub`, `RunService`, `Scheduler`).
  - Runner: composition root in `runner/src/main.ts` wires lambdas (`emit → outbox.append`, `rpc → conn.rpc`) into `JobManager` via `JobDeps`.
  - Swap seams (`SandboxProvider`, injected `fetch` for `GitHubApi`) instead of mocking modules.
- **Persistence**: synchronous `bun:sqlite` + drizzle (`.get()/.all()/.run()`); use `db.transaction(tx => …)` for multi-row invariants. Change the schema only in `db/schema.ts` and then run `db:generate`; never hand-edit `drizzle/meta`.
- **Async**:
  - Patterns in use: `Promise.withResolvers`, `AbortController`/`AbortSignal.timeout`, `Bun.sleep`, `void` for fire-and-forget stream pumps, memoized `??=` promises (e.g. `destroy()`).
  - Reconnects use exponential backoff (1→30s).
  - In the runner, only the outbox is durable; plain `send()` is lossy.
- **Naming**:
  - Files: kebab-case in runner/server (`acp-session.ts`, `fs-rpc.ts`); PascalCase React components and routes.
  - Classes: `XService`, `XManager`, `XProvider`.
  - Timeout/limit constants: `SCREAMING_SNAKE` (`RUNNER_LOST_MS`).
  - Ids: ULIDs. Timestamps: epoch ms.
- **Imports**: extensionless relative imports (`./api/flows`), `node:` prefix for builtins, `import type` for type-only imports.
- **Logging**: `console.*` with a module prefix: `[scheduler] …`, `[runner ${id}] …`. There is no logger library. Errors are turned into strings with `err instanceof Error ? err.message : String(err)` (`errorText` in `runner/src/job.ts`, `errorMessage` in `web/src/api.ts`).
- **State**:
  - Server: authoritative state in SQLite; in-memory `Hub` only for live fan-out.
  - Web: TanStack Query for REST state; a pure reducer `applyRunEvent` (`runState.ts`) folds `RunEvent`s for the run view. Keep it pure, because it must stay replay- and dedupe-safe.
- **Comments**: explain *why*, especially protocol contracts and security constraints. Keep that style.
- **Security invariants (do not weaken)**:
  - Untrusted runs: no `local_path` or `github_repo` workspace, no action steps, no `approval: ask`, no open network. These are checked on both server and runner.
  - PR title/body are wrapped in `<untrusted_pr_text>`; comments go through `neutralizeMentions`.
  - Runner paths must pass `allowedRoots` (realpathed) and must not overlap a runner-owned `dataDir` subdir (`ownedDirOverlap`); mount paths go through `assertMountPath` (docker).
  - Kubernetes sandboxes mount only realpathed subPaths of the data PVC; a non-`optional` mount outside `dataDir` fails the run. Pods are created only after the run's NetworkPolicies; the run env goes through a Secret, never argv or the Pod spec.
  - MCP tokens open only `/mcp`: never accept them in `requireSession`, `sessionUser` or the WebSockets, and never log or return one after its creation.
  - `/mcp` takes a token from the `Authorization` header only, never a session cookie or a token in the URL, and sends no CORS headers. It refuses a foreign `Origin` in every auth mode: with `none` that is all that keeps websites in the user's browser out. Never log `Authorization` headers or tool arguments.
  - WS close codes: 4401 unauthorized, 4403 bad Origin, 4404 not found, 4409 replaced connection.

## Important Files

- Entry points: `packages/server/src/main.ts` (`serve` | `runner-token create`), `packages/runner/src/main.ts`, `packages/web/src/main.tsx`.
- Wiring: `packages/server/src/app.ts`. WS routes are registered **before** REST so `/api/runs/:id/stream` isn't shadowed; the `*` fallback serves `packages/web/dist`.
- Config parsing:
  - `packages/server/src/config.ts`: `ORCH_SERVER_CONFIG`, default `./orch.server.json`; a missing file means all defaults; relative paths resolve against the config file's directory; `auth.mode:"github"` requires `github.kind:"app"`. `ORCH_SESSION_SECRET`, `ORCH_AUTH_PASSWORD`, `ORCH_GITHUB_TOKEN`, `ORCH_GITHUB_CLIENT_SECRET`, `ORCH_GITHUB_WEBHOOK_SECRET`, `ORCH_MATRIX_ACCESS_TOKEN`, `ORCH_GITEA_TOKEN` override the file's secrets in the branch it selects (`applySecretEnv`, before zod).
  - `packages/runner/src/config.ts`: `ORCH_RUNNER_CONFIG`, default `~/.agent-orchestrator/runner.json`. `ORCH_RUNNER_TOKEN` overrides `token` (scrubbed from omp's env in `gateway.ts`). `sandbox.kubernetes` defaults come from the pod (`resolveKubernetesConfig`: service-account namespace, `POD_IP`, `NODE_NAME`).
- Example configs: `deploy/orch.server.example.json`, `deploy/runner.example.json`, `deploy/runner.laptop.example.json`, `deploy/runner.kubernetes.example.json`. Local `orch.server.json` / `orch.runner.json` are gitignored and may hold secrets; never commit or print them.
- `packages/web/vite.config.ts`: dev proxy for `/api` and `/auth` (rewrites Origin to the server's), plus exact-match regex keys `^/runner/ws$` (so the `/runners` SPA route isn't proxied) and `^/mcp$` (keeps the client's Origin, so the server can refuse foreign ones).
- `data/orch.sqlite`: live local DB (~640 MB). Never read, modify, or commit it.

## Runtime/Tooling Preferences

- **Bun ≥ 1.4 only**: runtime, package manager (`bun.lock`), test runner, and script runner. Use `bun`/`bunx`, never npm/pnpm/node.
  - Runner code relies on `Bun.spawn`, `Bun.serve`, and Bun's `WebSocket` headers option (cast in `connection.ts`).
- TypeScript 7 (`tsc` is typecheck only, `noEmit`). `module: Preserve`, `moduleResolution: bundler`, `strict`, `jsx: react-jsx`, `types: ["bun"]`. Bun runs the TS directly; Vite bundles the web app.
- Web stack: React 19, react-router 7, TanStack Query 5, `@xyflow/react`, plain CSS (`styles.css`, utility-ish classes like `row gap`, `btn small`, `muted`).
- External requirements: Docker, `git` for the runner and the server (repository copies), and an `omp` CLI that is logged in for the runner. Run `bun run images` before running jobs.
- Deploy:
  - Server: `orch/server` image behind Caddy (`deploy/compose.yml`, env `ORCH_DOMAIN`).
  - Runners: run bare on hosts via systemd. `hostBind` must be reachable from containers (docker bridge IP on Linux).
  - Kubernetes: server, kubernetes runners and the optional Gitea via the Helm chart (`deploy/helm/agent-orchestrator/README.md`).

## Testing & QA

- Framework: `bun:test` (`describe/test/expect`). Tests live in `packages/<pkg>/test/*.test.ts` and mirror `src/` names (`outbox.test.ts` ↔ `src/outbox.ts`). They import `../src/...`.
- No coverage config or threshold. Add tests for behavior changes in protocol, scheduler, run projection, wire handling, and sandbox config.
- Isolation patterns to reuse:
  - **Server**: `packages/server/test/helpers.ts`.
    - `testDeps()` builds `createDeps` over `createDb(":memory:")`.
    - HTTP goes through `createApp(deps)` + `app.request()` (no listener).
    - Other helpers: `flowDef()`, `addRunner`, `connectRunner` (attaches a `FakeLink` and marks it replayed), `addRun`.
  - **GitHub**: inject a fake `fetch` into `new GitHubApi(fetch, "https://gh.test", …)`. Never hit real network.
  - **Runner**:
    - `FakeSandboxProvider implements SandboxProvider` (Docker is never invoked in tests).
    - Scripted ACP agent `test/fixtures/fake-agent.ts`: prompt keywords `write`, `slow`, `ask`, `read`, `echo`.
    - `test/fixtures/fake-print.ts` for headless `omp -p`.
  - **WS**: real loopback `Bun.serve({ port: 0, hostname: "127.0.0.1" })`.
  - **FS**: `mkdtempSync(join(tmpdir(), "x-"))` + `rmSync(..., { recursive: true, force: true })` in before/after hooks.
- Web tests cover pure logic only (`runState.test.ts`, `checkoutCommand.test.ts`). For UI changes, check the real UI via `bun run dev` → http://localhost:5173.
- Before finishing: run `bun run typecheck` and `bun test`.
