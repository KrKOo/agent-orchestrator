// Pure builders for connecting an MCP client to this server. `token` null: auth mode `none`, no header needed.

/** URL of the MCP endpoint, derived from the page origin (the UI is served by the server). */
export function mcpEndpoint(origin: string): string {
  return `${origin}/mcp`;
}

export function claudeCodeCommand(url: string, token: string | null): string {
  const header = token === null ? "" : ` --header "Authorization: Bearer ${token}"`;
  return `claude mcp add --transport http orchestrator ${url}${header}`;
}

/** The `mcpServers` JSON most MCP clients read. */
export function mcpJsonConfig(url: string, token: string | null): string {
  const headers = token === null ? {} : { headers: { Authorization: `Bearer ${token}` } };
  return JSON.stringify({ mcpServers: { orchestrator: { type: "http", url, ...headers } } }, null, 2);
}
