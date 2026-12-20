import { describe, expect, test } from "bun:test";
import type { RunnerConfig } from "../src/config";
import { startMcpServer } from "../src/mcp-output";
import { hostPort, hostUrl } from "../src/sandbox/files";

describe("hostPort", () => {
  test("brackets IPv6 literals only", () => {
    expect(hostPort("10.0.0.5", 7804)).toBe("10.0.0.5:7804");
    expect(hostPort("fd00::5", 7804)).toBe("[fd00::5]:7804");
    expect(hostPort("host.docker.internal", 7804)).toBe("host.docker.internal:7804");
  });
});

describe("hostUrl", () => {
  test("brackets IPv6 literals only", () => {
    expect(hostUrl("10.0.0.5", 7804)).toBe("http://10.0.0.5:7804");
    expect(hostUrl("fd00::5", 7804)).toBe("http://[fd00::5]:7804");
    expect(hostUrl("host.docker.internal", 7804)).toBe("http://host.docker.internal:7804");
  });
});
describe("startMcpServer", () => {
  test("hands sandboxes a URL on the provider's sandbox host", async () => {
    const config = { hostBind: "127.0.0.1", ports: { mcp: 7861, broker: 7862, gateway: 7863 } } as RunnerConfig;
    const mcp = await startMcpServer(config, "10.0.0.5");
    try {
      const { url } = mcp.registerRun("RUN1", { submitOutput: () => null, reportFinding: () => null });
      expect(url).toBe("http://10.0.0.5:7861/mcp/RUN1");
    } finally {
      await mcp.stop();
    }
  });
});
