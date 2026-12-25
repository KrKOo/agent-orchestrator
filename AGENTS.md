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
- **assistant**: one chat per user (`assistant_conversations`, `assistant_messages`, `assistant_actions`) with an agent that operates the orchestrator through the user tools; its run has `runs.role = "assistant"`, flow id `builtin:assistant`, the workspace `empty`, and works like a manager run.
- **action**: a tool call of the assistant that waits for the user's confirmation.
- **integration branch**: `orch/task-<task id, lowercased>` per task and repo; worker PRs target it, the manager squash-merges them and opens one final PR to the default branch.
- **copy**: private Gitea repository the server fills with a public GitHub repository's (the **upstream**) branches and tags, for a task repo sent with `copy: true` (`tasks.copies`).
- **binding**: `bindings` entry (flow-level field path or step field → input key) that lets a non-GitHub input set a flow setting; applied by `materializeFlow` at run creation, an empty input keeps the field's value.

## Architecture & Data Flow

Bun monorepo with four workspaces: `@orch/protocol`, `@orch/server`, `@orch/runner`, `@orch/web`.

```mermaid
flowchart LR
  Web[web: React SPA] -- REST /api/* + WS /api/runs/:id/stream, /api/tasks/:id/stream --> Server
  GH[GitHub webhooks] --> Server
  Server[server: Hono + SQLite] -- WS /runner/ws job.assign / manager.inbox / assistant.inbox / rpc.call --> Runner
  Runner -- job.* events via outbox, RPC github.* / manager.tool / assistant.tool --> Server
  Runner --> Sandbox[Docker sandbox: omp acp]
  Sandbox -- MCP submit_output/report_finding, manager tools --> Runner
  Sandbox -- only route out --> Egress[squid egress per run]
  Server -- check runs / comments --> GH
```

