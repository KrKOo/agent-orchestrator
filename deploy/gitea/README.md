# Shared Gitea

A self-hosted Gitea next to the orchestrator, for:

- **Artifacts**: a place to publish what flows produce (reports, generated code, patches) and review it.
- **Repos without upstream write access**: an internal copy of a project where runs commit and push branches and
  humans review them, before anything goes upstream through the user's own account.

Single instance with SQLite, independent of the orch control plane (`deploy/compose.yml`). Deployment options:

- **Docker Compose**: separate compose project `orch-gitea` (`compose.yml` here), described in this file.
- **Kubernetes (Helm)**: `gitea.*` in the orchestrator chart, off by default, see
  [`../helm/agent-orchestrator/README.md#gitea-optional`](../helm/agent-orchestrator/README.md#gitea-optional); same
  image and settings, except SSH (HTTP only). That section replaces "Startup", "Initial admin", "Backup and
  restore" and "Upgrades", and covers migrating from the former standalone chart and Kustomize manifests.

"Agent credentials", "Runner network reachability" and "Workflows" apply to both. With Kubernetes, run the `gitea`
commands through `kubectl exec` (`$kg` in that section) instead of `$gc exec gitea`, and read `GITEA_DOMAIN` and
`GITEA_ROOT_URL` as the chart values `gitea.server.domain` and `gitea.server.rootUrl`. `GITEA_SSH_PORT` has no
equivalent: the chart is HTTP-only, git runs over HTTPS through the Ingress, or over the in-cluster Service from the
chart's own runner pods. That in-cluster address is unsuitable as `gitea.url`: the web UI builds its links from it, and
browsers cannot open it.

Flows run directly on its repositories once the server knows the instance ("Agent credentials"): the runner clones a
`github_repo` workspace with `host: "gitea"`, `git_push` pushes the run's branch and `gitea_pr` opens the pull request.

All commands run from the repository root. Shorthand used below:

```sh
gc="docker compose -f deploy/gitea/compose.yml"
```

## Startup

```sh
cp deploy/gitea/.env.example deploy/gitea/.env    # set GITEA_DOMAIN and GITEA_ROOT_URL at least
$gc pull
# SECRET_KEY encrypts 2FA secrets and other credentials in the DB. Without it Gitea uses a well-known built-in
# value, so generate one into the config volume first (once; never regenerate on an existing instance):
$gc run --rm --no-deps gitea sh -c \
  'umask 077; test -s /etc/gitea/secret_key || gitea generate secret SECRET_KEY > /etc/gitea/secret_key'
$gc up -d                       # dedicated host with its own TLS: $gc --profile tls up -d
$gc ps                          # gitea must turn (healthy)
```

- Compose fails with `set GITEA_DOMAIN in deploy/gitea/.env` when the env file is missing or incomplete.
- `INSTALL_LOCK=true` skips the web installer, so nobody can claim the instance from the browser. Gitea writes the
  other secrets (`INTERNAL_TOKEN`, `JWT_SECRET`, `LFS_JWT_SECRET`) into `/etc/gitea/app.ini` on first start. Check
  that they are there:
  `$gc exec gitea grep -cE '^(INTERNAL_TOKEN|JWT_SECRET|LFS_JWT_SECRET) *= *[^ ]' /etc/gitea/app.ini` (expect `3`).
- Named volumes (the default) come out owned by `1000:1000`, the image's user, whatever `GITEA_UID`/`GITEA_GID`
  say, so keep both at `1000` with named volumes. A different uid/gid needs bind mounts for both
  (`GITEA_DATA_PATH`/`GITEA_CONFIG_PATH` set to a path), created and owned by that uid/gid before the secret key
  step, e.g. `sudo install -d -o 1500 -g 1500 /srv/gitea/data /srv/gitea/config` for `GITEA_UID=GITEA_GID=1500`.
- HTTP is published on `127.0.0.1:3000` only. TLS comes from a reverse proxy, never from Gitea itself.

### Dedicated host: `tls` profile

`--profile tls` adds Caddy (`Caddyfile` here) with automatic certificates for `GITEA_DOMAIN`. It binds host ports
80 and 443, so DNS for `GITEA_DOMAIN` must point at this host.

### Same host as the orch control plane

Do **not** enable `tls`: the Caddy of `deploy/compose.yml` already owns 80/443. Route through it instead:

1. Attach Gitea to the orch network with a local override (not committed), `deploy/gitea/compose.override.yml`:

   ```yaml
   services:
     gitea:
       networks: [default, orch]
   networks:
     orch:
       name: orch_default
       external: true
   ```

   and start with both files: `docker compose -f deploy/gitea/compose.yml -f deploy/gitea/compose.override.yml up -d`
   (use that pair as `$gc` from then on). The orch project must be up first, since it creates `orch_default`.

2. Add a site block to `deploy/Caddyfile` with the literal domain (the orch Caddy only gets `ORCH_DOMAIN`):

   ```caddyfile
   git.example.com {
   	request_body {
   		max_size 2GB
   	}
   	reverse_proxy gitea:3000
   }
   ```

   then `docker compose -f deploy/compose.yml restart caddy`.

## Initial admin

```sh
$gc exec gitea gitea --config /etc/gitea/app.ini admin user create --admin \
  --username <admin> --email <email> --random-password --must-change-password
```

The generated password is printed once. Log in at `GITEA_ROOT_URL`, change it, then enable 2FA
(Settings → Security → Two-Factor Authentication). Registration is disabled; create further users the same way
without `--admin`, or from Site Administration → User Accounts.

## Agent credentials

Sandboxes never see a Gitea credential. The server holds one token, for its own API calls (scratch repositories, pull
requests) and for the runners: a runner asks for it when it clones or pushes, uses it in host-side git only and does not
write it to disk.

1. Bot user (no admin, no web login needed):

   ```sh
   $gc exec gitea gitea --config /etc/gitea/app.ini admin user create \
     --username orch-bot --email orch-bot@<GITEA_DOMAIN> --random-password
   ```

2. As admin in the web UI: create organization `orch` and a team (e.g. `runners`) with `orch-bot` in it, **Write**
   permission on **selected repositories only**, and only the repos flows need. For task scratch repositories and copies of
   upstream repositories the team also needs the right to create repositories in the organization.

3. The server's token ("Server token" below), then the `gitea` block in the server config:

   ```json
   "gitea": { "url": "https://git.example.com", "org": "orch" }
   ```

   with the token in `ORCH_GITEA_TOKEN` (or as `token` in the block; keep the file owner-readable only then). With
   `deploy/compose.yml`, put `ORCH_GITEA_TOKEN=…` in `deploy/.env` (gitignored; `chmod 600`). Restart the server; under
   compose a changed variable needs `up -d`, not `restart`. The flow editor now offers "Gitea repository (cloned by the
   runner)" as a workspace.

