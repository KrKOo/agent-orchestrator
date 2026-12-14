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
});

export type AuthConfig = z.infer<typeof AuthConfig>;
export type GitHubConfig = z.infer<typeof GitHubConfig>;
export type UiConfig = z.infer<typeof UiConfig>;
export type MatrixConfig = z.infer<typeof MatrixConfig>;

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
  };
}

/** Reads `ORCH_SERVER_CONFIG` (default `./orch.server.json`); a missing file means all defaults. */
export function loadServerConfig(path = process.env.ORCH_SERVER_CONFIG ?? "./orch.server.json"): ServerConfig {
  const abs = resolve(path);
  const raw = existsSync(abs) ? JSON.parse(readFileSync(abs, "utf8")) : {};
  return parseServerConfig(raw, dirname(abs));
}
