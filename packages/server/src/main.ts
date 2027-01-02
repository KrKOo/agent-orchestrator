import { join } from "node:path";
import { parseArgs } from "node:util";
import { sql } from "drizzle-orm";
import { websocket } from "hono/bun";
import { registerRunner } from "./runner-ops";
import { createApp, createDeps } from "./app";
import { JSON_BODY_MAX_BYTES } from "./api/util";
import { loadServerConfig, type ServerConfig } from "./config";
import { createDb, schema } from "./db";

/** How long a shutdown waits for running repository copies to remove their temp dirs. */
const COPY_CLEANUP_MS = 5_000;

const USAGE = `Usage:
  bun packages/server/src/main.ts [serve]
  bun packages/server/src/main.ts runner-token create --name <name> [--labels a,b] [--owner <login>]

Config: ORCH_SERVER_CONFIG (default ./orch.server.json)`;

async function serve(config: ServerConfig): Promise<void> {
  const deps = createDeps(config);
  const { theme } = config.ui;
  if (theme !== null && deps.themes.resolve(theme) === null) {
    throw new Error(`Invalid server config: ui.theme "${theme}" has no ${theme}.css in ${deps.themes.dirs.join(" or ")}`);
  }
  const app = createApp(deps);
  // Before the port opens: an upload must not reach a storage that does not exist yet, and a storage that cannot be
  // prepared (no directory, no permission) stops the server before it accepts a single request.
  await deps.attachments.init();
  // Bun.serve throws a descriptive error when the port is taken.
  // Its request limit covers one upload (`attachments.maxFileBytes`, which the upload route enforces itself), but never
  // drops below Bun's default: a small file limit must not shrink the bodies of every other route (a task message, a
  // webhook, an MCP request). Every other route bounds its body at that default in `readJson`.
  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: Math.max(JSON_BODY_MAX_BYTES, config.attachments.maxFileBytes + 1),
    fetch: app.fetch,
    websocket,
  });
  deps.scheduler.start();
  deps.scheduler.kick();
  deps.attachments.start();
  deps.copies.resume();
  void deps.matrix?.start();
  console.log(
    `[server] listening on http://${config.host}:${server.port} (public ${config.publicUrl}, data ${config.dataDir}, auth ${config.auth.mode})`,
  );
  const shutdown = async (): Promise<void> => {
    deps.scheduler.stop();
    deps.attachments.stop();
    deps.matrix?.stop();
    void server.stop(true);
    // What is left after that (a large clone) goes at the next start.
    await Promise.race([deps.copies.stop(), Bun.sleep(COPY_CLEANUP_MS)]);
    deps.db.$client.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function createRunnerToken(config: ServerConfig, argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: { name: { type: "string" }, labels: { type: "string" }, owner: { type: "string" } },
    strict: true,
  });
  if (!values.name) {
    console.error(USAGE);
    process.exit(2);
  }
  const labels = (values.labels ?? "")
    .split(",")
    .map((l) => l.trim())
    .filter(Boolean);
  const db = createDb(join(config.dataDir, "orch.sqlite"));
  let ownerUserId: string | null = null;
  if (values.owner) {
    const owner = db
      .select()
      .from(schema.users)
      .where(sql`lower(${schema.users.login}) = lower(${values.owner})`)
      .get();
    if (!owner) {
      console.error(`Unknown user "${values.owner}": they must log in to the web UI once before owning a runner.`);
      db.$client.close();
      process.exit(1);
    }
    ownerUserId = owner.id;
  }
  const { runnerId, token } = registerRunner(db, { name: values.name, labels, ownerUserId });
  db.$client.close();
  console.error(`Runner "${values.name}" registered. The token is shown only once; put both values in runner.json.`);
  console.log(`runnerId=${runnerId}`);
  console.log(`token=${token}`);
}

const [cmd = "serve", ...rest] = process.argv.slice(2);
const config = loadServerConfig();
if (cmd === "serve") void serve(config);
else if (cmd === "runner-token" && rest[0] === "create") createRunnerToken(config, rest.slice(1));
else {
  console.error(USAGE);
  process.exit(2);
}
