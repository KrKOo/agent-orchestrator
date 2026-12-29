import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MODEL_GUIDANCE_MAX } from "@orch/protocol";
import { loadServerConfig, parseServerConfig } from "../src/config";

let root: string;
let n = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "server-config-"));
});

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(raw: unknown): string {
  const path = join(root, `orch-${n++}.json`);
  writeFileSync(path, JSON.stringify(raw));
  return path;
}

const SECRET = "s".repeat(32);
const appConfig = (github: Record<string, unknown> = {}, auth: Record<string, unknown> = {}) => ({
  auth: { mode: "github", allowedLogins: ["octocat"], ...auth },
  github: { kind: "app", appId: 1, privateKeyPath: "app.pem", clientId: "cid", ...github },
});

describe("loadServerConfig secret env", () => {
  test("fills the app's secrets and the session secret", () => {
    const config = loadServerConfig(write(appConfig()), {
      ORCH_SESSION_SECRET: SECRET,
      ORCH_GITHUB_CLIENT_SECRET: "client-secret",
      ORCH_GITHUB_WEBHOOK_SECRET: "webhook-secret",
    });
    expect(config.auth).toEqual({ mode: "github", allowedLogins: ["octocat"], sessionSecret: SECRET });
    expect(config.github).toMatchObject({ kind: "app", clientSecret: "client-secret", webhookSecret: "webhook-secret", privateKeyPath: join(root, "app.pem") });
  });

  test("fills a pat token", () => {
    const config = loadServerConfig(write({ github: { kind: "pat" } }), { ORCH_GITHUB_TOKEN: "ghp_x" });
    expect(config.github).toMatchObject({ kind: "pat", token: "ghp_x" });
  });

  test("an env value wins over the file; an empty one does not", () => {
    const path = write(appConfig({ clientSecret: "file-client", webhookSecret: "file-hook" }, { sessionSecret: "f".repeat(32) }));
    const config = loadServerConfig(path, { ORCH_GITHUB_CLIENT_SECRET: "env-client", ORCH_GITHUB_WEBHOOK_SECRET: "", ORCH_SESSION_SECRET: SECRET });
    expect(config.github).toMatchObject({ clientSecret: "env-client", webhookSecret: "file-hook" });
    expect(config.auth).toMatchObject({ sessionSecret: SECRET });
  });

  test("variables for branches the file does not select are ignored", () => {
    const config = loadServerConfig(write({ auth: { mode: "none" }, github: { kind: "pat", token: "file" } }), {
      ORCH_SESSION_SECRET: SECRET,
      ORCH_GITHUB_CLIENT_SECRET: "client-secret",
      ORCH_GITHUB_WEBHOOK_SECRET: "webhook-secret",
    });
    expect(config.auth).toEqual({ mode: "none" });
    expect(config.github).toEqual({ kind: "pat", token: "file", apiBaseUrl: "https://api.github.com", webBaseUrl: "https://github.com", maxConcurrentPerRepo: 2 });
  });

  test("a short ORCH_SESSION_SECRET still fails validation", () => {
    const path = write(appConfig({ clientSecret: "c", webhookSecret: "w" }));
    expect(() => loadServerConfig(path, { ORCH_SESSION_SECRET: "short" })).toThrow("sessionSecret must be at least 32 characters");
  });

  test("a missing file with secret env vars gives the defaults", () => {
    const config = loadServerConfig(join(root, "missing.json"), { ORCH_SESSION_SECRET: SECRET, ORCH_GITHUB_TOKEN: "ghp_x" });
    expect(config.auth).toEqual({ mode: "none" });
    expect(config.github).toBeNull();
    expect(config.port).toBe(7800);
  });

  test("fills password auth's secrets and a matrix block's token", () => {
    const matrix = { homeserverUrl: "https://hs.test", allowedUsers: ["@me:hs.test"] };
    const config = loadServerConfig(write({ auth: { mode: "password", username: "admin" }, matrix }), {
      ORCH_SESSION_SECRET: SECRET,
      ORCH_AUTH_PASSWORD: "p".repeat(12),
      ORCH_MATRIX_ACCESS_TOKEN: "syt_x",
    });
    expect(config.auth).toEqual({ mode: "password", username: "admin", password: "p".repeat(12), sessionSecret: SECRET });
    expect(config.matrix).toMatchObject({ ...matrix, accessToken: "syt_x" });
  });
});

const PASSWORD_AUTH = { mode: "password", username: "admin", password: "p".repeat(12), sessionSecret: "s".repeat(32) } as const;

