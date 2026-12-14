import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig } from "../src/config";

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
});
