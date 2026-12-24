import { describe, expect, test } from "bun:test";
import { renderSquidConf } from "../src/sandbox/egress";

const ports = { mcp: 7802, gateway: 7804 };
const DOCKER_HOST = "host.docker.internal";
const HEAD = [
  "http_port 3128",
  "acl orch_host dstdomain host.docker.internal",
  "acl orch_host_ports port 7802 7804",
  "acl web_ports port 80 443",
  "acl CONNECT method CONNECT",
];

/** Access-control part of the config (operational trailer lines excluded). */
const rules = (conf: string) => conf.split("\n").slice(0, conf.split("\n").indexOf("access_log stdio:/dev/stdout") + 1);

describe("renderSquidConf", () => {
  test("gateway_only allows only the orchestrator host ports", () => {
    const conf = renderSquidConf({ mode: "gateway_only", allow: ["example.com"] }, ports, DOCKER_HOST);
    expect(rules(conf)).toEqual([
      ...HEAD,
      "http_access allow orch_host orch_host_ports",
      "http_access deny all",
      "access_log stdio:/dev/stdout",
    ]);
  });

  test("allowlist adds the allowed domains on web ports", () => {
    const conf = renderSquidConf({ mode: "allowlist", allow: ["example.com", ".github.com"] }, ports, DOCKER_HOST);
    expect(rules(conf)).toEqual([
      ...HEAD,
      "acl allow_dst dstdomain example.com .github.com",
      "http_access allow orch_host orch_host_ports",
      "http_access allow allow_dst web_ports",
      "http_access deny all",
      "access_log stdio:/dev/stdout",
    ]);
  });

  test("allowlist with no domains omits the domain ACL", () => {
    const conf = renderSquidConf({ mode: "allowlist", allow: [] }, ports, DOCKER_HOST);
    expect(conf).not.toContain("allow_dst");
  });

  test("open allows any host on web ports", () => {
    const conf = renderSquidConf({ mode: "open", allow: [] }, ports, DOCKER_HOST);
    expect(rules(conf)).toEqual([
      ...HEAD,
      "http_access allow orch_host orch_host_ports",
      "http_access allow web_ports",
      "http_access deny all",
      "access_log stdio:/dev/stdout",
    ]);
  });

  test("every mode caps the descriptor tables and the memory cache", () => {
    for (const mode of ["gateway_only", "allowlist", "open"] as const) {
      const lines = renderSquidConf({ mode, allow: [] }, ports, DOCKER_HOST).split("\n");
      expect(lines.filter((l) => /^(max_filedescriptors|cache_mem|cache) /.test(l)).sort()).toEqual([
        "cache deny all",
        "cache_mem 8 MB",
        "max_filedescriptors 4096",
      ]);
    }
  });

  test("rejects allow entries that are not domains", () => {
    expect(() => renderSquidConf({ mode: "allowlist", allow: ["example.com all"] }, ports, DOCKER_HOST)).toThrow("Invalid allow entry");
  });

  test("an IP orchestrator host is matched by destination address", () => {
    expect(renderSquidConf({ mode: "gateway_only", allow: [] }, ports, "10.0.0.5")).toContain("acl orch_host dst 10.0.0.5\n");
    expect(renderSquidConf({ mode: "gateway_only", allow: [] }, ports, "fd00::5")).toContain("acl orch_host dst fd00::5\n");
  });

  test("a named orchestrator host is matched by domain", () => {
    const conf = renderSquidConf({ mode: "gateway_only", allow: [] }, ports, "orch-runner.orch.svc.cluster.local");
    expect(conf).toContain("acl orch_host dstdomain orch-runner.orch.svc.cluster.local\n");
  });

  test("rejects an orchestrator host that could inject directives", () => {
    expect(() => renderSquidConf({ mode: "open", allow: [] }, ports, "x\nhttp_access allow all")).toThrow("Invalid orchestrator host");
  });
});