describe("password auth config", () => {
  test("parses without a github block", () => {
    const cfg = parseServerConfig({ auth: PASSWORD_AUTH }, "/");
    expect(cfg.auth).toEqual(PASSWORD_AUTH);
    expect(cfg.github).toBeNull();
  });

  test("rejects an empty username, a short password and a short sessionSecret", () => {
    expect(() => parseServerConfig({ auth: { ...PASSWORD_AUTH, username: "" } }, "/")).toThrow(/auth\.username/);
    expect(() => parseServerConfig({ auth: { ...PASSWORD_AUTH, password: "p".repeat(11) } }, "/")).toThrow(
      /auth\.password: password must be at least 12 characters/,
    );
    expect(() => parseServerConfig({ auth: { ...PASSWORD_AUTH, sessionSecret: "s".repeat(31) } }, "/")).toThrow(
      /auth\.sessionSecret: sessionSecret must be at least 32 characters/,
    );
  });
});

const MATRIX = { homeserverUrl: "https://matrix.example.org/", accessToken: "secret-token", allowedUsers: ["@me:example.org"] };

describe("matrix config", () => {
  test("defaults to null", () => {
    expect(parseServerConfig({}, "/").matrix).toBeNull();
  });

  test("trims the homeserver URL and defaults notifyRuns", () => {
    const cfg = parseServerConfig({ matrix: MATRIX }, "/");
    expect(cfg.matrix).toEqual({ ...MATRIX, homeserverUrl: "https://matrix.example.org", notifyRuns: false });
  });

  test("rejects an empty allowedUsers list without echoing the token", () => {
    let message = "";
    try {
      parseServerConfig({ matrix: { ...MATRIX, allowedUsers: [] } }, "/");
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    expect(message).toMatch(/matrix\.allowedUsers/);
    expect(message).not.toContain("secret-token");
  });

  test("applies task settings defaults", () => {
    const taskSettings = { repos: [{ github: "o/r", localPath: "/src/r" }], managerModels: { model: "anthropic/claude-sonnet-4-5" } };
    const cfg = parseServerConfig({ matrix: { ...MATRIX, taskSettings } }, "/");
    expect(cfg.matrix?.taskSettings).toEqual({
      ...taskSettings,
      repos: [{ host: "github", github: "o/r", localPath: "/src/r" }],
      interventions: "manager",
      merge: "auto",
      autoMergeFinal: false,
      allowNetworkModes: ["gateway_only", "allowlist"],
      maxParallelRuns: 3,
    });
  });

  test("bounds model guidance in matrix.taskSettings", () => {
    const base = { repos: [{ github: "o/r" }], managerModels: { model: "anthropic/claude-sonnet-4-5" } };
    const rules = { implementation: null, review: null, light: null, pool: null };
    const guidance = Array.from({ length: MODEL_GUIDANCE_MAX + 1 }, (_, i) => ({ model: `p/m${i}`, speed: "fast" }));
    expect(() =>
      parseServerConfig(
        { matrix: { ...MATRIX, taskSettings: { ...base, modelPolicy: { ...rules, modelGuidance: guidance } } } },
        "/",
      ),
    ).toThrow(/matrix\.taskSettings\.modelPolicy\.modelGuidance: at most 50 entries/);
  });
});

const GITEA = { url: "https://git.example.org/gitea/", org: "orch", token: "secret-token" };

describe("gitea config", () => {
  test("defaults to null; trims the URL's trailing slash and keeps its path prefix", () => {
    expect(parseServerConfig({}, "/").gitea).toBeNull();
    expect(parseServerConfig({ gitea: GITEA }, "/").gitea).toEqual({ ...GITEA, url: "https://git.example.org/gitea" });
    expect(parseServerConfig({ gitea: { ...GITEA, url: "http://gitea:3000/" } }, "/").gitea?.url).toBe("http://gitea:3000");
  });

  test("ORCH_GITEA_TOKEN fills and overrides the token, only with a gitea block", () => {
    const { token: _, ...block } = GITEA;
    expect(loadServerConfig(write({ gitea: block }), { ORCH_GITEA_TOKEN: "env-token" }).gitea?.token).toBe("env-token");
    expect(loadServerConfig(write({ gitea: GITEA }), { ORCH_GITEA_TOKEN: "env-token" }).gitea?.token).toBe("env-token");
    expect(loadServerConfig(write({}), { ORCH_GITEA_TOKEN: "env-token" }).gitea).toBeNull();
  });

  test("rejects unusable values without echoing the token", () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ url: "ssh://git.example.org" }, /gitea\.url/],
      [{ url: "git.example.org" }, /gitea\.url/],
      [{ url: "https://bot:secret-token@git.example.org" }, /gitea\.url/],
      [{ url: "https://git.example.org/?t=secret-token" }, /gitea\.url/],
      [{ url: "https://git.example.org/#secret-token" }, /gitea\.url/],
      [{ org: "a/b" }, /gitea\.org/],
      [{ org: ".." }, /gitea\.org/],
      [{ org: "" }, /gitea\.org/],
      [{ token: "" }, /gitea\.token/],
    ];
    for (const [over, path] of bad) {
      let message = "";
      try {
        parseServerConfig({ gitea: { ...GITEA, ...over } }, "/");
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      expect(message, JSON.stringify(over)).toMatch(path);
      expect(message).not.toContain("secret-token");
    }
  });
});