- **One `url` for the server, the runners and browsers.** Use `GITEA_ROOT_URL`: the web UI builds its repository, branch
  and pull request links and the checkout command from it. An in-cluster Service URL works for pods but breaks those
  links. It must answer without redirects (http to https included).
- **`org` is the only accepted owner**: a workspace repo outside it is rejected.
- **The token is not limited to one repository.** It reaches everything `orch-bot` can. The server decides per run which
  repository it is handed out for, but a runner host that holds it could use it for the others: run only trusted runners
  and keep the bot's team narrow.
- Never put the token in flow inputs, templates, prompts, sandbox env, `sandbox.network.allow` or a remote URL.
- Coming from a version without Gitea support, upgrade the server and all runners together, as for every wire protocol
  change: see "Upgrading" in the [main README](../../README.md#public-control-plane-m2).

Revoke a token by deleting it under orch-bot's Settings → Applications (as admin: Site Administration → User
Accounts → orch-bot), or rotate it by generating a new one first.

### Server token

```sh
$gc exec gitea gitea --config /etc/gitea/app.ini admin user generate-access-token \
  --username orch-bot --token-name orch-server --scopes write:repository,write:issue,write:organization --raw
```

`write:repository` is for pushes, branches, pull requests and their patches.
`write:issue` is for tasks on Gitea repositories (the manager reads, creates and comments on issues) and for runs with a
Gitea issue as input; a token created without it needs replacing.
`write:organization` and the team's right to create repositories are for the task scratch repositories
(`scratch-<task id>`) and the copies of upstream repositories (`copy-<task id>-…`); without them the manager's
`create_scratch_repo` and the copy fail, with Gitea's error. Neither kind is ever deleted automatically.

