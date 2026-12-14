{{/*
Base name for all resources: the release name when it already contains the chart name (release "gitea" gives
Deployment "gitea", PVC "gitea-data", Service "gitea-http"), else "<release>-gitea". Truncated to
leave room for the longest suffix ("-volume-shell") within the 63-character name limit.
*/}}
{{- define "gitea.fullname" -}}
{{- if contains .Chart.Name .Release.Name -}}
{{- .Release.Name | trunc 50 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name .Chart.Name | trunc 50 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}

{{/*
Selector labels: Deployment selector and Service selectors. The Deployment selector is immutable, so never change
these.
*/}}
{{- define "gitea.selectorLabels" -}}
app.kubernetes.io/name: {{ .Chart.Name }}
app.kubernetes.io/instance: {{ .Release.Name }}
app.kubernetes.io/component: server
{{- end -}}

{{- define "gitea.labels" -}}
{{ include "gitea.selectorLabels" . }}
app.kubernetes.io/part-of: orch
app.kubernetes.io/managed-by: {{ .Release.Service }}
helm.sh/chart: {{ printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" }}
{{- end -}}

{{- define "gitea.image" -}}
{{- printf "%s:%s" .Values.image.repository (toString .Values.image.tag) -}}
{{- end -}}

{{/*
Non-secret settings managed by the chart, as GITEA__<section>__<KEY>: "<value>". Injected as environment and
turned into app.ini by the image's setup script (environment-to-ini). Same keys and values as ../../compose.yml,
except SSH, which the chart disables.
Rendered into the ConfigMap, and parsed by gitea.validate so extraSettings cannot override any of them.
*/}}
{{- define "gitea.managedEnv" -}}
GITEA__server__DOMAIN: {{ .Values.server.domain | quote }}
GITEA__server__ROOT_URL: {{ .Values.server.rootUrl | quote }}
GITEA__server__HTTP_PORT: "3000"
# HTTP only: git goes through the Ingress. Both keys are explicit because the rootless image's app.ini template
# turns the built-in SSH server on by default; DISABLE_SSH also hides SSH clone URLs in the UI.
GITEA__server__DISABLE_SSH: "true"
GITEA__server__START_SSH_SERVER: "false"
GITEA__server__LFS_START_SERVER: "true"
GITEA__database__DB_TYPE: "sqlite3"
# No web installer: otherwise the first visitor configures the instance and becomes admin.
GITEA__security__INSTALL_LOCK: "true"
GITEA__service__DISABLE_REGISTRATION: "true"
GITEA__service__SHOW_REGISTRATION_BUTTON: "false"
GITEA__service__REQUIRE_SIGNIN_VIEW: "true"
GITEA__openid__ENABLE_OPENID_SIGNIN: "false"
GITEA__openid__ENABLE_OPENID_SIGNUP: "false"
GITEA__repository__DEFAULT_PRIVATE: "private"
# Smaller attack surface: no CI runners, no outbound mail.
GITEA__actions__ENABLED: "false"
GITEA__mailer__ENABLED: "false"
# Keep it under /var/lib/gitea so it is on the data volume.
GITEA__lfs__PATH: "/var/lib/gitea/data/lfs"
{{- end -}}

{{/*
Render-time guards. Included from the Deployment, so every render (including --show-only) runs them.
*/}}
{{- define "gitea.validate" -}}
{{- $tag := toString .Values.image.tag -}}
{{- if or (empty .Values.image.tag) (eq $tag "latest") -}}
{{- fail "image.tag must pin a version (e.g. 1.24.5-rootless), not be empty or latest: Gitea migrates the DB on start and cannot downgrade" -}}
{{- end -}}
{{- $domain := required "server.domain is required" .Values.server.domain -}}
{{- $rootUrl := required "server.rootUrl is required" .Values.server.rootUrl -}}
{{- if not (hasSuffix "/" $rootUrl) -}}
{{- fail (printf "server.rootUrl must end in /: %s" $rootUrl) -}}
{{- end -}}
{{- $rootHost := get (urlParse $rootUrl) "hostname" -}}
{{- if ne $rootHost $domain -}}
{{- fail (printf "server.rootUrl host %q must equal server.domain %q" $rootHost $domain) -}}
{{- end -}}
{{- /* Values removed in chart 0.2.0. The defaults no longer contain them, so a key here comes from a site file. */ -}}
{{- $removed := list -}}
{{- if hasKey .Values.service "ssh" -}}
{{- $removed = append $removed "service.ssh" -}}
{{- end -}}
{{- if hasKey .Values.server "sshDomain" -}}
{{- $removed = append $removed "server.sshDomain" -}}
{{- end -}}
{{- if ne (default "ClusterIP" .Values.service.http.type) "ClusterIP" -}}
{{- $removed = append $removed "service.http.type" -}}
{{- end -}}
{{- if $removed -}}
{{- fail (printf "%s: SSH was removed and the Service is ClusterIP only (chart 0.2.0); delete it from your values (README, \"Migration\")" (join ", " $removed)) -}}
{{- end -}}
{{- if empty .Values.secrets.existingSecret -}}
{{- fail "secrets.existingSecret must name the Secret created out of band (README, Install); the chart never creates it" -}}
{{- end -}}
{{- /* Keys extraSettings must not set, upper-cased: the managed settings and the secrets (plain and _URI). */ -}}
{{- $reserved := list -}}
{{- range $k, $_ := include "gitea.managedEnv" . | fromYaml -}}
{{- $reserved = append $reserved (upper $k) -}}
{{- end -}}
{{- range $k := list "GITEA__security__SECRET_KEY" "GITEA__security__INTERNAL_TOKEN" "GITEA__oauth2__JWT_SECRET" "GITEA__server__LFS_JWT_SECRET" -}}
{{- $reserved = concat $reserved (list (upper $k) (printf "%s_URI" (upper $k))) -}}
{{- end -}}
{{- range $k, $_ := .Values.extraSettings -}}
{{- /* environment-to-ini also reads <KEY>__FILE, so compare without that suffix. */ -}}
{{- if has (upper $k | trimSuffix "__FILE") $reserved -}}
{{- fail (printf "extraSettings.%s: the chart manages this setting (lockdown, ports, SSH, paths or secret wiring); it cannot be overridden" $k) -}}
{{- end -}}
{{- end -}}
{{- end -}}
