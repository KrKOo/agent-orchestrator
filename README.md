# Agent Orchestrator

Runs multi-step AI-agent **flows** (prompt → skill → command → slash command → shell command → git commit → push → PR, or pull request review → GitHub review — with loops such as review → fix until approved, and branches such as "fix only when the review asks for it") inside hardened Docker sandboxes, driven from a web UI with live token streaming.

- `packages/protocol` — flow schema + validation, templates, run events, runner wire protocol, REST types.
- `packages/server` — Hono API, SQLite (drizzle), scheduler, runner/browser WebSockets, GitHub (PAT or App: login, webhooks, Checks, reviews).
- `packages/runner` — connects out to the server, supervises `omp auth-broker`/`auth-gateway`, runs jobs: workspace (git worktree or PR checkout), Docker sandbox + squid egress proxy, `omp acp` over ACP, MCP output server, subagent transcript tail.
- `packages/web` — React UI (flow editor, run view, runners).
- `docker/` — sandbox (`orch/sandbox-omp`) and egress (`orch/egress`) images. `deploy/` — server image, compose + Caddy, runner systemd unit, example configs, `gitea/` (shared Gitea).

## Local setup (M1)

Requires Bun ≥ 1.4, Docker, and `omp` logged in (`omp login`).

```sh
bun install
bun run images                                   # builds orch/sandbox-omp + orch/egress
echo '{}' > orch.server.json                     # all defaults: 127.0.0.1:7800, ./data, auth none
bun packages/server/src/main.ts runner-token create --name laptop   # prints runnerId + token once
```

`~/.agent-orchestrator/runner.json` (override path with `ORCH_RUNNER_CONFIG`):

```json
{ "runnerId": "<from CLI>", "token": "<from CLI>", "allowedRoots": ["/Users/me/Documents"] }
```