- **Run lifecycle**:
  1. Flow stored in `flows` (JSON `definition`).
  2. `createRun.ts:insertRun` creates the run and its pending `runSteps`. Its `runs.definition` is the materialized copy (`materializeFlow`: input values written into bound fields, bindings removed, revalidated), so scheduler, runner and retry only see final values.
  3. `scheduler.ts` (`kick()` every 5s + on demand) assigns queued runs, oldest first, to the least-loaded eligible runner. Eligibility checks: labels, `maxConcurrentJobs` (manager runs count against `maxManagers` instead, so a manager never blocks its own children, and assistant runs against `maxAssistants`, so nothing blocks a chat), `maxConcurrentPerRepo`, trust, and `allowedRoots` containment (`local_path` only; a `github_repo` lives in the runner's own `dataDir`).
  4. The runner streams `job.events`.
  5. `RunService.ingest` (`runs.ts`) persists into `run_events` and projects into `runs`/`run_steps`/`findings`.
  6. `Hub` (`hub.ts`) fans out to browser subscribers.
  - A write to a run's status that no `RunEvent` reports (assign, requeue, approve, `job.finished`) must call `hub.publishRunChange`, or the live Matrix dashboard (`matrix-dashboard.ts`) misses it.
  - `runs.definition` is the run's own copy of the flow; `PUT /api/runs/:id/models` rewrites its `harness` models even while the run is live. For a live run the holding runner switches first (`job.setModels`); its `run.models` event is projected into `runs.definition` too, so the stored models follow the runner even when the API call timed out.
  - `runs.pushedHead` is the last commit the run pushed to its own branch (`run.pushed`, projected also on finished runs, kept by retries). `job.assign` carries it, so a step-0 retry on another runner can lease against it.
- **Wire protocol** (`protocol/src/wire.ts`, `WIRE_PROTOCOL = 17`):
  - Handshake: `hello` → `welcome {lastAckedSeq}` → runner replays its outbox → `replayed`. The server assigns no jobs before `replayed` (`hub.setReplayed`). On `welcome` the runner reconciles (`JobManager.reconcileHeld`): runs listed that it has no job for (it restarted) are reported as `job.rejected` `runner_restarted`, so they end with a `run.status` event instead of staying live; local jobs the server no longer lists (it ended them) are silenced and aborted, freeing their slot.
  - Events are at-least-once, deduped by `(runId, seq)`, and acked via `job.ack`.
  - `step.input` reports the texts a step received in one pass, templates resolved (`emitInput` in `job.ts`, bounded by `stepInputField`). Never put the sandbox env, tokens or the MCP bearer in it. Not projected by the server; the web maps it with the step definition in `web/src/stepInput.ts`.
  - The runner re-sends `hello` when capabilities change (skills/commands rescan, gateway models).
- **RPC**:
  - runner→server: `github.token`, `github.createPullRequest`, `github.createComment`, `gitea.token`, `gitea.createPullRequest`, `manager.tool`, `assistant.tool`. Authorization lives in `server/src/ws/runner.ts:handleRunnerRpc` (`manager.tool`: `manager-tools.ts`). Comment targets are resolved server-side, never taken from the runner. Both `createPullRequest` RPCs return the run's already open pull request for a duplicate (`ensurePullRequest` in `repo-api.ts`), so a retry from step 0 passes its PR step. `gitea.*` is only for owner runs on their own `github_repo` workspace with `host: "gitea"`, for a task's run only when that is one of its task's Gitea repos or the task's scratch repo (`giteaAccess`); the Gitea token itself is not repo-scoped, so it must stay out of sandboxes, and host git carrying it follows no redirects and ignores the host's git config (`remoteGit` in `runner/src/git.ts`).
  - The web UI gets the Gitea `url` and `org` from `GET /api/gitea` (null when not configured), behind the session check: never the token, and neither value in the public `/api/me`. `web/src/gitHost.ts` holds the host rules of the UI (workspace select, PR step conversion, links built on the configured `url`, never on a URL from step output). Compare `host === "gitea"`; the field is absent on older GitHub flows.
  - server→runner: `fs.list` and `job.setModels` (`Hub.rpc`, typed by `ServerRpcMethods`). `DELETE /api/runners/:id` sends `job.cancel` for held runs, deletes the row (revoking the token) and closes the link with 4401 (`Hub.disconnectRunner`).
- **MCP tokens** (`server/src/auth/mcp-tokens.ts`, table `mcp_tokens`, REST `api/mcp-tokens.ts`, web `/settings`): personal access tokens (`orch_mcp_…`) for the server's own `/mcp` endpoint (below); unrelated to the runner's per-run MCP server. Only the sha256 is stored; the plaintext is in the create response and nowhere else. `authenticateMcp` is their only consumer: it re-checks the owner's user row on every call with `userFitsAuth` (`auth/users.ts`), as `sessionUser` does (which also checks the cookie's login), and with auth mode `none` lets everyone in as `{ user: null }`. The password user has one id under every username, so `upsertUser` deletes its tokens when the username changes; tokens survive a changed `password` or `sessionSecret`. `lastUsedAt` is written at most once a minute. The web page is `/settings` because `/mcp` belongs to the endpoint.
- **MCP endpoint** (`server/src/mcp.ts`, `/mcp`): serves the user tools to the agents users connect themselves. Stateless Streamable HTTP with a new SDK `Server` and transport per request, always closed; JSON responses, POST only (405 otherwise). It is the low-level `Server`, since `McpServer` would rebuild the schemas and lose strictness: `tools/list` maps `USER_TOOLS`, `tools/call` goes through `runUserTool`, and its errors are results with `isError`. Checks run before the body is read: `originAllowed` (403), method, `authenticateMcp` (401). Tools act as the token's user. `liftIdleTimeout` (`api/util.ts`) lifts the 10 s idle timeout of `Bun.serve`.
- **Shared operations** (`server/src/ops.ts`): what a user can do is a plain function returning `Op<T>` (`ok` plus data, or an HTTP-shaped `OpError`), free of Hono: `flow-ops.ts`, `run-ops.ts` (writes, with their request body schemas), `run-queries.ts` (list, detail, events), `runner-ops.ts`, `server-info.ts`; tasks use `TaskService` and `handoff.ts`. REST handlers only parse, call and map; put logic and database writes into the operation, since the manager tools, the Matrix bridge and the user tools call the same ones.
- **User tools** (`server/src/user-tools/`): the registry `USER_TOOLS` has a tool for every action of the web UI, run by `runUserTool(ctx, name, args)` for the acting user. It is the registry only; `mcp.ts` serves it.
  - **A new method of the web `api` object needs a tool (its `webMethods`) or an entry with a reason in `EXCLUDED_WEB_METHODS`**; `user-tools.test.ts` fails otherwise. What the UI learns only over a WebSocket must be reachable too: `get_run` has the open requests (`ManagerService.openRequests` plus `openElicitations`), `get_task` the open question.
  - Neither Hono nor MCP may be in its module graph (tested).
  - Arguments are strict at every level (`unknownFields` finds nested keys zod would strip). Throw `UserToolError` for failures the caller should read; any other error is logged and answered with a generic message.
  - Results stay below `RESULT_MAX`. Show stored values with `show(value, source, room, pointer)` (`documents.ts`), which cuts them (`bounded.ts`) and leaves markers naming the `read_text` call for the rest; a new source needs a case in `loadDocument` that yields the same value. Page lists with `page`. List arguments that are stored as configuration or prompts in the tool's `complete`, so a cut marker is never saved.
  - Only `create_flow` carries the schema of a flow definition; its texts are the `.describe()`s in `protocol/src/flow.ts` and `task.ts`. Do not describe schemas the manager tools share (`InterventionAnswer`, `InterventionChoice`, `RepoHost`) in place: that changes the manager tools' JSON Schemas.
