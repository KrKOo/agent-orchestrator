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
chart's own runner pods.

Flows can run on a Gitea repository: with the server's `gitea` config block set, a `github_repo` workspace with
`host: "gitea"` is cloned by the runner, `git_push` pushes to it and `gitea_pr` opens the pull request. The runner host
needs direct http(s) access to the configured URL: it follows no redirects and ignores the host's git config, so a
private CA must be in the system trust store. Sandboxes get no Gitea token.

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

Runs never see a Gitea credential. The gateway bearer is the only secret inside a sandbox, so a Gitea token stays
on the runner host and is used by host-side git only.

1. Bot user (no admin, no web login needed):

   ```sh
   $gc exec gitea gitea --config /etc/gitea/app.ini admin user create \
     --username orch-bot --email orch-bot@<GITEA_DOMAIN> --random-password
   ```

2. As admin in the web UI: create organization `orch`, a team (e.g. `runners`) with **Write** permission on
   **selected repositories only**, add `orch-bot` to it, and add only the repos the runners need.

3. One token per runner host:

   ```sh
   $gc exec gitea gitea --config /etc/gitea/app.ini admin user generate-access-token \
     --username orch-bot --token-name runner-<host> --scopes write:repository --raw
   ```

4. Store it on the runner host, for the user the runner runs as, in a git credential store with mode 0600:

   ```sh
   git config --global credential.https://git.example.com.helper store
   umask 077
   printf 'https://orch-bot:%s@git.example.com\n' '<token>' >> ~/.git-credentials
   chmod 600 ~/.git-credentials
   ```

   Never put the token in flow inputs, templates, prompts, sandbox env or `sandbox.network.allow`, and never in a
   remote URL: the repo's `.git` (including `.git/config`) is mounted into worktree sandboxes. The runner's own
   GitHub pushes run with `credential.helper=` and are unaffected.

Revoke a token by deleting it under orch-bot's Settings → Applications (as admin: Site Administration → User
Accounts → orch-bot), or rotate it by generating a new one first.

### Server token

The server's own token (`gitea.token` / `ORCH_GITEA_TOKEN`) also creates the task scratch repositories
(`scratch-<task id>`) in the organization. That needs `--scopes write:repository,write:organization` and, for its user, a
team allowed to create repositories. Without them only the manager's `create_scratch_repo` fails, with Gitea's error.
Scratch repositories are never deleted automatically.

## Runner network reachability

- Runner hosts reach Gitea at `GITEA_ROOT_URL` (HTTPS through the proxy) or, with compose only, over SSH on
  `GITEA_SSH_PORT`. Firewall the SSH port (and 443 if the instance is not meant to be public) to runner hosts and
  admins. On Kubernetes, SSH is disabled: Gitea is reachable over HTTPS through the Ingress, and from the chart's
  runner pods over its in-cluster Service.
- Check from each runner host: `curl -fsS https://git.example.com/api/healthz`.
- Sandboxes reach only ports 80/443 of domains in the flow's `sandbox.network.allow` (mode `allowlist`); never
  `:3000`, SSH, or an IP. Allowing `GITEA_DOMAIN` there would also need a credential inside the sandbox, so don't:
  clone and push happen on the host.

## Workflows

### A. Publish outputs

1. Create the repo in Gitea (web UI, owner `orch`): `orch/artifacts`, or one repo per task, and give the `runners`
   team access to it.
2. Clone it on the runner host inside one of the runner's `allowedRoots`:

   ```sh
   git clone https://git.example.com/orch/artifacts.git /srv/work/artifacts
   git -C /srv/work/artifacts remote rename origin gitea
   ```

3. Run a flow with a `local_path` workspace on `/srv/work/artifacts` (`isolation: worktree`) that ends with a
   `git_commit` step and **no** `git_push` (it is GitHub-only). The commit lands on the run's branch
   `orch/<run id, lowercased>` (`<id>` below), shown in the run view.
4. Push and review:

   ```sh
   git -C /srv/work/artifacts push gitea orch/<id>
   ```

   then open a pull request from `orch/<id>` in Gitea.

### B. Repos without upstream write access

1. Import the project as a regular repository, **not** a pull mirror (mirrors are read-only): web UI
   "New Migration", or create an empty `orch/<project>` and push branches and tags (not `--mirror`: GitHub's
   `refs/pull/*` are rejected by Gitea):

   ```sh
   git clone --bare https://github.com/<upstream>/<project>.git /tmp/<project>.git
   git -C /tmp/<project>.git push https://git.example.com/orch/<project>.git --all
   git -C /tmp/<project>.git push https://git.example.com/orch/<project>.git --tags
   ```

2. Clone it from Gitea on the runner host and keep upstream as a second remote:

   ```sh
   git clone https://git.example.com/orch/<project>.git /srv/work/<project>
   git -C /srv/work/<project> remote rename origin gitea
   git -C /srv/work/<project> remote add upstream https://github.com/<upstream>/<project>.git
   ```

3. Run flows on it as in A; push the run branch with `git -C /srv/work/<project> push gitea orch/<id>` and review it
   in Gitea.
4. To land it upstream, the user pushes the reviewed branch to their own fork and opens the PR there with their own
   account. The orchestrator never holds upstream credentials.
5. Keep Gitea's `main` in sync with upstream:

   ```sh
   git -C /srv/work/<project> fetch upstream
   git -C /srv/work/<project> push gitea upstream/main:refs/heads/main
   ```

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
