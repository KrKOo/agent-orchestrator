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