- **Tasks** (`protocol/src/task.ts`, `server/src/tasks.ts`, `manager.ts`, `manager-tools.ts`, `runner/src/inbox-loop.ts`):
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
  - Startable built-in flows (`STARTABLE_BUILTIN_FLOWS` in `builtin-flows.ts`: `builtin:implement`, `builtin:investigate`): built per task repo with the task's `managerModels`, never stored in `flows`; `start_run` takes `repo`/`host` for them (`flowToStart`), and `allowNetworkModes` applies as for manager-created flows. `builtin:manager` and `builtin:resolve-conflicts` are not startable. (`builtin:assistant` is in no list at all.) `BUILTIN_FLOW_ROWS` (`builtin-catalog.ts`) shows all four in `GET /api/flows` (after the stored flows) and `GET /api/flows/:id` as `BuiltinFlowRow`: built by the same definition functions, but without `workspace`, `harness` and `trigger`, which the task decides, so a placeholder never reaches the UI. A new built-in flow needs an entry there with a user-facing description. The web shows them read-only (`routes/BuiltinFlow.tsx`), and the REST writes and run start refuse `builtin:` ids with 409. In `builtin:implement` the review loop has `onExhausted: "fail"`, so unapproved work never becomes a PR; its prompts repeat the requirements because a retry starts a new agent session. `list_flows` returns `{ flows, models }`; `create_flow`/`update_flow` return `warnings` (`flowWarnings`), never a refusal for them.
  - Scratch repo (`tasks.scratchRepo`, tool `create_scratch_repo`): one private Gitea repo per task, `<org>/scratch-<task id, lowercased>`. `isTaskScratchWorkspace` (`gitea/workspace.ts`) is the one scope check, always on the materialized definition; child runs on it get no overrides and push `orch/<run id>`.
  - Child runs carry `RunOverrides` (`job.assign.overrides`): `workspaceRoot` (the task repo's local clone, absent for `github_repo` runs; the runner rejects a realpathed workspace outside it — the server only checks the path text and rejects `..`); the runner fetches remote branches on the host into `refs/orch/remote/<branch>` (never `refs/remotes/*`), starts the worktree or run repo from `baseBranch`, pushes to `pushBranch` (`--force-with-lease` only for `orch/*`) and opens PRs into `prBase`. The built-in resolve-conflicts flow (`builtin-flows.ts`) rebases a PR branch this way.
- **Assistant** (`protocol/src/assistant.ts`, `server/src/assistant/`, `api/assistant.ts`, `ws/assistant-stream.ts`):
  - `AssistantService` is the channel-neutral core: no Hono, WebSocket or Matrix in its module graph (tested). REST always sets channel `web`.
  - It shares the inbox with tasks: `runInboxLoop` and `RunInbox` on the runner, `run-inbox.ts` (frames, acks, first end) on the server. `manager.reply` and `manager.consumed` are the events of both roles. The server renders each inbox item (`inboxItem`), escaping the event and page tags. "Stop" (`assistant.stop`) ends the current reply and covers user messages only (`stoppedSeq`): those the agent has not got start no turn or run anymore, but go in front of its next turn as `<stopped_message>` context (`RunInbox`; delivered while the run's brief lacks them, `sentStop.briefedSeq`; `assistant_messages.stopped` keeps the mark for the briefs of all later runs). Events still need their turn. The last stop is sent again on `replayed` before the inbox (`sentStop`); the runner applies each `stopId` once. A turn stopped before its prompt went out is `unsent`: its events and the first prompt go into the next turn. A queued run with nothing left to answer is cancelled (`cancelIdleQueued`), also one a full runner sent back after a stop.
  - Every user tool declares `assistant: "auto" | "confirm" | "excluded"` (type error and failing test without it); destructive ones are never `auto`. `confirmWhen` can only raise `auto` to `confirm`, by the validated arguments. A tool that can need a confirmation has a `summary`: plain text built from the stored call and the current state, values through `plainValue`, names through `quoted`/`target` (`user-tools/summary.ts`) so that data cannot fake a line. It shows everything (`describe`, `changes`): never cut a value in it, since a cut could hide what the user confirms; a call over `SUMMARY_MAX` is refused. `/mcp` ignores all of this.
  - What the assistant reads has its wrapper tags escaped (`escapeTags`; `ASSISTANT_ESCAPED_TAGS` lists them all, so a new one belongs there); tool results and errors go through `toolText`. `checkAssistantCall` refuses arguments with a tag in that escaped form (`hasEscapedTag`), or the escape would be stored in prompts and messages; it is never undone silently. `/mcp` results are not escaped, and its calls are not checked. In the brief, further lines of an entry are indented (`indented`), so that no quoted text can pass for a message of the user.
  - A `confirm` call becomes a `pending` row. `confirm()` claims it with one conditional update `pending → running` (committed with `synchronous = FULL`) before the tool runs; the result and its inbox message are one transaction (`settle`). `resume()`, once the port is bound and before any request is handled (one synchronous block in `main.ts`), turns `running` into `interrupted` (outcome unknown) and never runs it again. Only `confirm()` may execute an action; nothing in a message may.
  - A card stays valid for 24 hours, so a tool that replaces or relies on state its `summary` shows also declares it as `basis`: `confirm()` compares it (`basisHolds`) in the same synchronous block as the claim and ends the action as `outdated` (409, nothing runs) when it changed. Leave out what changes on its own without making the card wrong. When only some changes do that, add `covers`: the basis is then stored as JSON instead of a fingerprint, and `covers` decides (`delete_runner`: further runs outdate the card, ended ones do not). A retry keeps the run id, so a card about one attempt of a run declares `attemptStart` (`run-inbox.ts`).
  - Known limit: the confirmation of open network access covers `start_run` and `create_task` of the assistant only. A task's manager may start the user's stored flows whatever their network mode (`flowToStart`), and answers permission requests of runs it handles; `create_task`, `post_task_message` and `set_run_handler` are `auto` by decision, so misled text can get there without a click.
  - `assistant.tool` is the only RPC an assistant run may use (`handleRunnerRpc` refuses it tokens and pull requests). It takes the user from the stored conversation and re-checks it with `userFitsAuth` (`auth/users.ts`) on every call.
  - Live text is not stored twice: `delta` items forward `acp.update` events, and a new subscriber's `live` text is rebuilt from `run_events` after the last finished turn. A turn that ends without a reply publishes an empty `live`. The state is `working` only once the run's step started: the run itself is `running` before its sandbox is made.
  - Assistant runs are private: look up runs named by id with `publicRun` (`run-queries.ts`), which does not know them, in every operation and tool; `listRuns` leaves them out. Only `api/runs.ts` and `ws/browser.ts` let the owner read one (`ownsRun`); writes there are 409.
- **Runner job** (`runner/src/job.ts:runJob`):
  - Re-validates trust runner-side (`rejectReason`), then loops over steps with a `TemplateContext` (`{{inputs.x}}`, `{{steps.<id>.output}}` via `renderTemplate`).
  - Agent steps run `omp acp` over ACP (`acp-session.ts`). Output and findings come back through the per-run MCP server (`mcp-output.ts`, `/mcp/<runId>`, bearer secret).
  - Model switches (`model-switch.ts` `HarnessModelState`, `applyModels` in `job.ts`): config files are rewritten at once, the main model switches live via `session/set_config_option`; other roles restart `omp acp` before the next agent turn and `session/load` the same session (omp 18.22.2 only finds it after `prepareLoadArgv` links it into its default session dir).
  - `github_repo` runs (`workspace.ts:prepareGitHubRepo`) use a shared bare cache `dataDir/repos/<owner>/<name>.git` (lowercased, no configured remote, no token on disk, `gc.auto=0`/`maintenance.auto=false`, never pruned) and one independent run repo `dataDir/worktrees/<runId>` (`git init` plus `.git/objects/info/alternates`, not a `git worktree`). The host fetches under a per-repo lock; the sandbox mounts the cache read-only. Host git on the run repo pins `GIT_DIR`/`GIT_COMMON_DIR`/`GIT_WORK_TREE`; `git_commit` for `github_repo` runs inside the sandbox (`commitInSandbox`) so host git never writes into a `.git` the sandbox can modify.
  - `git_push` of a `github_repo` run never points host git at the run repo: `bundleInSandbox` exports the run's own commits from inside, and `git.ts:pushBundle` fetches the bundle into a throwaway host-only quarantine repo and pushes the resolved sha. The history below comes from the repo cache (alternates) and the shas the run fetched (`push-base.json` in the run dir; missing: full bundle). The quarantine also fetches the current tips of those branches, or a moved base would make git send the full history. A push of the run's own branch is leased against the commit the run last pushed (`push-head.json` or `pushedHead`), never plain `--force`.
- **Empty workspace** (`RunWorkspace` kind `empty`): only in `RunDefinition`, never in `FlowDefinition`, so no flow can name it; `insertRun` and the runner's `rejectReason` allow it for assistant runs only. The runner creates `dataDir/runs/<runId>/workspace-<runner tag>` and mounts it read-write (kubernetes: as a subPath of the data PVC), deletes the whole run dir after the run (renamed to `runs/.removed-<runner tag>-<runId>` first), and sweeps its own leftovers at startup (`sweepEmptyWorkspaces`: listed before the runner connects, deleted in the background); directories the agent made read-only are unlocked for that (`removeTree`, with the system's `rm` and `chmod` and a time limit, since the agent picks depth and names). Both happen only once the sandbox is known to be gone (`destroy()` and `reap()` return whether it is, a failed `create()` throws `SandboxLeftError` otherwise), since a live agent could redirect the deletion with symlinks; else the directory waits for a later startup. The tag (`runnerTag`) keeps a starting runner off the live chats of others on a shared PVC.
- **Sandbox resources**: a flow's `sandbox.cpus`/`memoryMb` are optional without a schema default; built-in flows never set them. `runJob` resolves each on its own: flow value, else `sandbox.resources.manager` (manager and assistant runs) or `.sandbox` of the runner config. Quantities are parsed only in `runner/src/resources.ts`. `.egress` sizes the kubernetes squid pod; the docker egress container has no limits. The chart renders `runners.*.sandbox.resources` into runner.json (`runners.*.resources` is the runner pod itself).
- **Sandbox** (`SandboxProvider` in `runner/src/sandbox/types.ts`; `config.sandbox.provider` picks docker or kubernetes in `main.ts`). The provider's `sandboxHost` is where the sandbox reaches the runner's MCP/gateway ports (`hostUrl` in `sandbox/files.ts`; squid acl, MCP URL, models.yml); `reap()` removes leftovers at startup.
  - Docker (`sandbox/docker.ts`), per run: `--internal` network `orch-net-<runId>`, squid `orch-egress-<runId>` (`renderSquidConf` in `sandbox/egress.ts`), run container `orch-run-<runId>`, home volume `orch-home-<runId>` (removed in `destroy()` and by `reap()`). `sandboxHost` is `host.docker.internal`.
  - Hardening: `--cap-drop ALL`, no-new-privileges, host uid, no root inside; `$HOME` is the per-run volume (not tmpfs, which counts against `--memory`), `/tmp` tmpfs.
  - Secrets: passed via `-e NAME` (docker env), never in argv. The gateway bearer is the only secret inside the sandbox; GitHub credentials stay on the server.
  - Kubernetes (`sandbox/kubernetes.ts`, design comment at the top; `deploy/kubernetes.md`): `kubectl` behind `KubeClient`. Per run (`<r>` lowercased run id, labels `orch.runner`/`orch.run`/`orch.role`): NetworkPolicies `orch-run-<r>`/`orch-egress-<r>` first, then squid.conf Secret + egress Pod + ClusterIP Service `orch-egress-<r>`, then env Secret (`envFrom`) + sandbox Pod `orch-run-<r>` (restricted pod security, runner uid, pinned to `NODE_NAME`). Mounts are subPaths of the data PVC (`dataClaim`, mounted at `dataDir` in the runner pod; `mountToSubPath`); `$HOME` is `runs/<runId>/home`, recreated per attempt and seeded from the image's `/home/agent` by an init container; `/tmp` is a memory emptyDir. `destroy()`/`reap()` delete `RUN_OBJECT_KINDS` by label. The provider's `sandboxHost` comes from `sandbox.kubernetes.sandboxHost` (default `POD_IP`). A run with `DEFAULT_SANDBOX_IMAGE` (managers, built-in flows, untouched flows) gets the runner's `sandbox.kubernetes.sandboxImage`.
  - Runner `dataDir` layout: `repos/<owner>/<name>.git` (shared bare caches; Gitea: `repos/@gitea/<base URL hash>/<owner>/<name>.git`), `worktrees/<runId>` (independent `github_repo` run repos, kept for retries; a manager's is removed when it ends), `runs/<runId>` (run dirs, snapshots, context), `checkouts/<runId>` (PR checkouts). Never prune `repos/`: live run repos borrow its objects through alternates. These four are `RUNNER_OWNED_DIRS` (`config.ts`): `allowedRoots` entries inside them are dropped at load, and `resolveWorkspacePath` refuses a `local_path` that is inside or contains one. On kubernetes they must be real directories on the PVC (`mountToSubPath` names them when a mount resolves off the claim).
- **Retry**: reuses the same run id with a `resumeFrom` cursor. `resumeRunnerId` pins `local_path` and `github_repo` runs to the runner holding the worktree/run repo, except from step 0: a `github_repo` run then starts afresh on any runner and replaces its own remote branch (`pushedHead`). ACP sessions do not resume; agent steps restart fresh.

## Key Directories

| Path | Purpose |
|---|---|
| `packages/protocol/src` | Pure zod schemas shared by everything: `flow.ts` (Step union, Workspace/Sandbox/Trigger), `events.ts` (`RunEvent`, `RUN_STATUSES`), `wire.ts`, `api.ts` (REST DTOs), `task.ts` (tasks, manager tools, run overrides), `template.ts` |
|`packages/server/src`|`copies.ts` + `git.ts` (Gitea copies of upstreams; the only place the server runs git), `*-ops.ts` + `run-queries.ts` (operations shared by REST and tools), `run-inbox.ts` (inbox of manager and assistant runs), `user-tools/` (tool registry), `assistant/` (the users' assistant chats), `mcp.ts` (the `/mcp` endpoint serving it), `api/` REST routes, `ws/` runner + browser sockets, `github/` (webhook, credentials, checks, report, sanitize), `gitea/` (API client, workspace check), `auth/` (HMAC cookie session, OAuth, MCP tokens), `db/` (drizzle schema + migrator) |
| `packages/server/drizzle/` | Generated SQL migrations `0000_init.sql`…; applied automatically at startup |
| `packages/runner/src` | `connection.ts` (WS + backoff + RPC), `outbox.ts` (durable seq'd events), `job.ts`, `acp-session.ts`, `harness/omp.ts`, `sandbox/`, `gateway.ts` (supervises `omp auth-broker`/`auth-gateway`), `mcp-output.ts`, `workspace.ts`, `git.ts`, `fs-rpc.ts`, `library.ts` (skills/commands scan) |
| `packages/web/src` | `main.tsx` (router + QueryClient), `routes/` (Flows, FlowEditor, BuiltinFlow, Runs, RunView, Runners, Settings), `components/`, `api.ts`, `ws.ts`, `runState.ts` |
| `docker/sandbox-omp`, `docker/egress` | Sandbox image (debian trixie, build tools, sha256-pinned `omp`/`mise`/`rustup`; runtimes pinned in `mise.toml`; `sandbox-guide.md` → `~/.omp/agent/AGENTS.md`) and squid egress image |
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
  - The assistant reads untrusted text, so the server and not its prompt decides what it may do: never weaken a tool's `assistant` policy, and never let anything but the owner's confirm request run a pending action.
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
