import { describe, expect, test } from "bun:test";
import { parseServerConfig } from "../src/config";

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
      interventions: "manager",
      merge: "auto",
      autoMergeFinal: false,
      allowNetworkModes: ["gateway_only", "allowlist"],
      maxParallelRuns: 3,
    });
  });
});