Other runner fields (defaults): `serverUrl` (`ws://127.0.0.1:7800/runner/ws`), `labels`, `maxConcurrentJobs` (2), `maxManagers` (1; task managers at once), `maxAssistants` (2; [assistant](#assistant-api) chats at once), `acceptUntrusted` (false), `dataDir` (`~/.agent-orchestrator/runner`), `skillDirs`, `commandDirs` (`~/.omp/agent/*`, `~/.claude/*`), `ports` (`mcp` 7802, `broker` 7803, `gateway` 7804), `hostBind` (`127.0.0.1`; docker bridge IP on Linux), `dockerRuntime` (e.g. `runsc`), `git.authorName/authorEmail`, `sandbox` (`{provider: "docker"}`; `{provider: "kubernetes", kubernetes: {…}}` for a runner inside a cluster, see [`deploy/kubernetes.md`](deploy/kubernetes.md)).

`sandbox.resources` sets the CPU and memory of sandboxes whose flow leaves them unset, for both providers: `sandbox`
(default `{cpu: "1", memory: "2Gi"}`) for all runs but managers and assistants, `manager` (`{cpu: "500m", memory: "1Gi"}`) for
both of these. Every field falls back on its own. `egress` (`{cpu: "250m", memory: "512Mi"}`) sizes the squid pod of Kubernetes
runners only; the Docker egress container has no limits. In a flow, `sandbox.cpus` and `sandbox.memoryMb` win over the
runner's defaults, each on its own. Flows saved with values (2 CPUs and 4096 MB were stored by default) keep them until
the fields are cleared in the flow editor. Quantities and quota sizing: [`deploy/kubernetes.md`](deploy/kubernetes.md#sandboxresources).

```sh
bun run dev     # server :7800 (serves packages/web/dist), runner, vite :5173
bun test
```

Server config (`ORCH_SERVER_CONFIG`, default `./orch.server.json`; `bun run dev` uses the repo-root file): `bind`, `dataDir`, `publicUrl`, `auth` (`{mode:"none"}` | `{mode:"github", allowedLogins, sessionSecret}` | `{mode:"password", username, password, sessionSecret}`), `github` (`null` | `{kind:"pat", token}` | `{kind:"app", appId, privateKeyPath, clientId, clientSecret, webhookSecret}`, plus optional `apiBaseUrl`, `webBaseUrl`, `maxConcurrentPerRepo`).

### Sandbox guarantees

- Per run: `--internal` Docker network; the only route out is a per-run squid proxy (`gateway_only` | `allowlist` | `open`).
- Run container: `--cap-drop ALL`, `no-new-privileges`, host uid. `$HOME` is a per-run Docker volume
  (`orch-home-<runId>`, removed with the sandbox and by the runner's startup cleanup); `/tmp` is tmpfs.
  `.git/hooks` and `.git/config` are mounted read-only over the repo.
- Model access goes through the host `omp auth-gateway`; the gateway bearer is the only secret in the sandbox.
- Kubernetes runners map the same design onto pods: per-run NetworkPolicies instead of the `--internal` network, a
  squid egress pod, a sandbox pod under the restricted pod security profile, mounts only from the runner's data PVC.
  Isolation needs a NetworkPolicy-enforcing CNI; see [`deploy/kubernetes.md`](deploy/kubernetes.md).
- Flow models are picked from the gateway's model list (`/api/catalog`, advertised by online runners) in the
  flow editor; `harness.modelRoles` maps extra omp roles (`slow`, `plan`, `task`, …) to models, with `smol`
  (`smolModel`) and unset roles falling back to `model`.
- git commit/push run on the host. GitHub API calls run on the server. The agent never holds GitHub credentials.
- **Shell steps** run a templated command as `bash -c` in the sandbox at the workspace path. Template values
  reach the script as environment variables (`{{steps.<id>.output}}` is rewritten to `${ORCH_REF_n}` and the
  value is exported quoted), so untrusted text in them stays data and can never become shell code. Stdout is
  the step output (kept beyond 1 MB only as a truncation-marked prefix); stderr streams to the run log; a
  non-zero exit fails the step. Shell steps are allowed in pull request flows, but there they run in the PR
  author's checkout: anything the command executes from it (build scripts, tests, package installs) is
  untrusted code with the sandbox's network and gateway access. The flow editor warns about this.
- **Intervention steps** pause the run and open a chat under the step in the run view. Pick one of the run's
  sessions — the shared agent (ACP) session of prompt/skill/command steps, or the `omp -p` session of an
  earlier slash step (resumed with `--resume`) — and send any text, slash commands included; replies stream
  into the step's transcript. *Continue run* passes the selected session's latest reply on as
  `{{steps.<gate>.output}}`; later agent steps keep the chat in their context when they share the session.
  While it waits for you the run status is `awaiting_input` (it still holds its runner slot); it is `running` again
  while a reply is generated. Without a timeout the run waits until answered or cancelled.
- **Every step takes `timeoutSec`; `0` disables the timeout** — the step runs until it finishes or the run is
  cancelled (for intervention steps this is the same as leaving the field empty). The default is 1800 (30 min).
- **What a run was given**: the run view lists the run's parameters in a bar under its header, and each step opens with
  an *Input* section: its prompt, command, condition, message or sources, plus its settings. *As sent* is the text the
  step received, reported by the runner with templates resolved, for every loop pass (cut after 50,000 characters, which
  the page says); *Template* is the flow's text and lists the inputs and steps it reads. Steps that have not started,
  and runs from before this was recorded, show only the template, labelled as such.
- **Run names** identify runs on the Runs page. Give one in the Run dialog (`name` on
  `POST /api/flows/<id>/runs`, ≤120 chars), or check **Generate the name with an agent** (`autoName`) and the
  runner that picks up the run asks the flow's model to name it from the flow and its inputs before step 1 —
  one headless `omp -p --no-session --no-tools` prompt, its first reply line (clamped to 120 chars) becomes the
  run's name; the first name reported wins. Naming never fails a run: if it times out (60s, enforced inside the
  sandbox) or errors the run proceeds unnamed until a later retry names it. The Runs page and
  run view also identify runs by their GitHub inputs — issue and PR links are derived from the resolved inputs,
  so a queued issue run is recognizable before it even starts.
- **Retrying a failed or cancelled run** picks up where it stopped — same run, same transcript, same step outputs. **Retry**
  (header button) re-runs the first step that did not succeed or get skipped by a loop or condition (the last step if all did) and continues to the end;
  **Run from here** (per step) resets that step and everything after it, keeping earlier outputs — use it to recover
  from bad upstream output without rerunning what worked. Retrying from a later step of a local-path flow runs on
  the runner that ran the previous attempt and adopts its worktree as left; if that runner stays offline, the run
  fails with `resume_runner_lost` (retry from step 1 instead). Retrying from step 1 resets the worktree to the base
  ref; PR-checkout runs always start from a fresh checkout of the PR head. Outputs of skipped steps come back as
  `{{steps.…}}`, and the event transcript continues in one view with continuous sequence numbers even across runner
  restarts. Agent steps resume in a fresh session (ACP has no conversation resume); the sandbox is recreated per
  attempt, so `$HOME` and `/tmp` are not carried over. A retried intervention lists the run's sessions
  again: slash sessions continue their earlier conversation, the agent session is a new one that starts from its
  last result.
  Runs that publish a check run get a fresh one for the new attempt.

### Sandbox tooling

`orch/sandbox-omp` (Debian trixie) ships most of what agents need offline:

- Build tools (gcc/g++, make, cmake, autotools, pkg-config, OpenSSL/zlib/libffi/SQLite headers), git + git-lfs,
  curl/wget, archive tools, ripgrep, fd, jq, yq, sqlite3, shellcheck.
- Runtimes pinned in `docker/sandbox-omp/mise.toml` and installed with `mise install --system` (read-only, any
  uid): Node.js LTS + corepack (pnpm/yarn), Bun, Python + uv, Go, cargo-binstall. Rust comes from rustup
  (minimal profile + clippy, rustfmt) in the read-only `/usr/local/rustup`. Bump a version by editing the pin and
  running `bun run images`; the build runs every tool as a non-root uid, behind the real entrypoint, and fails on
  a broken pin.

The agent adds tools into `$HOME` without root (`mise use -g <tool>@<ver>`, `uv tool install`, `npm i -g`,
`cargo binstall`, `go install`); their bin directories come first on `PATH`. rustup works unchanged: the entrypoint
seeds a writable `$RUSTUP_HOME` (`~/.rustup`) whose preinstalled toolchain symlinks the image's files, so a
`rust-toolchain.toml` channel, `rustup toolchain install`, `rustup target add` and `rustup component add` all land
in `$HOME` (downloads from `static.rust-lang.org`, part of the crates.io preset). The image puts a short guide saying so
in `~/.omp/agent/AGENTS.md`. `$HOME` is disk-backed so installs don't count against the run's memory limit; the
volume has no size quota, but it lives only as long as the run's sandbox.

Installing needs network: with the default `gateway_only` nothing outside the model gateway is reachable. In
`allowlist` mode the flow editor's registry buttons (npm, PyPI, crates.io, Go modules, GitHub releases, mise) add
the domains each registry downloads from (`NETWORK_PRESETS` in `packages/protocol/src/flow.ts`); the flow still
stores the plain domain list. In pull request flows that access extends to the PR's build and install scripts. The
mise `aqua:`/`github:` backends call `api.github.com` unauthenticated (60 requests/hour per IP).

There is no `apt` at runtime. For system packages, build a custom image and set it as the flow's `sandbox.image`:

```dockerfile
FROM orch/sandbox-omp:latest
RUN apt-get update && apt-get install -y --no-install-recommends libpq-dev && rm -rf /var/lib/apt/lists/*
```

The run's `$HOME` volume starts as a copy of the image's `/home/agent`, so every sandbox image needs a
`/home/agent` that any uid can write (`orch/sandbox-omp` creates it with mode 1777, and images built `FROM` it
inherit it). After updating a runner to this version, rebuild the images with `bun run images`: older
`orch/sandbox-omp` builds have no `/home/agent` and fail at sandbox start, with the entrypoint's error in the run.
Custom images not built from `orch/sandbox-omp` need `RUN mkdir -m 1777 /home/agent`.

## CI

[`.github/workflows/ci.yml`](.github/workflows/ci.yml) runs on every pull request, on pushes to `main` and on manual
dispatch: typecheck, `bun test` (with `helm`, so the chart tests run), the web build, `shellcheck` and `helm lint`.

On `main`, once those pass, it builds the four images for `linux/amd64` with `scripts/build-images.ts` and pushes them to
`ghcr.io/<owner>/<repository>/<image>` (owner and repository lowercased; images `sandbox-omp`, `egress`, `runner`,
`server`), tagged with the full commit sha. `latest` moves only if that commit is still the tip of `main` when the image
is pushed: an older run that finishes or is re-run after `main` has moved leaves `latest` to the newer run (if that one
fails, `latest` stays behind, possibly on different commits per image). Compose files, Helm values and runner configs
still default to the locally built `orch/*` names.

Every run on `main` completes its own checks and images, also while others are running; only superseded pull request
runs are cancelled. GitHub documents that a package first published by a workflow takes the repository's visibility;
check each of the four packages in its settings after the first run. Pulling a private one needs `docker login ghcr.io`
with read access, or make it public there.

## Public control plane (M2)

See `deploy/`: `server.Dockerfile`, `compose.yml` (server + Caddy TLS, `ORCH_DOMAIN`), `orch.server.example.json`, `orch-runner.service`, and `runner*.example.json`. Runners connect outbound over `wss://<domain>/runner/ws`. Create owner-bound tokens with `runner-token create --name <n> --owner <login>` or from the Runners page.

**Upgrading.** Upgrade the server and **all** runners together whenever `WIRE_PROTOCOL`
(`packages/protocol/src/wire.ts`, which lists what each version changed) differs between the old and the new version, as
for the change to 17 (assistant runs). The server drops the `hello` of an older or newer runner and logs
`[runner <id>] dropped invalid hello message`. The runner logs no error and stays connected, but shows as offline on the
Runners page (with a current "last seen") and gets no jobs, so runs only it can take stay queued. Runs it already held
are not failed as `runner_lost` while it stays connected. The order does not matter: the runner sends `hello` again on
every reconnect. Restarting a runner ends its live runs.

A shared Gitea for flow artifacts and for repos without upstream write access runs as a separate compose project or on Kubernetes (`gitea.*` in the Helm chart `deploy/helm/agent-orchestrator/`, off by default): see [`deploy/gitea/README.md`](deploy/gitea/README.md).

**Gitea repositories.** To run flows on them, add the instance to the server config, with the token in the config or in
`ORCH_GITEA_TOKEN`:

```json
"gitea": { "url": "https://git.example.com", "org": "orch", "token": "<access token of a dedicated bot user>" }
```

- `url` is used by the server, the runners and your browser, so it must be the public address. `org` is the only
  accepted repository owner.
- The flow editor's workspace select then offers "Gitea repository", with `gitea_pr` as the pull request step. The run
  view links the repository, the pushed branch and the pull request; its checkout command fetches the branch with your
  own Gitea access.
- Tasks can use them too: see "Tasks (manager agent)". A task's sidebar links its Gitea repositories and its scratch
  repository.
- The token stays on the server and in host-side git of the runners, never in sandboxes or the browser. It is not
  limited to one repository: see [Agent credentials](deploy/gitea/README.md#agent-credentials) for the bot's rights and
  the token scopes.

**Password login.** Without a GitHub App, protect the UI and API with one username and password
([`deploy/orch.server.password.example.json`](deploy/orch.server.password.example.json)):

```json
"auth": { "mode": "password", "username": "admin", "password": "<≥12 chars>", "sessionSecret": "<≥32 chars>" }
```

- The web UI shows a sign-in form at `/login` (`POST /auth/login` with `{username, password}`); sessions are the same
  30-day `orch_session` cookie as GitHub login, and the user is owner `password` for runs and runner tokens
  (`runner-token create --owner <username>` after the first login).
- The config file now holds a plaintext password: keep it owner-readable only and never commit it.
- Changing `username` or `sessionSecret` ends existing sessions; changing only `password` does not, so rotate
  `sessionSecret` with it. Neither `password` nor `sessionSecret` ends MCP access tokens: revoke those separately on the
  Settings page (`/settings`). A changed `username` does end them; the first login under the new name deletes them.
- Works with `github: null`, `pat` or `app`. Switching from GitHub mode with a GitHub login equal to `username`
  replaces that user's row on first password login; their runs keep the old owner id.
- Failed logins are throttled in the server, globally rather than per client (one account, and client IPs depend on
  proxy setup): after a failure every login attempt, right password included, gets `429` with `Retry-After` for
  250 ms, doubling with each consecutive failure up to 15 s. A successful login resets it. The counter is in memory
  and restarts with the server. While someone keeps guessing, you may have to wait up to 15 s to log in yourself.

Delete a runner from its card on the Runners page (`DELETE /api/runners/:id`): its token is revoked, a connected runner is
disconnected, and the runs it holds are cancelled on the runner and marked `failed` (`runner_deleted`; queued retries pinned
to it fail with `resume_runner_deleted`). Run history is kept. Deletion is permanent: create a new runner to bring the host back.

## Flow parameters

A flow declares `inputs`; the Run dialog asks for them and templates read them as `{{inputs.<key>}}`. Input types:

|type|run dialog|value|
|---|---|---|
|`text`|textarea|string|
|`select`|choice of `options` (`[{value, label?}]`)|string|
|`model`|model picker (runners' gateway models)|model id|
|`path`|path with `Browse…` (runner `allowedRoots`)|absolute path|
|`number`|number|number|
|`boolean`|checkbox|boolean|
|`github_issue`, `github_pull_request`|URL|object (see below)|

Every type but the GitHub ones takes an optional `default`, used when the run leaves the input empty (a required input
with a default is satisfied by it).

**Bindings** let an input set a flow or step field: `bindings: {"<field>": "<inputKey>"}` on the flow, or on a step for
its own fields. When a run is created the server writes the input values into a copy of the flow and validates the copy
like a saved flow; that copy becomes the run's `definition` (retry reuses it). An empty input keeps the field's own value.
A `workspace.path` outside every runner's `allowedRoots` leaves the run queued, as a fixed path does.
In the editor, the "fixed value" select under each bindable field binds it, or creates an input from its current value.

|field|value|input types|
|---|---|---|
|`workspace.path` (`local_path` only)|string|path, select, text|
|`workspace.baseRef`|string|text, select|
|`workspace.isolation`, `workspace.access`|enum|select|
|`sandbox.image`|string|text, select|
|`sandbox.cpus`, `sandbox.memoryMb`|number|number, select|
|`sandbox.network.mode`|enum|select|
|`sandbox.network.allow`, `runnerLabels`|list (comma/newline separated)|text, select|
|`harness.model`, `harness.smolModel`, `harness.modelRoles.<role>`|model id|model, select|
|`approval`|enum|select|
|step `timeoutSec`; `loop` `maxIterations`|number|number, select|
|step `freshSession` (prompt/skill/command); `github_pr`/`gitea_pr` `draft`|boolean|boolean|
|`skill` `skill`, `command`/`slash` `command`, `github_pr`/`gitea_pr` `base`, `condition` `value`|string|text, select|

GitHub inputs cannot be bound, so PR text never becomes configuration. Saving checks that every value known up front
(each bound input's `default` and `select` options) yields a valid flow, e.g. a `select` offering `open` network in a PR
flow is rejected. A run value that breaks the flow is a 400 naming the input:

```sh
curl -X POST localhost:7800/api/flows/<id>/runs -H 'Content-Type: application/json' \
  -d '{"inputs": {"repo": "/Users/me/src/app", "model": "openai/gpt-5", "cpus": "4"}}'
# 400 {"errors": ["inputs.cpus: sandbox.cpus: …"]} when the value does not fit the field
```

Runs started by PR webhook events use the defaults of all other inputs.

## Pull request reviews (M3)

A pull request is a flow input, like a GitHub issue: declare one input of type `github_pull_request` and paste the
PR URL into the Run dialog (or `POST /api/flows/<id>/runs` with `{"inputs": {"pr": "https://github.com/owner/repo/pull/123"}}`).
Its fields are `{{inputs.<key>.url|repo|number|title|body|baseSha|headSha|diffPath}}`; `title` and `body` arrive wrapped in
`<untrusted_pr_text>`. A flow with a PR input:

- uses the `github_checkout` workspace (set automatically in the editor): the runner checks out the PR head on the host,
  mounts it read-only and writes the diff to `/orch/context/pr.diff`;
- runs untrusted, on runners with `acceptUntrusted: true`: approval `auto`, no `open` network, no git commit/push/PR steps;
  shell steps are allowed but run against the untrusted checkout (see Shell steps above).

**`github_comment` steps** work in any flow: they post the output of an earlier prompt/skill/command/slash/shell/intervention step
(`bodyFrom` accepts `"<stepId>"`, `"<stepId>.output"` or `"<stepId>.structured.<field>"`) as a comment on the issue or pull
request of a required `github_issue`/`github_pull_request` input (`target`).
The server posts it with its own credentials (mentions neutralized); the target comes from the run's resolved inputs, never
from the agent. The step's output is the comment URL.

A `github_issue` input also takes the URL of an issue on the server's configured Gitea (under its `url`, in its `org`);
`github_comment` then comments there, for owner runs only. Pull request inputs are GitHub only.

Typical review flow: prompt (review `{{inputs.pr.diffPath}}`) → intervention (check and discuss the review) → prompt (write
the final review) → `github_comment` (`target: "pr"`, `bodyFrom` the final prompt). Leave out the last step to keep the
review in the run view.

To run on PR events too, add `trigger: {kind: "github_pull_request", repos: ["owner/name"]}`: each matching event fills the
PR input (other inputs must be optional and take their defaults). Fork and first-time-contributor PRs follow `forkPolicy` — for
webhook events and manual starts alike (default `require_approval`; approve them from the run view; `skip` rejects a manual
start). Flows with a manual trigger have no policy. With `postChecks` (default `true`), runs of PR-triggered flows — webhook
or manual — publish a check run on the PR head with progress and finding annotations.

## Tasks (manager agent)

The **Tasks** page is a chat with a long-lived **manager agent**. Describe what you want; the manager plans it, creates
issues, starts child runs of your flows (or built-in flows, or flows it creates for the task), answers their interventions, merges
their pull requests and finally opens one pull request for you to review. It never implements anything itself: it runs in
the normal sandbox with the first task repository mounted **read-only**, has no git/shell steps, and every change goes
through a fixed set of manager tools the server authorizes against the task (its own child runs, the task's repositories,
flows whose workspace is a task repository or the task's scratch repository).

Task settings (New task form, or `PATCH /api/tasks/:id`):

- `repos`: `{host?, github: "owner/name", localPath?}` entries. `host` is `github` (default) or `gitea`, a repository in the
  configured organization of the server's Gitea; `github` holds the name on either host. Each repository is used in one of
  two ways:
  - with `localPath`, the absolute path of a clone on your runner (under its `allowedRoots`): the manager reads that clone,
    and flows use a `local_path` workspace inside it;
  - without it, the runner clones the repository, so it needs no clone and no `allowedRoots`: the manager reads the default
    branch as it was when the manager started, and flows use a `github_repo` workspace with that `host` and `repo`. This is
    the only way for Gitea repositories: `localPath` is refused there.

  A public GitHub repository you cannot push to is added as `{github: "owner/name", copy: true}`: see "Copies of upstream
  repositories" below.

  The manager's brief lists the workspace to use for each repository. A flow with the other kind is refused. Only the first
  repository is mounted for the manager.
- `interventions`: who answers child runs' interventions and permission requests by default, `manager` or `user`. A run
  the manager handles shows "The manager is handling this run's requests" with a **Take over** button; the "Needs you"
  count only includes runs you handle.
- `merge`: `auto` (default: code runs use the integration branch unless the manager picks the default branch for a
  single-change task), `integration`, or `direct` (worker PRs go straight to the default branch).
- `autoMergeFinal` (default off): let the manager merge into the default branch. Off, you merge the final PR.
- `managerModels` (also the default models of the built-in flows), `allowNetworkModes` (network modes of the built-in
  flows and the flows the manager creates), `maxParallelRuns` (default 3).

**Flows.** The manager prefers a fitting flow of yours, then a built-in one, then one it already created for the task, and
creates a new one only when none fits. Two built-in flows work on every task repository and need no setup. The Flows page
lists them below your own flows, with the other built-in ones (resolve-conflicts and the manager itself), and shows their
complete steps and prompts read-only; only tasks run them:

- `builtin:implement`: implement → review → triage → fix, repeated until the triage approves, then commit, push and pull
  request. After `max_rounds` rounds (default 5) without approval the run fails and opens no pull request; a retry from
  the `review` step keeps the changes and allows as many rounds again. Inputs: `task`, `issue`, `plan_approval` (plan
  first and wait for approval), `model`, `smol_model`, `review_model`, `max_rounds`, `network_mode`, `allowed_domains`,
  `cpus`, `memory_mb`.
- `builtin:investigate`: answers or analyses `task` on a read-only workspace and submits a report
  (`structured.report`). Inputs: `task`, `model`, `smol_model`, `network_mode`, `allowed_domains`, `cpus`, `memory_mb`.

Empty model inputs keep the task's `managerModels`; empty `cpus` and `memory_mb` leave the sandbox at the runner's default,
and the manager is told to set them only for demanding work. Flows the manager creates belong to the task; it can change
them later (`update_flow`; runs already started keep their copy) and you can promote them to flows of your own. When one opens
a pull request without a review loop, or has no inputs, the manager gets a warning. A review loop here is a `loop` step
before the PR step that stops on a value or an answer, not after a fixed count.

The manager's tools (`repo` arguments take a `host` when the name alone is ambiguous):

| Tool | What it does |
|---|---|
| `list_flows`, `get_flow` | Read the flows in the task's scope and the built-in ones (`get_flow` takes their ids too); `list_flows` also returns the available `models` |
| `validate_flow`, `create_flow`, `update_flow` | Check a definition; save a new flow for the task or replace one the task created |
| `start_run`, `list_runs`, `get_run`, `cancel_run`, `retry_run` | Start and follow child runs of the task; `start_run` takes `repo`/`host` for built-in flows only, `get_run` returns submitted results in `structured` |
| `respond_intervention`, `respond_permission` | Answer the requests of runs the manager handles |
| `create_scratch_repo` | Create the task's scratch repository (needs Gitea) |
| `import_repo` | Add a private copy of a public GitHub repository to the task (needs Gitea); returns at once, a chat event reports the end |
| `create_issue`, `get_issue`, `comment_issue` | Work with issues of the task's repositories; `get_issue` also reads the GitHub upstream of a copy, without credentials |
| `get_pr_status`, `merge_pr`, `resolve_conflicts` | Follow, squash-merge and rebase the task's own pull requests |
| `open_final_pr` | Open the pull request from the integration branch into the default branch; on a copy also store its text for the upstream |
| `ask_user`, `complete_task` | Ask you something; finish the task |

**Merging.** Each task gets an integration branch `orch/task-<id>` per repository. Code runs (flows on a
writable worktree of the local clone, or on a writable `github_repo` workspace) start from it and open their PRs into it
(per-run overrides; flow definitions stay unchanged). The manager squash-merges those PRs one at a time; a conflicting PR
goes to the built-in **resolve-conflicts** run, which rebases the PR branch onto its base, resolves the conflicts, runs
the checks and pushes with `--force-with-lease`. Runs and the manager only ever force-push or merge `orch/*` branches; the
server also force-pushes the branches and tags of a copy (see below) while it makes the copy, before any of the task's
runs can start on it. Finally the manager opens one PR from the integration branch to the default branch with a
`Closes #n` line per issue — on GitHub, merges into a non-default branch close no issues.

**Gitea repositories.** Issues, the integration branch, squash merges, resolve-conflicts and the final PR work as on
GitHub; flows open their PRs with `gitea_pr`, and `github_issue` inputs take Gitea issue URLs. Gitea closes issues on a
merge into any branch, so the server disables closing keywords (`Closes #n`) in worker PRs into the integration branch
and in the task's comments; the final PR, or a worker PR straight into the default branch, closes them. The same `owner/name` on
both hosts is two repositories: the manager then has to name the host in its tools. Gitea reports a conflict check that
is still running like a conflict, so `resolve_conflicts` reads such a PR again for a few seconds and starts a run only when
it still conflicts or is behind a base that requires up-to-date branches. Only repository admins can read that rule: for
other bots such a PR's state is `unknown`, and a run starts when the PR lacks commits of its base. The bot's token needs
the issue scope: see [Server token](deploy/gitea/README.md#server-token).

**Copies of upstream repositories.** With Gitea configured, `{github: "owner/name", copy: true}` in `repos` makes the task
work on a private copy of that public GitHub repository, `<org>/copy-<task id>-<name>-<hash>`. The server clones the
upstream without credentials and pushes its branches and tags there; pull request refs and Git LFS objects are not copied,
and later upstream commits do not arrive. The setting is stored as `{host: "gitea", github: "<the copy>", upstream:
"owner/name"}`; send it back like that when you change the settings. In the New task form, tick **Work in a private copy** on
a GitHub repository, or ask the manager in the chat to work on the repository, which adds the copy with `import_repo`.

- None of the task's own runs starts on a copy before it is complete. If it is the first repository, the manager waits for
  it too. Flows you start yourself are not checked: do not point one at an unfinished copy, since the server overwrites the
  copy's branches and tags until it is complete.
- `copies` of `GET /api/tasks/:id` shows each copy's state. A failed one is tried again when you send the task a message
  or reopen it. If it is the first repository, the chat says why it failed and the task shows "needs input".
- An upstream can be listed once per task: as a copy or as the GitHub repository itself.
- The server needs `git`, access to github.com, and free space in its temp directory (`TMPDIR`, default `/tmp`) for a bare
  clone of each running copy (at most two at once, 30 minutes each). The server makes the copy, not a runner or a sandbox.
- Nothing deletes a copy on Gitea, also not when the repository leaves the task.
- Nothing in the orchestrator writes to the upstream, and no GitHub credentials reach a sandbox. The manager can only read
  its issues, without credentials.
- Code runs on a copy always start from the integration branch and open their PRs into it, also with `merge: "direct"`.
- The manager never merges the final PR of a copy: `autoMergeFinal` has no effect there, and you need not merge it either.
  **Take to GitHub** on the task page is the way out: it has the pull request text the manager wrote for the upstream, and
  the patch, to apply in your own fork. The orchestrator cannot push there.

The handoff over the API (`upstream` in any casing; also for done and archived tasks, and after the repository left the task):

- `GET /api/tasks/:id/handoff?upstream=owner/name`: title and body, the upstream commit the patch applies to (`baseSha`), a
  branch and a file name, and the link of the final PR. `404` for an unknown task or copy; `409` while there is no final PR,
  or no text for it (the manager then has to call `open_final_pr` again).
- `GET /api/tasks/:id/handoff/patch?upstream=owner/name`: the patch of the final PR as a file, binary files included, also
  after you merged that PR in Gitea. `404` for an unknown task or copy; `409` without a final PR or when it changes nothing;
  `502` when Gitea fails or is not usable, or the patch is over 50 MiB or malformed; `504` after 5 minutes.

Both need a session (`401`) and answer errors as `{error}`. If you merge the final PR and the work goes on, the patch does not
include the later commits.

**Take to GitHub.** Once a copy has a final pull request, the task page shows **Take to GitHub** next to it, also on done and
archived tasks. It leads you through opening the pull request on GitHub yourself:

1. Review the final pull request on Gitea.
2. Download the patch.
3. Apply it to your own fork with the commands shown, for `gh` or plain `git`. The patch applies to the commit that was
   copied, so it also works when the upstream has moved since. Rebasing onto the latest upstream before you push is optional.
4. Open the pull request with the prefilled link. A text too long for the link is left out: copy it from the dialog.

The dialog keeps your GitHub name in this browser only.

**Scratch repository.** With Gitea configured on the server (`gitea` in the server config), the manager can create one
private repository per task, `<org>/scratch-<task id>`, for single-use scripts and outputs; project code still goes through
the task repositories. Child runs on it push their own branch `orch/<run id>`, and a later run continues from there with
`workspace.baseRef`. The task page links it. Nothing deletes the repository, and there is no button to create one.

**Lifecycle.** The manager is a run of its own (`builtin:manager`); it stops after 30 minutes without messages and is
restarted on the next one with a summary of the task, its child runs and the chat so far. If it fails, the task shows
"needs input" and your next message restarts it. Manager runs count against the runner's `maxManagers` (default 1), not
`maxConcurrentJobs`, so a one-slot runner can still run the manager's children.

## Assistant (API)

The assistant is one chat per user that operates the whole orchestrator: it looks things up, explains failed runs, starts
flows and tasks, and proposes changes. This is its backend; the web UI has no chat window for it yet.

- It runs on one of your own connected runners as a run of its own, in an empty directory with network access to the
  model gateway only. These runs take slots of their own (`maxAssistants` in the runner config, default 2) and the
  sandbox resources of managers (`sandbox.resources.manager`). They appear in no list; only you can open yours.
- Its tools are those of [MCP access](#mcp-access-your-own-agent), run by the server as you.
- **Confirmations.** Reading, starting runs and creating tasks happens at once. Everything that deletes, overwrites, stops,
  approves or answers something waits until you confirm it, and so do a task with `autoMergeFinal` or open network access
  and a run with open network access. The server enforces this: a message such as "yes" confirms nothing. An action can be
  confirmed for 24 hours and runs once. If the server stops while it runs, it is marked `interrupted`: its outcome is
  unknown, and it is not run again. The card shows everything you confirm; what is too long to show in full is refused,
  and you do it in the web UI instead. If the flow or the task settings it is about changed since, a run to cancel or retry
  was retried, a runner to delete got further runs, or the request it answers was closed, nothing runs, and the assistant
  has to propose it again.
- **Limit of the confirmations.** They cover what the assistant does itself, not what a task's manager does. The
  assistant creates tasks, writes to them and hands runs to their manager without asking. A manager may start your stored
  flows, also those with open network access (`allowNetworkModes` covers only built-in flows and those it creates), and
  answers permission requests of the runs it handles. Text that misleads the assistant could reach these without a click.
- It cannot register runners, because the token would end up in the chat.
- Server and runners must be upgraded together (wire protocol 17): an older runner cannot connect to this server.

|Route under `/api/assistant`|Does|
|---|---|
|`GET /conversation`|Your open conversation with messages, actions and state; created on the first call|
|`POST /conversations`|"New chat": ends the open one with its run and its waiting actions|
|`GET /conversations/:id`|One of your conversations|
|`POST /conversations/:id/messages`|`{ text, page? }`; `page` is the path you are on, so "cancel this run" works. 503 when none of your connected runners can answer|
|`POST /conversations/:id/stop`|Ends the current reply. Messages the assistant has not read yet come with your next one, as context only; results of actions still reach it|
|`PUT /conversations/:id/model`|`{ model }`, also for later conversations|
|`POST /conversations/:id/actions/:actionId/confirm`, `…/reject`|Decides on an action|
|`WS /conversations/:id/stream?afterSeq=N`|Messages, actions, state (`starting`, `working`, `idle`, `unavailable`) and live text|

## Matrix control (Element)

Tasks can also be driven from Matrix rooms (Element or any other client). The server runs a bot that relays a task's
manager replies into its rooms and turns messages there into chat messages of the task. One room can show your chat with
the assistant instead ("Assistant room" below).

**Setup.** Register a Matrix account for the bot, get its access token (Element: Settings → Help & About → Access token,
or `POST /_matrix/client/v3/login`), and add a `matrix` block to `orch.server.json`:

```json
{
  "matrix": {
    "homeserverUrl": "https://matrix.example.org",
    "accessToken": "syt_…",
    "userId": "@orch-bot:example.org",
    "allowedUsers": ["@me:example.org"],
    "notifyRuns": false,
    "assistantUser": "octocat",
    "taskSettings": {
      "repos": [{ "github": "acme/app" }],
      "managerModels": { "model": "anthropic/claude-sonnet-4-5" }
    }
  }
}
```

`userId`, the bot's own account, is optional (resolved via `/account/whoami`). The bot recognizes its own messages by it, so
it has to match the account exactly; if it does not, the bot logs a warning and uses the account's id.

Restart the server, then invite the bot to a room; it joins invites from `allowedUsers` only. The bot has **no end-to-end encryption**: use unencrypted rooms, it cannot read
encrypted ones. On its very first start the bot skips existing room history and only joins pending invites. After a
restart or outage it catches up on the messages it missed, up to 1,000 per room; if a room had more, the bot says so
there, and the oldest ones are not handled.

**Room model.** A room follows at most one task (a task may have several rooms), or the assistant. In a bound room, plain text goes to the
task's manager like a message from the web UI; manager replies arrive as messages, questions with numbered choices.
Status changes (needs you, done, active again) arrive as notices, except those made from the room itself. Plain text in
an unbound room creates a new task with the defaults when `taskSettings` is set (first line = title, whole text = first
message), binds the room to it and names the repositories and model used; without `taskSettings` the bot answers with a
hint. While a draft of a new task is open in a room, bound or not, plain text there answers the draft's questions instead.

**New tasks.** `!new` opens a draft, prefilled from `taskSettings`, and the bot asks for one field at a time. Reply with
text or the number of a choice; each question shows its progress, the current value and how to reply. Nothing is created
before `!create`, which also binds the room to the new task:

```text
You: !new Fix the login
Bot: ✅ Title: Fix the login
     2/8 · Description … Reply with the text.
You: It fails on Safari.
Bot: ✅ Description: It fails on Safari.
     3/8 · Repo … 1. acme/app  2. acme/lib … Reply with one or more numbers …
You: 2
Bot: ✅ Repo: acme/lib – GitHub, cloned by the runner
     4/8 · Model …
You: !create
Bot: Created task "Fix the login" …
```

- `!new <title>` takes the title from the command (further lines: the description) and starts at the first question they
  do not answer. A room has at most one draft; a second `!new` only repeats the open question.
- `!skip` keeps the shown value and goes on, `!back` returns to the previous question, `!discard` drops the draft.
  `!create` works at any point once there is a title and uses the current values for everything not asked yet.
- A wrong answer changes nothing: the bot says why and asks again. Numbers mean the list as last shown.
- Plain text never reaches a manager while a draft is open, also in a bound room. All other commands work as usual and do
  not change the open question.
- The questions, in this order:

  | Field | Answers |
  |---|---|
  | `title` | One line, always taken literally. Further lines become the description, which is then not asked for |
  | `description` | Text, also with many lines, always taken literally: the first message to the manager. Without one the title is the first message |
  | `repo` | One to ten, separated by spaces or commas: numbers from the shown list, `owner/name` (GitHub), and with a configured Gitea `gitea:<org>/name` or `copy:owner/name` (a private copy of a public GitHub repository). The list has the repositories of `taskSettings` and of existing tasks. A known one keeps its `localPath` from `taskSettings` or from a task with the owner the new task gets; the local clone of another user's task is never used, the runner clones the repository instead. Another task's copy is offered as a new copy of the same upstream |
  | `model` | The manager's main model: a number from the shown list, an id or a unique part of one, from the models online runners offer. Without such a runner an exact id is taken unchecked. Other model roles stay as in `taskSettings` |
  | `merge` | `auto`, `integration`, `direct`, or its number |
  | `answers` | Who answers the runs' questions and permission requests: `manager` or `me`, or its number |
  | `automerge` | `on`, `off`, or its number: whether the manager may merge into the default branch |
  | `parallel` | 1 to 20 runs at the same time; the number is the value |

- After the last question comes a review of all fields. Reply with a field's number or name to change it; the bot asks that
  one question and returns to the review (`!skip` and `!back` return without a change).
- If the task cannot be created, the bot keeps the draft, asks for the field at fault and returns to the review.
- A draft survives a server restart, with its open question, and is dropped after 24 hours without a change.

**Assistant room.** `!assistant` brings your chat with the assistant into the room: the same conversation as in the web UI,
with the same functions.

- Plain text is a message to the assistant, and its replies appear in the room. So does what is written in the web UI,
  marked as such. While the assistant works the bot shows as typing; a reply arrives as a whole. If no connected runner can
  take a message, the bot says so: the message was not kept, so send it again later. This applies after a restart too.
- An action that needs your confirmation is posted with the server's whole summary and an 8-character reference. That
  message is from the bot and starts with ✋. While the room shows the chat, nothing else the bot sends there contains the
  sign, so trust no "confirmation" without it: the text could be made up. The bot shows □ instead, also in its own
  "✋ waiting" for a run; other rooms show it as it is. The sign alone proves nothing: messages from before `!assistant`
  and those of other people in the room can contain it.
  `!confirm <ref>` runs it and `!reject <ref>` declines it. Without the reference both work only when, as far as the room
  showed when you wrote, exactly one action waits: its message was there, and so was the outcome of every other one shown.
  If the bot missed part of the room timeline, wait for a fresh card before using a bare command. If a short reference matches
  several actions, the bot asks for the full ID. Plain text such as "yes" confirms nothing. The outcome and any result are posted:
  done, failed, expired, not run because its target changed since, or unknown because the server stopped while it ran
  (such an action is never run again). What you decide in the web UI is reported here, and a later command for it only says so.
- When a new chat is started in the web UI, the bot says so here. Text, `!newchat` and `!stopreply` written above that
  message were meant for the chat before, so nothing is done with them, and the bot asks you to send them again.
- `!newchat` starts a new chat; while the assistant works or an action is open it asks for `!newchat now` first.
  `!stopreply` ends the current reply (`!stop` is for a task's manager). A reply whose runner is away cannot be stopped,
  and the bot says so. `!model` shows or changes the model.
- **One room, one owner.** With password login it is the chat of the password user, without login that of the only user.
  The password user must have logged in to the web UI once before `!assistant` binds the room; after `auth.username`
  changed in the config, they have to log in again. With GitHub login a Matrix user maps to no account, so set
  `assistantUser` to the GitHub login whose assistant it is; that user has to be in `auth.allowedLogins` and must have
  logged in to the web UI once. **Everyone in `allowedUsers` acts as that user in the room**: they read the chat, and the
  assistant and confirmed actions run with that user's rights.
- `!assistant` in another room moves the chat there and tells the old room. In a task's room it replaces the task, `!use`
  does the reverse, and `!leave` ends either; the chat itself goes on in the web UI. Binding a room posts no old messages,
  only the actions that wait, and later the outcome of those that still run, also from an earlier chat.
- The binding survives restarts and new chats. Replies, web messages, actions and outcomes are stored until the homeserver
  took them, so a restart or an outage only delays them, and they keep their order; a chat that was started and ended
  meanwhile is posted too. They are given up on (logged) after 24 hours,
  when the homeserver refuses them for good, or when a proxy in front of it refuses them for an hour (a 4xx without a Matrix
  error code), so that one blocked post does not hold up the others; also (not logged) when the room stops showing the chat,
  except for notices that the chat left the room. A post is sent again with the same transaction id, so it appears twice
  only if the homeserver no longer knows that id. The bot's answers to commands are sent like everywhere else, with up to
  5 tries. If the configured login stops naming the bound owner, the binding ends and the bot says so, without waiting for
  a restart.
- A room that lost the chat this way, or because it moved to another room, delivers no plain text and starts no task from
  it: the bot answers that the message was not delivered, until `!assistant`, `!use`, `!create` or `!leave` says what the
  room is for. After a change of the owner, `!assistant` brings in the new owner's chat only when it was sent after the
  bot's message about the change.
- All other commands work there too; those about "this room's task" ask you to name one. An open draft (`!new`) gets the
  plain text, as in every room.

Manager and assistant replies (answers, questions with their choices, task summaries) are rendered from Markdown: paragraphs and line
breaks, headings, emphasis, `~~strikethrough~~` (a single `~` stays literal), inline and fenced code, quotes, ordered,
nested and task lists, tables, rules and links. Raw HTML is shown as text, images become links, and only `http(s)` and
`mailto` links are kept. Table cells beyond the header's columns are joined into the last one. A long reply is split into
several messages. A fence cut by a split is closed and reopened in the same quotes and list items, unless it is nested
deeper than a few levels or made of more than 64 backticks or tildes. A list item continued in a later message repeats
its markers (and those of the items around it) where the text would otherwise become code, leave the item or swallow the
items below it. A table cut by a split loses its header in the later message. A reference link whose definition lands in
another message stays literal, and a definition no link uses (`[TODO]: rebase`) is shown as text. The assistant's relative
links, such as `/runs/<id>`, are put on `publicUrl`.

**Listings and notices.** What the bot writes itself uses short lines, with one word per status and an icon next to it:

| Task | | Run | |
|---|---|---|---|
| 🟢 active | with what it is doing: working, waiting (e.g. for its repository to be copied), or the last run failed | ⏳ queued, 🚀 starting, ▶️ running | on its way |
| ❗ needs you | the manager asked something or stopped, copying the repository failed, or a run waits for you | 🔑 needs approval, ✋ waiting (for you or for the manager) | paused |
| ✅ done, 📦 archived | closed | ✅ finished, ❌ failed, 🚫 cancelled | ended |

A run whose requests the manager handles waits for you when the task has no manager that could answer: it stopped or
exited after reading the request.

Where something needs you, a `Next:` line shows the command to send. For example, `!tasks` answers:

```
1. Improve login (this room's task)
❗ needs you: a run waits for you
Next: !requests
Runs: 2 running · 1 waiting for you · 3 finished · 1 failed · id 01MAMXYE

2. Update the docs
🟢 active: working
Runs: 1 running · id 01MAMZ3K
```

Titles, names, errors and tool calls are shown as text on one line: they create no formatting, and an invisible character
breaks up URLs and Matrix ids in them, so clients do not turn them into links or mentions.

**Dashboard.** `!dashboard` posts one message with all tasks that are neither done nor archived, those that need you first:
what each is doing, its active runs with status, current step and age, and how many runs ended. The bot keeps editing that
message as tasks and runs change:

```
Dashboard
2 active tasks · 1 needs you

Improve login · id 01MAMXYE
❗ needs you: a run waits for you
Next: !requests 01MAMXYE
• Fix form: ✋ waiting for you · started 12 min ago · Step 2 of 4: Implement
• Add tests: ▶️ running for 3 min · Step 1 of 4: Plan
Ended runs: 3 finished · 1 failed

Update the docs · id 01MAMZ3K
🟢 active: working
• Rewrite the guide: ⏳ queued · created 1 min ago

Last updated: 2026-01-31 14:03Z (UTC). Times above are as of then.
```

- **Only the newest dashboard is live, one for the whole bot over all rooms.** A new `!dashboard` replaces the previous one,
  whose last edit says that it is no longer updated.
- Changes are collected for a second, and the bot looks for something to edit at most every 10 seconds; the last change
  always ends up shown. Ages alone cause no edit, so they are as of the time in the last line. Edits notify nobody and
  never hold up replies.
- It shows at most 10 tasks and 5 active runs of each, fewer tasks when the text would not fit into one message, and says
  how many more there are.
- It goes on after a server restart. When its message was removed, or the bot left the room or may not write there
  anymore, the bot stops updating it; send `!dashboard` again.
- A dashboard whose posting got no clear answer (a timeout, a server restart) is sent again with the same transaction id
  until the homeserver accepts or refuses it. The previous one stays live until then. Homeservers know such an id only for
  a limited time and for the same login: after that a second message is posted, and if the first one had arrived after
  all, it stays behind, no longer updated and without saying so.

**History.** `!history` posts the newest page of the room's task's chat: user and manager messages (questions with their
choices) and run events as one-line summaries, without their details or any child-run output. A page holds at most 20
entries and about 10,000 characters; a message over 1,500 characters is cut, with a note that the web UI has the full
text. Below the entries comes `Older: !history <seq>`, which shows the page before message `#<seq>`, or `Start of
history.`; the newest page then names the open question, if any (`Open question #<seq> — !pick <n|choice>`). Pages are
cut by message number, so a page stays the same as new messages arrive. Timestamps are UTC. `!use` posts the latest
page right after binding. Reading history never posts to the task or wakes its manager.

| Command | Effect |
|---|---|
| `!help` | The commands, in groups |
| `!tasks` (`!managers`) | Lists non-archived tasks: number, title, what is happening, the command to send if the task needs you, runs by status, short id. Tasks that need you come first, then open ones, then done ones; the numbers follow this order |
| `!dashboard` | Posts an overview of all active tasks and their runs, and keeps it up to date by editing it. Only the newest one is live, over all rooms |
| `!status [n\|id]` | What the task is doing, whether it needs you and with which command, its manager, its runs by status, and per repository the integration branch and final pull request once they exist |
| `!use <n\|id>` / `!leave` | Bind / unbind this room; `!use` also posts the task's latest history page, `!leave` also ends the assistant's room |
| `!assistant` | Shows your chat with the assistant in this room; there already, posts its state and model, and each waiting action's card again with its reference and the `!confirm`/`!reject` commands |
| `!confirm [ref]` / `!reject [ref]` | Runs / declines an action the assistant proposed. Without the reference only when the room showed a single one as waiting when you wrote |
| `!newchat [now]` | Ends the assistant's chat and starts a new one; `now` also while it works or an action is open |
| `!stopreply` | Stops the assistant's current reply |
| `!model [n\|id]` | Shows the assistant's model and those of the online runners, or changes it: a number of that list, an id or a unique part of one |
| `!new [title]` | Opens a draft of a new task and asks for its fields one at a time; nothing is created before `!create` |
| `!skip` / `!back` | Keeps the shown value and goes on / returns to the previous question |
| `!create` | Creates the task from the draft, also before the last question, and binds the room |
| `!discard` | Drops the draft (`!cancel` is for runs) |
| `!pick [n\|choice]` | Answers the manager's open question in this room's task by choice number, id or label; without an argument, shows the choices |
| `!history [seq]` | The newest page of this room's task's chat; with `seq`, the page before message `#seq` |
| `!done`, `!archive`, `!reopen [n\|id]` | Sets the task status |
| `!stop [n\|id]` | Stops the task's manager run |
| `!runs [n\|id]` | The task's runs: name, short id, status, current step, how long it has been running or when it ended, the error of a failed one, the id of the step it ended at, and links to results such as pull requests. Runs waiting for you come first, then other live ones, then the newest finished ones; at most 15, with a line saying how many were left out |
| `!requests [n\|id]` | What the task's live runs are asking: permission requests, questions of paused runs, and runs that need approval, each with the commands that answer it. Forms are listed too, but can only be answered in the web UI |
| `!allow <run>[#request] [option]` | Allows the run's open permission request. Without an option id: its only `allow_once` option, else its only `allow*` option; otherwise the bot lists the options. A named option must be one of the request's `allow*` options (rejecting is `!deny`) |
| `!deny <run>[#request]` | Denies the run's open permission request (its first `reject*` option, else no option) |
| `!answer <run>[#request] <text>` | Sends text to the session of the run's open gate (its preselected session, else the first) |
| `!continue <run>[#request] [choice]` | Continues past the run's open gate; a gate with choices needs one (number, id or label), without it the bot lists them |
| `!repeat <run>[#request]` | Repeats the ask loop of the run's open gate |
| `!retry <run> [step]` | Retries a failed or cancelled run, from the step with id `step` (shown by `!runs`) or the first unfinished step |
| `!cancel <run>` | Cancels the run |
| `!approve <run>` | Approves a run awaiting approval |

Without an argument a command acts on the room's task. `<n>` is a number from the room's last `!tasks` listing (kept in
memory, so gone after a server restart); anything else matches task ids by prefix, archived tasks included.

`<run>` is `[task/]run`: without the task part, a child run of the room's task; `2/GHJKMNPQ` or `01M9TK/GHJKMNPQ` names a
run of another task (the part before `/` as in `!status`). The run part is the 8 characters `!runs` shows (the end of
the id), the full id, or any unique start or end of it, case-insensitive. Only the task's worker runs match: its manager
run and other tasks' runs are refused. The task's status is not checked, as in the web UI.

`#request` names the request a command answers: the 8 characters `!requests` shows in its commands (the end of the
request id) or the full id, case-insensitive. A named request that is no longer open (the manager or the web UI answered
it, or it timed out) is refused, so a command never answers a request opened after the one the user read. Without it,
`!allow`/`!deny` need the run to have exactly one open permission request (with several the bot lists them), and
`!answer`/`!continue`/`!repeat` answer the run's open gate. Confirmations of `!allow`/`!deny` name the tool call.

- `notifyRuns` (default off): also relay child run events as notices. A finished run is shown as in `!runs`; a request
  event (`intervention`, `permission`, `awaiting_user`) whose request is still open is shown as in `!requests`, with the
  commands that answer it. Permission requests of runs the user handles raise no task event, so they show up only in
  `!tasks`, `!status`, `!runs` and `!requests`.
- `assistantUser` (only with GitHub login): GitHub login of the user whose assistant `!assistant` shows. Without it the bot
  refuses to bind a room to the assistant. Upper and lower case only matter when several users differ in nothing else.
- `taskSettings`: default settings of tasks created from Matrix (same fields as the New task form). A draft starts with them
  and its questions cover all but `allowNetworkModes` and the model roles besides the main model. As in the form, a repository without
  `localPath` is cloned by the runner; add `"localPath": "/srv/repos/app"` to use a clone on it. A repository on the
  server's Gitea is `{ "host": "gitea", "github": "orch/app" }`, without `localPath`; if the server has no `gitea` block or
  another `org`, the bot answers with that reason instead of creating the task. Without `taskSettings`,
  Matrix can only attach to existing tasks: there are no drafts either. With password login, tasks created from Matrix
  belong to the password user and need a runner owned by it; otherwise they have no owner (`createdBy` is null) and need a
  runner without one.

**Security.** `allowedUsers` is the allowlist for both commands and invites; everyone else is ignored. The bridge assumes a
single-tenant deployment: an allowed user can reach every task, and in the assistant's room acts as its owner. Manager messages may quote untrusted child-run or PR
output, so only invite people who may read that into bound rooms. Everything the bot sends carries an empty
`m.mentions`, so `@room` or a user id inside relayed text notifies nobody. The access token is never logged and is
redacted from homeserver error messages.

**Rate limits and failures.** On a 429 the bot waits at least the requested `retry_after` before its next sync or send.
A send that fails with a 429, a 5xx, a network error or a timeout is retried with backoff (same transaction id, so the
homeserver drops duplicates), up to 5 tries; after that the message is logged and dropped (posts of the assistant's chat
are kept and tried again, see above). Later messages to that room
wait for the retries, so they keep their order. Edits of the dashboard are not part of that queue: they respect
`retry_after` too, also that of a reply, and are retried until they work or the homeserver refuses them for good: with a
4xx that has a Matrix error code, except a 401 (the access token), a 408, a 429 and a homeserver over its resource limit
(`M_RESOURCE_LIMIT_EXCEEDED`). A proxy's error page is not final either. Joining an invited room is retried the same way
(up to 10 tries over a few minutes; pending joins survive a restart), and a refused join (e.g. 403) is logged and
skipped. Every request to the homeserver has a timeout.

**Restarts.** The sync position is stored only after a batch of events is handled, so a crash mid-batch delivers the
batch again rather than losing it. Every handled event is recorded, a task change in the same database transaction as
its record, so a redelivered message never creates a second task, reaches the manager or the assistant twice, or decides
on a second action. A message whose handling
fails unexpectedly is not recorded: the batch is retried, and after three failed tries the bot gives up on that message
and says so in the room.

## MCP access (your own agent)

The server is also an MCP server: connect Claude Code, omp, Cursor or any other client that speaks Streamable HTTP to
`<publicUrl>/mcp`, and your agent can do what you can do in the web UI: edit flows, start, answer and retry runs, chat
with task managers, manage runners.

1. On the **Settings** page (`/settings`), create an access token, with an expiry if you like. It is shown only once.
2. Add the server to your client. The dialog shows both snippets with the token filled in:

```sh
claude mcp add --transport http orchestrator https://orch.example.com/mcp --header "Authorization: Bearer orch_mcp_…"
```

```json
{
  "mcpServers": {
    "orchestrator": {
      "type": "http",
      "url": "https://orch.example.com/mcp",
      "headers": { "Authorization": "Bearer orch_mcp_…" }
    }
  }
}
```

- **A token gives full control.** It may do everything its user can do in the web UI, under that user's name; only
  managing tokens needs the web UI. Treat it like a password. Revoking it on the Settings page takes effect at once; a
  user removed from `allowedLogins` loses access with the server restart that applies the change.
- With auth mode `none` no token is needed: whoever reaches the server controls it, through `/mcp` as through the web UI.
- The token goes into the `Authorization` header; a session cookie or a token in the URL is not accepted. Requests from
  web pages of another origin are refused (403), so clients that run inside a browser do not work.
- Tools that only read, and those that delete, overwrite or stop something, are marked as such (`readOnlyHint`,
  `destructiveHint`), so your client can ask before it runs one.
- Behind your own reverse proxy, allow slow answers on `/mcp`: switching the models of a live run takes up to 30 seconds,
  the patch of a large handoff minutes.

## Loops

A flow is a flat list of steps; a **`loop` step** ("Repeat from…") ends a loop body that starts at an earlier step `to`.
When the run reaches it, it jumps back to `to` until its stop condition holds or `maxIterations` (1–20, required) passes ran:

```yaml
steps:
  - { id: plan, kind: prompt, name: Plan, prompt: "Plan {{inputs.task}}" }
  - { id: implement, kind: prompt, name: Implement, prompt: "Implement the plan" }
  - id: review
    kind: prompt
    name: Review
    prompt: "Review the change. Previous fixes: {{steps.fix.output}}"
    structured:
      fields:
        - { name: approved, description: "true when the change needs no more fixes" }
        - { name: issues, description: "What still needs fixing" }
  - { id: fix, kind: prompt, name: Fix, prompt: "Fix: {{steps.review.structured.issues}}" }
  - id: again
    kind: loop
    name: Review/fix
    to: review
    maxIterations: 3
    stop: { when: value, ref: review.structured.approved, is: truthy }
  - { id: gate, kind: intervention, name: Check }
```

- **`stop.when`**: `max` (default) runs the body exactly `maxIterations` times. `value` stops as soon as `ref`
  (`<stepId>.output` or `<stepId>.structured.<field>` of a step directly in the body, not only inside a nested loop) is
  `truthy`/`falsy` (`is`); it is checked right after that step succeeds, so it breaks out mid-body — the rest of the body
  is marked `skipped` and keeps its previous values for later templates. `ask` pauses at the loop step like an
  intervention (optional `message`, `timeoutSec` caps each wait): chat with the run's sessions, then **Repeat from …**
  or **Continue run**.
- **Falsy** values: `false`, `null`, missing, `0`, empty or whitespace-only text, `"false"`/`"no"`/`"0"` (trimmed, any
  case), `[]` and `{}`. Everything else is truthy.
- **`onExhausted`** (`value` loops): when the last allowed pass ends without meeting the stop condition, `continue`
  (default) moves on to the next step and `fail` fails the run. `max` and `ask` loops ignore it: an `ask` loop's stop
  condition is the person's **Continue run**, so its last allowed pass still asks, just without offering repeat.
- A loop step has no output of its own: templates cannot reference `{{steps.<loopId>…}}`.
- **Forward refs**: a body step may use `{{steps.<later>.output}}` of a later step in the same (or an enclosing) body —
  the previous pass's output, empty on the first pass (like `{{steps.fix.output}}` in the review prompt above).
- Bodies of different loops nest or are disjoint (crossing loops are rejected), and `github_pr`/`gitea_pr` cannot run
  inside a loop (it would open one PR per pass). Loops are allowed in pull request flows: they are bounded by
  `maxIterations` and step timeouts.
- The run view shows `n/max` badges on the body and an *Iteration n* divider in re-run steps' transcripts (both follow
  the innermost loop that has repeated, so a body step re-run by an outer pass is marked too). **Retrying** a run from
  inside a loop restarts that loop's counter at 1 (each attempt stays bounded).

## Conditions

A **`condition` step** ("If…") branches the run on a value. Its `ref` is a template path without braces
(`inputs.<key>[.<field>]`, `steps.<id>.output`, `steps.<id>.structured.<field>`), compared with `op`:
`equals` / `not_equals` (trimmed text), `contains` / `not_contains` (case-sensitive) — these take a `value` —
or `truthy` / `falsy` (same rules as loop stops). The **then-block** runs from the next step through `thenEnd`; the
optional **else-block** runs from the step after `thenEnd` through `elseEnd`. The branch not taken is marked `skipped`.

```yaml
steps:
  - id: review
    kind: prompt
    name: Review
    prompt: "Review the change"
    structured: { fields: [{ name: verdict, description: "approve or fix" }] }
  - { id: needs_fix, kind: condition, name: Needs a fix?, ref: steps.review.structured.verdict, op: equals, value: fix, thenEnd: fix, elseEnd: note }
  - { id: fix, kind: prompt, name: Fix, prompt: "Fix what the review found" }
  - { id: note, kind: shell, name: Note, command: "echo approved" }
  - { id: commit, kind: git_commit, name: Commit, messageFrom: review }
```

- An absent value (an optional input left out, a structured field never submitted) compares as empty text and is falsy;
  it does not fail the step. The condition's own output names the test, the branch it took and the value it saw.
- A condition step has no output for templates. Steps outside a branch cannot reference steps inside it (they may have
  been skipped), and `github_pr`/`gitea_pr` need a `git_push` that always runs before them.
- Branches nest inside one branch of another condition (a chain of if / else-if puts the next condition in the
  else-block), and branches and loop bodies nest or are disjoint. A condition inside a loop body decides again on every pass.
- **Retrying** from the condition step evaluates it again. Retrying from a step inside a branch runs that branch
  (from that step on) and skips the other one. In a branch the previous attempt skipped, only its first step can be
  run from (`409` otherwise): its later steps would miss the outputs of the branch steps before them.

### Manual branches

An intervention step can offer **`choices`** (2–8 `{id, label}`): at the gate one button per choice replaces
**Continue**, and the pick becomes the step's structured output `{{steps.<gate>.structured.choice}}`. A condition on
that ref compares with `equals` / `not_equals` against one of the gate's choice ids. The gate's output is still the
selected session's latest reply, and you can chat with the run's sessions before picking.

```yaml
steps:
  - { id: implement, kind: prompt, name: Implement, prompt: "Implement {{inputs.task}}" }
  - id: review
    kind: intervention
    name: Review
    message: "Approve the change or send it back for a fix"
    choices: [{ id: approve, label: Approve }, { id: fix, label: Fix }]
  - { id: wants_fix, kind: condition, name: Fix?, ref: steps.review.structured.choice, op: equals, value: fix, thenEnd: fix, elseEnd: commit }
  - { id: fix, kind: prompt, name: Fix, prompt: "Fix the change as discussed" }
  - { id: commit, kind: git_commit, name: Commit, messageFrom: implement }
```

One pick can drive several conditions. A gate inside a loop asks on every pass, so each pass branches on a fresh pick.
`continue` without a valid choice is rejected (`400`), and the run view shows `Chose: <label>` on the resolved gate.

## Incremental reviews

In a review → fix loop every review pass would otherwise look at the whole feature. A **`git_snapshot` step** records
the workspace as a git tree (tracked and untracked files; files its `.gitignore` files ignore are left out) in a
repository the runner keeps in the run directory: the workspace's own repository, its HEAD, branch and index are never
touched, and no config, hook or filter of it (or of the runner user) applies. It writes the diff from a base to
`/orch/context/<stepId>.diff` (read-only in the sandbox, cut at 10 MiB) and outputs a `--stat` summary. Only the
workspace directory is snapshotted: for a `direct` workspace inside a larger repo, files elsewhere in that repo are never
read, paths are relative to the workspace, and only `.gitignore` files inside the workspace count (a path ignored later
drops out of later snapshots). Git repositories nested in the workspace (a cloned dependency, a scaffolder's `git init`)
are recorded as plain files, uncommitted edits included. `since` picks the base:

- `previous` (default): this step's own snapshot from its last pass, so inside a loop only what changed since the last
  review. The first pass diffs from the run start.
- `start`: the workspace when the run began (uncommitted changes of a `direct` workspace included), i.e. everything the
  run changed.

Its structured output is `{{steps.<id>.structured.tree|base|since|diffPath|files|fileCount|changed}}`: tree shas, the
base used, the diff path, the changed paths (JSON list of at most 500; `fileCount` is the total and the diff has them
all) and `changed` (false when nothing changed). It needs a `local_path` workspace with access `rw` (either isolation)
and is not allowed in pull request flows. Incremental reviews inside a loop, a full review at the end, and an outer loop
around both:

```yaml
steps:
  - { id: implement, kind: prompt, name: Implement, prompt: "Implement {{inputs.task}}" }
  - { id: snap_inc, kind: git_snapshot, name: Changes since last review, since: previous }
  - id: review_inc
    kind: prompt
    name: Review changes
    freshSession: true
    prompt: "Review ONLY the diff in {{steps.snap_inc.structured.diffPath}}; the rest was reviewed before."
    structured:
      fields:
        - { name: clean, description: "true if the diff has no issues" }
        - { name: findings, description: "Issues to fix" }
  - { id: fix, kind: prompt, name: Fix, prompt: "Fix: {{steps.review_inc.structured.findings}}" }
  - { id: inc_loop, kind: loop, name: Review/fix, to: snap_inc, maxIterations: 5, stop: { when: value, ref: review_inc.structured.clean, is: truthy } }
  - { id: snap_full, kind: git_snapshot, name: Whole feature, since: start }
  - id: review_full
    kind: prompt
    name: Review feature
    freshSession: true
    prompt: "Review the whole feature in {{steps.snap_full.structured.diffPath}}."
    structured:
      fields:
        - { name: clean, description: "true if the feature has no issues" }
        - { name: findings, description: "Issues to fix" }
  - { id: fix_full, kind: prompt, name: Fix feature, prompt: "Fix: {{steps.review_full.structured.findings}}" }
  - { id: outer, kind: loop, name: Full review, to: snap_inc, maxIterations: 3, stop: { when: value, ref: review_full.structured.clean, is: truthy } }
```

- A **slash** review works the same way: `{ kind: slash, command: review, args: "Review only the changes in {{steps.snap_inc.structured.diffPath}}" }`
  (headless `/review` takes its argument as extra instructions).
- Give review steps `freshSession: true`: agent steps share one ACP session by default, so each pass would also carry
  every earlier turn.
- Skip a review when nothing changed with a condition on `steps.snap_inc.structured.changed` (`op: truthy`, `thenEnd`
  the review step), or stop a loop on it: a `value` stop accepts `<snapshotId>.structured.changed`.
- After an outer repeat, `snap_inc` diffs from its own last pass, so the incremental review also sees `fix_full`'s changes.
- **Retries** keep both bases: `previous` comes from the step's stored output (kept even when a condition skipped the
  step on a later pass) and `start` from the run directory. Only a retry from the first step of a `worktree` run starts
  over (the worktree is reset); a `direct` workspace keeps the first attempt's edits, so it keeps its start too. A
  `previous` or `start` tree that is not on the runner (the retry landed on another one) falls back to `start` or to the
  workspace at the retry, respectively. Both fallbacks are noted in the run log.

## Structured output

Prompt, skill and command steps can declare a structured-output contract: `structured: {fields: [{name, description}, …]}`
(up to 32 fields; names match `/^[a-z][a-z0-9_]*$/`, every field required, any JSON value per field). The runner appends an
instruction to the step's prompt telling the agent to call the `submit_output` MCP tool with a JSON object of those
fields, listed with their descriptions (every declared field is required; extra keys are allowed and kept). The tool's
schema is the same for every step and accepts any JSON value, because agents may keep the tool list of an earlier step; the
runner checks the fields. Validation is self-correcting: a
missing field comes back as a tool error naming what to add. If the agent finishes without calling `submit_output`, the step
fails with an explicit error (retryable from the run view).

Later steps consume the result as `{{steps.<id>.structured.<field>}}` in templates (string fields render raw, objects as
JSON) and as dotted refs in `*From` fields: `git_commit.messageFrom`, `github_pr`/`gitea_pr` `titleFrom`/`bodyFrom` and
`github_comment.bodyFrom` accept `"<stepId>"`, `"<stepId>.output"`, or `"<stepId>.structured.<field>"` — e.g. a PR-title flow:

```yaml
steps:
  - id: gen
    kind: prompt
    name: Generate
    prompt: "Draft the PR title and body for {{inputs.issue.title}}."
    structured:
      fields:
        - { name: title, description: "One-line PR title" }
        - { name: body, description: "Full PR description" }
  - id: push
    kind: git_push
    name: Push
  - id: pr
    kind: github_pr
    name: PR
    titleFrom: gen.structured.title
    bodyFrom: gen.structured.body
```

A `github_repo` workspace with `host: "gitea"` runs on a repository of the server's Gitea (`gitea` config block). It uses
the same `git_push`, and `gitea_pr` in place of `github_pr`, with the same fields; each PR step is rejected on the other
host. The runner host must reach the Gitea URL over http(s) without redirects, and a private CA must be in its system
trust store, because the runner ignores the host's git config there.

When a step declares fields, the editor's variable picker offers each `steps.<id>.structured.<field>` (and `*From` selects
validate against the declared names). Steps without a declaration keep the permissive `steps.<id>.structured` access, so
older flows and replayed run data keep working. Slash steps are text-only: they run headless (`omp -p`) without the MCP
server.

GitHub App settings:
- **Permissions:** Checks RW, Pull requests RW, Contents R, Issues RW (comments on issues), Metadata R.
- **Events:** Pull request.
- **Webhook:** `https://<domain>/github/webhook`.

## Themes

A theme is one plain CSS file, `<name>.css`, that overrides the variables below and may add any other rules.
Names match `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$` (letters, digits, `-`, `_`; no dots). Built-in themes `light` and `dark`
(in `packages/web/themes/`) pin the default palette to one mode.

**Adding one:** put the file in `ui.themesDir` and reload the page: it appears in the *Theme* picker (account menu at
the bottom of the sidebar), with no rebuild or restart. A custom theme replaces a built-in of the same name.

```json
{ "ui": { "theme": "corporate", "themesDir": "/data/themes" } }
```

`ui.theme` is the default for every browser (null = follow the OS light/dark setting); the server refuses to start if
it names a theme that doesn't exist. `themesDir` is relative to the config file's directory.

**Selection order** for `GET /theme.css`, a render-blocking `<link>` in `index.html` (so no unthemed flash):
1. the `orch_theme` cookie set by the picker, if it names an existing theme;
2. `ui.theme`;
3. nothing: the built-in styles, following the OS setting.

The base styles live in cascade layers (`@layer xyflow, orch`) and themes are unlayered, so a theme rule always beats
a built-in one regardless of specificity. Light and dark values use `light-dark()` on a `:root` with
`color-scheme: light dark`: force a mode with `:root { color-scheme: dark; }`, or give one value for both modes. The
flow canvas maps xyflow's `--xy-*` variables onto these, so it follows the theme too. The UI needs native `light-dark()`
(Chrome/Edge 123, Firefox 120, Safari 17.5); `vite.config.ts` sets `build.cssTarget` to match so the minifier keeps it.

| Group | Variables |
|---|---|
| Color | `--bg` `--panel` `--panel-2` `--border` `--text` `--muted` `--accent` `--accent-text` `--danger` `--ok` `--warn` `--info` `--user-bubble` `--code-bg` `--overlay` (modal backdrop) `--on-danger` (text on danger badges) |
| Effects | `--shadow` (a full `box-shadow` value, popovers and dialogs) `--shadow-sm` (subtle raise, cards) `--focus-ring` (a `box-shadow` value for keyboard focus) `--transition` (duration + easing for hover/press; `none` under `prefers-reduced-motion`) |
| Type | `--font-sans` `--font-mono` `--font-size` (base, 14px) `--text-xs` (11px) `--text-sm` (12px) `--text-md` (13px) |
| Shape | `--radius-xs` (3px) `--radius-sm` (4px) `--radius-md` (6px) `--radius-lg` (10px) |
| Spacing | `--space-1` (4px) `--space-2` (8px) `--space-3` (12px) `--space-4` (16px) `--space-5` (24px) `--space-6` (32px) |

These variables are the stable contract. Class names can be targeted for bigger changes, but may change between
releases. Example `corporate.css`:

```css
:root {
  --accent: light-dark(#7a1fa2, #c77dff);
  --accent-text: #ffffff;
  --font-sans: "IBM Plex Sans", system-ui, sans-serif;
  --radius-md: 2px;
  --radius-lg: 4px;
}
.sidebar {
  border-right: 3px solid var(--accent);
}
```

The top bar was replaced by a left sidebar (`.sidebar`) in the UI refresh; themes that styled `.topbar` need to move
those rules to `.sidebar`.

Theme CSS is trusted admin content: it can load external fonts or images (there is no CSP), so only admins should be
able to write `themesDir`.
