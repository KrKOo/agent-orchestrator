#!/usr/bin/env bun
// Builds the images named on the command line (default: sandbox egress):
//   sandbox → orch/sandbox-omp:latest, egress → orch/egress:latest   (every runner)
//   runner  → orch/runner:latest, server → orch/server:latest        (Kubernetes / Helm: `bun run images:k8s`)
// omp (sandbox, runner) and kubectl (runner) are pinned by sha256, checked inside the Dockerfiles.
import { join } from "node:path";

const BASE = "https://build.stencil.so";
/** ≥ 1.30 is required (deploy/kubernetes.md). */
const KUBECTL_VERSION = "v1.31.9";
const IMAGES = ["sandbox", "egress", "runner", "server"] as const;
type Image = (typeof IMAGES)[number];

const root = join(import.meta.dir, "..");

function fail(msg: string): never {
  console.error(`build-images: ${msg}`);
  process.exit(1);
}

const arch = process.arch === "arm64" ? "arm64" : process.arch === "x64" ? "x64" : fail(`Unsupported arch: ${process.arch}`);

const args = process.argv.slice(2);
for (const a of args) if (!IMAGES.includes(a as Image)) fail(`Unknown image ${JSON.stringify(a)} (expected: ${IMAGES.join(", ")})`);
const selected = new Set<Image>(args.length ? (args as Image[]) : ["sandbox", "egress"]);

interface BuildFile { name: string; url: string; sha256: string }

async function get(url: string): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch (err) {
    fail(`Failed to query ${url}: ${(err as Error).message}`);
  }
  if (!res.ok) fail(`${url} returned HTTP ${res.status}`);
  return res;
}

async function resolveOmp(): Promise<{ url: string; sha256: string; version?: string }> {
  const api = `${BASE}/api/products/omp/latest/linux-${arch}?channel=stable`;
  const body = (await (await get(api)).json()) as { build?: { version?: string; files?: BuildFile[] } };
  const want = `omp-linux-${arch}`;
  const file = body.build?.files?.find((f) => f.name === want);
  if (!file?.url || !file.sha256) fail(`No ${want} file in ${api} response`);
  return { url: BASE + file.url, sha256: file.sha256, version: body.build?.version };
}

/** The published sha256 of kubectl for this host's arch (the image is built for the host's arch). */
async function resolveKubectl(): Promise<{ version: string; sha256: string }> {
  const kubeArch = arch === "x64" ? "amd64" : "arm64";
  const url = `https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${kubeArch}/kubectl.sha256`;
  const sha256 = (await (await get(url)).text()).trim();
  if (!/^[0-9a-f]{64}$/.test(sha256)) fail(`${url} did not return a sha256`);
  return { version: KUBECTL_VERSION, sha256 };
}

async function docker(args: string[]): Promise<void> {
  console.log(`$ docker ${args.join(" ")}`);
  const proc = Bun.spawn(["docker", ...args], { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
  const code = await proc.exited;
  if (code !== 0) fail(`docker ${args[0]} exited with code ${code}`);
}

const omp = selected.has("sandbox") || selected.has("runner") ? await resolveOmp() : null;
if (omp) console.log(`omp ${omp.version ?? "?"} linux-${arch}: ${omp.url}`);
const ompArgs = omp ? ["--build-arg", `OMP_URL=${omp.url}`, "--build-arg", `OMP_SHA256=${omp.sha256}`] : [];

const built: string[] = [];
if (selected.has("sandbox")) {
  await docker(["build", ...ompArgs, "-t", "orch/sandbox-omp:latest", "docker/sandbox-omp"]);
  built.push("orch/sandbox-omp:latest");
}
if (selected.has("egress")) {
  await docker(["build", "-t", "orch/egress:latest", "docker/egress"]);
  built.push("orch/egress:latest");
}
if (selected.has("runner")) {
  const kubectl = await resolveKubectl();
  console.log(`kubectl ${kubectl.version} sha256 ${kubectl.sha256}`);
  await docker([
    "build",
    ...ompArgs,
    "--build-arg", `KUBECTL_VERSION=${kubectl.version}`,
    "--build-arg", `KUBECTL_SHA256=${kubectl.sha256}`,
    "-f", "deploy/runner.Dockerfile",
    "-t", "orch/runner:latest",
    ".",
  ]);
  built.push("orch/runner:latest");
}
if (selected.has("server")) {
  await docker(["build", "-f", "deploy/server.Dockerfile", "-t", "orch/server:latest", "."]);
  built.push("orch/server:latest");
}
console.log(`Built ${built.join(", ")}`);
