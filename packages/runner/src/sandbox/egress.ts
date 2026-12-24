import { isIP } from "node:net";
import { DOMAIN_RE, type NetworkPolicy } from "@orch/protocol";

/**
 * Squid config for a run's egress proxy: the only route out of the sandbox's network. `host` is where the runner's
 * MCP and gateway ports are reached (`SandboxProvider.sandboxHost`): an IP literal or a DNS name.
 */
export function renderSquidConf(policy: NetworkPolicy, ports: { mcp: number; gateway: number }, host: string): string {
  for (const domain of policy.allow) {
    if (!DOMAIN_RE.test(domain)) throw new Error(`Invalid allow entry: ${domain}`);
  }
  // The host lands in an acl line: anything but an IP or a host name could inject squid directives.
  if (!isIP(host) && !/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(host)) throw new Error(`Invalid orchestrator host: ${host}`);
  const lines = [
    "http_port 3128",
    isIP(host) ? `acl orch_host dst ${host}` : `acl orch_host dstdomain ${host}`,
    `acl orch_host_ports port ${ports.mcp} ${ports.gateway}`,
    "acl web_ports port 80 443",
    "acl CONNECT method CONNECT",
  ];
  if (policy.mode === "allowlist" && policy.allow.length > 0) lines.push(`acl allow_dst dstdomain ${policy.allow.join(" ")}`);
  lines.push("http_access allow orch_host orch_host_ports");
  if (policy.mode === "allowlist" && policy.allow.length > 0) lines.push("http_access allow allow_dst web_ports");
  if (policy.mode === "open") lines.push("http_access allow web_ports");
  lines.push(
    "http_access deny all",
    "access_log stdio:/dev/stdout",
    // Operational settings for a single-purpose, cache-less container.
    "cache_log /dev/stderr",
    "cache deny all",
    // Nothing is cached, so memory is only needed for objects in transit (the default is 256 MB).
    "cache_mem 8 MB",
    // Squid sizes its descriptor tables by the open-file limit, which container runtimes may set to 2^30: that would
    // exhaust the egress pod's memory at startup. A tunnel takes two descriptors, so this is ample for one run.
    "max_filedescriptors 4096",
    "pid_filename none",
    "shutdown_lifetime 0 seconds",
  );
  return `${lines.join("\n")}\n`;
}