These scopes follow Gitea's documentation and have not been checked against a live instance. Before relying on them, run
one flow that pushes and opens a pull request, one task that creates a scratch repository, and one task on a Gitea
repository that creates an issue and merges a pull request. The bot's team needs the repository's issues and pull
requests units with Write, and must be allowed to merge into `orch/task-*` branches.

### Manual pushes from a runner host (optional)

Flows on a Gitea workspace do not need this. It is for pushing by hand from a `local_path` clone on a runner host: give
that host its own token (`--token-name runner-<host> --scopes write:repository`) and store it for that user in a git
credential store with mode 0600:

```sh
git config --global credential.https://git.example.com.helper store
umask 077
printf 'https://orch-bot:%s@git.example.com\n' '<token>' >> ~/.git-credentials
chmod 600 ~/.git-credentials
```

Never put it in a remote URL: the repo's `.git` (including `.git/config`) is mounted into worktree sandboxes. The
runner's own GitHub and Gitea git ignores this store.

## Runner network reachability

- The server and every runner host reach Gitea at the configured `url` (`GITEA_ROOT_URL`), directly over http(s). For
  runs the runner follows no redirects and ignores the host's git config, so a private CA must be in the system trust
  store of the runner host (`http.sslCAInfo` has no effect).
- For copies of upstream repositories ("Workflows", B) the **server** also needs outbound https to github.com: it clones the
  upstream and pushes the copy to `url`; it reads upstream issues from api.github.com, without credentials. Gitea itself, the runners and the sandboxes need no access to GitHub for that.
- SSH (`GITEA_SSH_PORT`, compose only) is for people; runs never use it. Firewall it (and 443 if the instance is not
  meant to be public) to runner hosts, the server, admins and the users who review. On Kubernetes, SSH is disabled.
- Check from the server and each runner host: `curl -fsS https://git.example.com/api/healthz`.
- Sandboxes never reach Gitea: clone and push happen on the host. Do not add `GITEA_DOMAIN` to `sandbox.network.allow`:
  it would only be useful with a credential inside the sandbox.

## Workflows

Both use a flow with the workspace "Gitea repository" (`kind: github_repo`, `host: gitea`, `repo: orch/<name>`):

```yaml
name: Publish a report
workspace: { kind: github_repo, host: gitea, repo: orch/artifacts }
harness: { id: omp, model: <provider>/<model> }
steps:
  - id: work
    kind: prompt
    name: Work
    prompt: "Write the report to report.md."
    structured:
      fields:
        - { name: title, description: "One-line commit and PR title" }
        - { name: body, description: "PR description" }
  - { id: commit, kind: git_commit, name: Commit, messageFrom: work.structured.title }
  - { id: push, kind: git_push, name: Push }
  - { id: pr, kind: gitea_pr, name: PR, titleFrom: work.structured.title, bodyFrom: work.structured.body }
```

The run's details panel links the repository, the pushed branch (`orch/<run id, lowercased>`) and the pull request. The
copy button next to the branch gives a command that fetches it into a clone you already have. The command carries no
credentials: it needs your own access to the Gitea repository.

### A. Publish outputs

- **From a flow**: create the repo in Gitea (web UI, owner `orch`, initialized with a README so there is a branch to
  start from), e.g. `orch/artifacts`, give the `runners` team access to it, and run a flow like the one above.
- **From a task**: nothing to create. When a task needs a place for single-use scripts or outputs, its manager creates
  the private `orch/scratch-<task id>` and runs its child runs there; the task's sidebar links it. There is no button
  for it in the UI.

Review and merge the pull request in Gitea.

### B. Repos without upstream write access

**With a task** (the usual way, for a public GitHub repository). Nothing has to be prepared here besides the rights described
under "Server token" and the server's access to github.com ("Runner network reachability"):

