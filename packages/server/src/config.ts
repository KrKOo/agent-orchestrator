import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { TaskSettings } from "@orch/protocol";
import { z } from "zod";

const AuthConfig = z.discriminatedUnion("mode", [
  z.object({ mode: z.literal("none") }),
  z.object({
    mode: z.literal("github"),
    /** GitHub logins allowed to sign in (compared case-insensitively). */
    allowedLogins: z.array(z.string().min(1)).min(1, "list at least one login"),
    /** HMAC-SHA256 key for the `orch_session` cookie. */
    sessionSecret: z.string().min(32, "sessionSecret must be at least 32 characters"),
  }),
  z.object({
    mode: z.literal("password"),
    /** The single login; renaming it ends existing sessions. */
    username: z.string().min(1),
    /** Plaintext in the config file: protect the file like the other secrets. */
    password: z.string().min(12, "password must be at least 12 characters"),
    /** HMAC-SHA256 key for the `orch_session` cookie; rotate it to end existing sessions. */
    sessionSecret: z.string().min(32, "sessionSecret must be at least 32 characters"),
  }),
]);

const trimSlash = (u: string): string => u.replace(/\/+$/, "");

/** Shared by every credential kind; the base URLs exist so tests and smokes can point at a fake GitHub. */
const GitHubCommon = {
  apiBaseUrl: z.url().default("https://api.github.com").transform(trimSlash),
  webBaseUrl: z.url().default("https://github.com").transform(trimSlash),
  /** At most this many non-terminal pull request runs (webhook or manual) per repo are assigned at once. */
  maxConcurrentPerRepo: z.number().int().min(1).default(2),
};

const GitHubConfig = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("pat"), token: z.string().min(1), ...GitHubCommon }),
  z.object({
    kind: z.literal("app"),
    appId: z.number().int().positive(),
    /** PEM private key of the App; relative paths resolve against the config file's directory. */
    privateKeyPath: z.string().min(1),
    /** The App's user-authorization (OAuth) client credentials, used for login. */
    clientId: z.string().min(1),
    clientSecret: z.string().min(1),
    webhookSecret: z.string().min(1),
    ...GitHubCommon,
  }),
]);

/** Theme names double as file names (`<name>.css`): no `/` or `.`, so a name cannot leave the theme directories. */
export const THEME_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const UiConfig = z.object({
  /** Default theme for browsers without an `orch_theme` cookie; null = built-in styles (follow the OS). */
  theme: z.string().regex(THEME_NAME, "theme must be 1-64 letters, digits, '-' or '_'").nullable().default(null),
  /** Directory of custom `<name>.css` themes; relative paths resolve against the config file's directory. */
  themesDir: z.string().min(1).nullable().default(null),
});

/** Matrix bot that controls tasks from chat rooms. Config errors name paths only, so the token never shows up in them. */
const MatrixConfig = z.object({
  homeserverUrl: z.url().transform(trimSlash),
  /** Bot access token; never logged. */
  accessToken: z.string().min(1),
  /** Resolved via `/account/whoami` when omitted. */
  userId: z.string().min(1).optional(),
  /** Only these Matrix users may control the bot. */
  allowedUsers: z.array(z.string().min(1)).min(1),
  /** Settings of tasks created from Matrix. */
  taskSettings: TaskSettings.optional(),
  notifyRuns: z.boolean().default(false),
});

/**
 * The one Gitea instance runs may use, limited to one organization. The same `url` serves the server (API), the
 * runners (clone and push) and the user's browser (pull request links), so it must resolve and be reachable from all
 * three. Config errors name paths only, so the token never shows up in them.
 */
