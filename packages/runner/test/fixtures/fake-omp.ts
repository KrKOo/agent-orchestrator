#!/usr/bin/env bun
/**
 * Stand-in for `omp --version` / `omp auth-broker serve` / `omp auth-gateway serve`, recording argv (and, with
 * FAKE_OMP_ENV_LOG, whether the runner's server token leaked into its env) and serving health endpoints.
 */
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const log = process.env.FAKE_OMP_LOG;
if (log) appendFileSync(log, `${JSON.stringify(args)}\n`);
const envLog = process.env.FAKE_OMP_ENV_LOG;
if (envLog) appendFileSync(envLog, `${JSON.stringify({ args, runnerToken: process.env.ORCH_RUNNER_TOKEN ?? null })}\n`);

if (args[0] === "--version") {
  console.log("omp/0.0.0-fake");
  process.exit(0);
}

if (args[0] === "auth-gateway" && args[1] === "token") {
  console.log("fake-gateway-token");
  process.exit(0);
}

const bind = args.find((a) => a.startsWith("--bind="))?.slice("--bind=".length);
if (!bind) {
  console.error(`fake omp: no --bind in ${JSON.stringify(args)}`);
  process.exit(2);
}
const sep = bind.lastIndexOf(":");
const hostname = bind.slice(0, sep).replace(/^\[|\]$/g, "");
const port = Number(bind.slice(sep + 1));
const role = args[0];

const server = Bun.serve({
  hostname,
  port,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (role === "auth-broker" && path === "/v1/healthz") return new Response("ok");
    if (role === "auth-gateway" && path === "/healthz") return new Response("ok");
    if (role === "auth-gateway" && path === "/v1/models") {
      return Response.json({ data: [{ id: "fake/model", display_name: "Fake Model" }] });
    }
    return new Response("not found", { status: 404 });
  },
});

process.on("SIGTERM", () => {
  server.stop(true);
  process.exit(0);
});
await new Promise(() => {});