1. Ask the manager in the task's chat to work on the repository without writing to it, or list it in the task's `repos` with
   `copy: true` ([README](../../README.md#tasks-manager-agent), "Copies of upstream repositories"). The server creates the
   private `orch/copy-<task id>-…` and fills it.
2. The manager works on the copy as on any repository: issues, worker pull requests and the integration branch stay there. It
   finishes with one pull request into the copy's default branch, for you to review. It never merges that one, and you need
   not either.
3. **Take to GitHub** on the task page has the pull request text and the patch: apply it in your own fork and open the pull
   request with your own account.

**By hand**, for a repository several tasks or flows share, or a private upstream:

1. Import the project as a regular repository, **not** a pull mirror (mirrors are read-only): web UI
   "New Migration", or create an empty `orch/<project>` and push branches and tags (not `--mirror`: GitHub's
   `refs/pull/*` are rejected by Gitea):

   ```sh
   git clone --bare https://github.com/<upstream>/<project>.git /tmp/<project>.git
   git -C /tmp/<project>.git push https://git.example.com/orch/<project>.git --all
   git -C /tmp/<project>.git push https://git.example.com/orch/<project>.git --tags
   ```

   Give the `runners` team access to it.
2. Run flows on `orch/<project>` as above and review their pull requests in Gitea.
3. To land a change upstream, fetch the reviewed branch with the run's checkout command, push it to your own fork and
   open the PR there with your own account. The orchestrator never holds upstream credentials.
4. Keep Gitea's `main` in sync with upstream, from any clone of yours with both remotes:

   ```sh
   git clone https://git.example.com/orch/<project>.git && cd <project>
   git remote rename origin gitea
   git remote add upstream https://github.com/<upstream>/<project>.git
   git fetch upstream
   git push gitea upstream/main:refs/heads/main
   ```

   This push needs `main` to be a fast-forward: merge reviewed work upstream first, or keep it on other branches.

## Backup and restore

The config volume holds `app.ini` and `secret_key`; without them the data volume cannot decrypt 2FA secrets and
stored credentials. Back both up together and treat backups as secrets: write them to a mode 0700 directory outside
the repository checkout (never `$PWD` here), and keep the files themselves at 0600.

Cold backup (consistent for SQLite; volume names are `orch-gitea_gitea-data` / `orch-gitea_gitea-config` unless
bind mounts are used, in which case tar those directories the same way):

```sh
backup="$HOME/backups/gitea/$(date +%F)"
install -d -m 0700 "$backup"
$gc stop gitea
for v in gitea-data gitea-config; do
  docker run --rm -v orch-gitea_$v:/src:ro -v "$backup":/backup alpine:3 \
    sh -c "umask 077; tar -C /src -czf /backup/$v.tgz ."
done
$gc start gitea
```

Portable alternative while running, `gitea dump` (repos, DB, `app.ini`; **not** `secret_key`, copy that too):

```sh
backup="$HOME/backups/gitea/dump-$(date +%F)"
install -d -m 0700 "$backup"
$gc exec gitea gitea --config /etc/gitea/app.ini dump --file /var/lib/gitea/gitea-dump.zip
$gc cp gitea:/var/lib/gitea/gitea-dump.zip "$backup/gitea-dump.zip"
$gc cp gitea:/etc/gitea/secret_key "$backup/gitea-secret_key"
chmod 600 "$backup/gitea-dump.zip" "$backup/gitea-secret_key"
$gc exec gitea rm /var/lib/gitea/gitea-dump.zip
```

Restore a cold backup:

```sh
$gc down                                                   # keeps volumes
docker volume rm orch-gitea_gitea-data orch-gitea_gitea-config
$gc create gitea                                           # recreates empty volumes
backup="$HOME/backups/gitea/<date>"
for v in gitea-data gitea-config; do
  docker run --rm -v orch-gitea_$v:/dst -v "$backup":/backup:ro alpine:3 \
    tar -C /dst -xzpf /backup/$v.tgz
done
$gc up -d
```

Start it with the **same or a newer** image tag than the backup was taken with.

## Upgrades

1. Read the release notes of every version between the pinned and the target tag for breaking changes
   (https://github.com/go-gitea/gitea/releases).
2. Take a cold backup (above).
3. Bump the pinned `image:` tag in `compose.yml` (keep the `-rootless` suffix), and keep the default `gitea.image.tag`
   in `../helm/agent-orchestrator/values.yaml` in sync with it. Then:

   ```sh
   $gc pull && $gc up -d
   $gc ps && $gc logs -f gitea
   ```

Gitea migrates the database on start and cannot downgrade. To roll back, restore the backup and start it with the
old tag.