const GiteaConfig = z.object({
  /** Base URL, a path prefix included; http(s) only. */
  url: z.url({ protocol: /^https?$/, error: "must be an http(s) URL" }).transform((value, ctx) => {
    const u = new URL(value);
    if (u.username || u.password || u.search || u.hash) {
      ctx.addIssue({ code: "custom", message: "must not contain credentials, a query or a fragment" });
      return z.NEVER;
    }
    return trimSlash(u.origin + u.pathname);
  }),
  /** Workspace repositories must belong to this organization. */
  org: z
    .string()
    .regex(/^[^/\s]+$/, "org must be a single name")
    .refine((o) => o !== "." && o !== "..", "invalid organization"),
  /** Access token of a dedicated Gitea user; never logged. */
  token: z.string().min(1),
});

/**
 * Staged task attachments (`POST /api/task-attachments`, issue #157): bytes go to `<dataDir>/attachments` and only
 * their metadata to SQLite. The per-file limit is finite so one request cannot fill the disk; the quota bounds what one
 * owner may have staged at once, transfers in flight included. A staged file the owner never used expires.
 */
const AttachmentsConfig = z.object({
  /** Most bytes of one file; the request is refused before any byte of it is stored when `Content-Length` says more. */
  maxFileBytes: z.number().int().positive().default(5 * 1024 ** 3),
  /** Most bytes one owner has staged (not yet claimed by a task) at once. */
  quotaBytes: z.number().int().positive().default(20 * 1024 ** 3),
  /**
   * Most uploads of one owner in flight at once. The byte quota does not bound an upload that announces nothing
   * (a zero-length or a slow body), and each one holds a file and a descriptor until it ends.
   */
  maxConcurrentUploads: z.number().int().positive().default(4),
  /** How long a staged file nobody claimed stays. */
  stagingTtlMs: z.number().int().positive().default(24 * 60 * 60_000),
  /** Between two sweeps for expired staged files and files without a row. */
  sweepIntervalMs: z.number().int().positive().default(10 * 60_000),
});

export const ServerConfigFile = z.object({
  bind: z
    .string()
    .regex(/^[^:]+:\d+$/, "bind must be host:port")
    .default("127.0.0.1:7800"),
  dataDir: z.string().min(1).default("./data"),
  publicUrl: z.url().default("http://127.0.0.1:7800"),
  auth: AuthConfig.default({ mode: "none" }),
  github: GitHubConfig.nullable().default(null),
  ui: UiConfig.default({ theme: null, themesDir: null }),
  matrix: MatrixConfig.nullable().default(null),
  gitea: GiteaConfig.nullable().default(null),
  // `prefault`: an absent block becomes `{}`, whose fields then take their defaults.
  attachments: AttachmentsConfig.prefault({}),
});

export type AttachmentsConfig = z.infer<typeof AttachmentsConfig>;
export type AuthConfig = z.infer<typeof AuthConfig>;
export type GitHubConfig = z.infer<typeof GitHubConfig>;
export type UiConfig = z.infer<typeof UiConfig>;
export type MatrixConfig = z.infer<typeof MatrixConfig>;
export type GiteaConfig = z.infer<typeof GiteaConfig>;

export const DEFAULT_MAX_CONCURRENT_PER_REPO = 2;

export interface ServerConfig {
  host: string;
  port: number;
  /** Absolute; relative paths in the file resolve against the config file's directory. */
  dataDir: string;
  /** Normalised origin form, no trailing slash. */
  publicUrl: string;
  auth: AuthConfig;
  /** `privateKeyPath` is absolute. */
  github: GitHubConfig | null;
  /** `themesDir` is absolute. */
  ui: UiConfig;
  matrix: MatrixConfig | null;
  /** `url` has no trailing slash. */
  gitea: GiteaConfig | null;
  attachments: AttachmentsConfig;
}

