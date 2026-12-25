import { describe, expect, test } from "bun:test";
import { claudeCodeCommand, mcpEndpoint, mcpJsonConfig } from "../src/mcpSnippets";

const URL = mcpEndpoint("https://orch.example.com");
const TOKEN = "orch_mcp_abc-DEF_123";

test("the endpoint is /mcp on the page origin", () => {
  expect(URL).toBe("https://orch.example.com/mcp");
  expect(mcpEndpoint("http://127.0.0.1:7800")).toBe("http://127.0.0.1:7800/mcp");
});

describe("with a token", () => {
  test("Claude Code command", () => {
    expect(claudeCodeCommand(URL, TOKEN)).toBe(
      `claude mcp add --transport http orchestrator https://orch.example.com/mcp --header "Authorization: Bearer ${TOKEN}"`,
    );
  });

  test("JSON config", () => {
    expect(JSON.parse(mcpJsonConfig(URL, TOKEN))).toEqual({
      mcpServers: { orchestrator: { type: "http", url: URL, headers: { Authorization: `Bearer ${TOKEN}` } } },
    });
  });
});

test("without a token (auth mode none) neither snippet has a header", () => {
  expect(claudeCodeCommand(URL, null)).toBe("claude mcp add --transport http orchestrator https://orch.example.com/mcp");
  expect(JSON.parse(mcpJsonConfig(URL, null))).toEqual({ mcpServers: { orchestrator: { type: "http", url: URL } } });
});