export function parseServerConfig(raw: unknown, baseDir: string): ServerConfig {
  const parsed = ServerConfigFile.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ");
    throw new Error(`Invalid server config: ${msg}`);
  }
  const cfg = parsed.data;
  if (cfg.auth.mode === "github" && cfg.github?.kind !== "app") {
    throw new Error('Invalid server config: auth.mode "github" requires github.kind "app" (its clientId/clientSecret are used for login)');
  }
  const sep = cfg.bind.lastIndexOf(":");
  return {
    host: cfg.bind.slice(0, sep),
    port: Number(cfg.bind.slice(sep + 1)),
    dataDir: resolve(baseDir, cfg.dataDir),
    publicUrl: new URL(cfg.publicUrl).origin,
    auth: cfg.auth,
    github: cfg.github?.kind === "app" ? { ...cfg.github, privateKeyPath: resolve(baseDir, cfg.github.privateKeyPath) } : cfg.github,
    ui: { theme: cfg.ui.theme, themesDir: cfg.ui.themesDir === null ? null : resolve(baseDir, cfg.ui.themesDir) },
    matrix: cfg.matrix,
    gitea: cfg.gitea,
    attachments: cfg.attachments,
  };
}

/** The slice of the raw file `applySecretEnv` looks at; everything else passes through untouched. */
const SecretTargets = z.looseObject({
  auth: z.looseObject({ mode: z.unknown() }).optional(),
  github: z.looseObject({ kind: z.unknown() }).nullable().optional(),
  matrix: z.looseObject({}).nullable().optional(),
  gitea: z.looseObject({}).nullable().optional(),
});

/**
 * Overlays secrets from the environment onto the raw config file, so a deployment can keep them out of the file
 * (e.g. Kubernetes Secrets next to a ConfigMap). Each variable fills only the branch the file selects (auth mode,
 * GitHub credential kind, a `matrix` or `gitea` block) and wins over the file; empty values are ignored. Zod validates
 * the merged result.
 */
export function applySecretEnv(raw: unknown, env: Record<string, string | undefined>): unknown {
  const parsed = SecretTargets.safeParse(raw);
  // A malformed file is left for `parseServerConfig` to report.
  if (!parsed.success) return raw;
  const out = { ...parsed.data };
  const fill = <T extends object>(obj: T, key: string, name: string): T => (env[name] ? { ...obj, [key]: env[name] } : obj);
  if (out.auth?.mode === "github" || out.auth?.mode === "password") out.auth = fill(out.auth, "sessionSecret", "ORCH_SESSION_SECRET");
  if (out.auth?.mode === "password") out.auth = fill(out.auth, "password", "ORCH_AUTH_PASSWORD");
  if (out.github?.kind === "pat") out.github = fill(out.github, "token", "ORCH_GITHUB_TOKEN");
  if (out.github?.kind === "app") {
    out.github = fill(fill(out.github, "clientSecret", "ORCH_GITHUB_CLIENT_SECRET"), "webhookSecret", "ORCH_GITHUB_WEBHOOK_SECRET");
  }
  if (out.matrix) out.matrix = fill(out.matrix, "accessToken", "ORCH_MATRIX_ACCESS_TOKEN");
  if (out.gitea) out.gitea = fill(out.gitea, "token", "ORCH_GITEA_TOKEN");
  return out;
}

/** Every variable `applySecretEnv` reads. */
export const SECRET_ENV_NAMES = [
  "ORCH_SESSION_SECRET",
  "ORCH_AUTH_PASSWORD",
  "ORCH_GITHUB_TOKEN",
  "ORCH_GITHUB_CLIENT_SECRET",
  "ORCH_GITHUB_WEBHOOK_SECRET",
  "ORCH_MATRIX_ACCESS_TOKEN",
  "ORCH_GITEA_TOKEN",
] as const;

/**
 * Reads `ORCH_SERVER_CONFIG` (default `./orch.server.json`); a missing file means all defaults. Secrets may come
 * from the environment instead (`applySecretEnv`).
 */
export function loadServerConfig(
  path = process.env.ORCH_SERVER_CONFIG ?? "./orch.server.json",
  env: Record<string, string | undefined> = process.env,
): ServerConfig {
  const abs = resolve(path);
  const raw = existsSync(abs) ? JSON.parse(readFileSync(abs, "utf8")) : {};
  return parseServerConfig(applySecretEnv(raw, env), dirname(abs));
}
