#!/usr/bin/env bun
// Builds the images named on the command line (default: sandbox egress):
//   sandbox → orch/sandbox-omp:latest, egress → orch/egress:latest   (every runner)
//   runner  → orch/runner:latest, server → orch/server:latest        (Kubernetes / Helm: `bun run images:k8s`)
// Options change the tags to <repository>/<name>:<tag>; the runner and flow configs must then name those images:
//   --repository <prefix>    registry/namespace, default orch
//   --name <image>=<name>    repeatable, defaults sandbox-omp, egress, runner, server
//   --tag <tag>              default latest
//   --platform <platform>    linux/amd64 or linux/arm64, default the host's arch
// e.g. bun scripts/build-images.ts runner --repository registry.example.com/team --name runner=my-runner --tag v1
// omp (sandbox, runner) and kubectl (runner) are pinned by sha256, checked inside the Dockerfiles.
import { join } from "node:path";
import { parseArgs } from "node:util";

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

/** Docker's arch names, with omp's: its release API and its file names differ on amd64. */
const ARCHES = {
  arm64: { ompApi: "linux-arm64", ompFile: "omp-linux-arm64" },
  amd64: { ompApi: "linux-x86_64", ompFile: "omp-linux-x64" },
} as const;
type Arch = keyof typeof ARCHES;

function parseCli() {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        repository: { type: "string", default: "orch" },
        name: { type: "string", multiple: true, default: [] },
        tag: { type: "string", default: "latest" },
        platform: { type: "string" },
      },
    });
  } catch (err) {
    fail((err as Error).message);
  }
}

function asImage(value: string): Image {
  const image = IMAGES.find((i) => i === value);
  return image ?? fail(`Unknown image ${JSON.stringify(value)} (expected: ${IMAGES.join(", ")})`);
}

const { values: options, positionals } = parseCli();

function resolveArch(platform: string | undefined): Arch {
  switch (platform ?? `linux/${process.arch}`) {
    case "linux/arm64": return "arm64";
    case "linux/amd64":
    case "linux/x64": return "amd64"; // x64: process.arch
    default: return fail(platform ? `Unsupported --platform ${JSON.stringify(platform)} (expected: linux/amd64, linux/arm64)` : `Unsupported arch: ${process.arch}`);
  }
}
const arch = resolveArch(options.platform);
const selected = new Set<Image>(positionals.length ? positionals.map(asImage) : ["sandbox", "egress"]);

const names: Record<Image, string> = { sandbox: "sandbox-omp", egress: "egress", runner: "runner", server: "server" };
for (const entry of options.name) {
  const eq = entry.indexOf("=");
  if (eq < 0) fail(`--name expects <image>=<name>, got ${JSON.stringify(entry)}`);
  const image = asImage(entry.slice(0, eq));
  if (!selected.has(image)) fail(`--name ${entry}: ${image} is not being built (selected: ${[...selected].join(", ")})`);
  names[image] = entry.slice(eq + 1);
}
const imageRef = (image: Image) => `${options.repository}/${names[image]}:${options.tag}`;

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
  const { ompApi, ompFile: want } = ARCHES[arch];
  const api = `${BASE}/api/products/omp/latest/${ompApi}?channel=stable`;
  const body = (await (await get(api)).json()) as { build?: { version?: string; files?: BuildFile[] } };
  const file = body.build?.files?.find((f) => f.name === want);
  if (!file?.url || !file.sha256) fail(`No ${want} file in ${api} response`);
  return { url: BASE + file.url, sha256: file.sha256, version: body.build?.version };
}

/** The published sha256 of kubectl for the image's arch. */
async function resolveKubectl(): Promise<{ version: string; sha256: string }> {
  const url = `https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/${arch}/kubectl.sha256`;
  const sha256 = (await (await get(url)).text()).trim();
  if (!/^[0-9a-f]{64}$/.test(sha256)) fail(`${url} did not return a sha256`);
  return { version: KUBECTL_VERSION, sha256 };
}

async function dockerBuild(buildArgs: string[]): Promise<void> {
  const args = ["build", "--platform", `linux/${arch}`, ...buildArgs];
  console.log(`$ docker ${args.join(" ")}`);
  const proc = Bun.spawn(["docker", ...args], { cwd: root, stdio: ["inherit", "inherit", "inherit"] });
  const code = await proc.exited;
  if (code !== 0) fail(`docker build exited with code ${code}`);
}

const omp = selected.has("sandbox") || selected.has("runner") ? await resolveOmp() : null;
if (omp) console.log(`omp ${omp.version ?? "?"} linux-${arch}: ${omp.url}`);
const ompArgs = omp ? ["--build-arg", `OMP_URL=${omp.url}`, "--build-arg", `OMP_SHA256=${omp.sha256}`] : [];

const built: string[] = [];
if (selected.has("sandbox")) {
  await dockerBuild([...ompArgs, "-t", imageRef("sandbox"), "docker/sandbox-omp"]);
  built.push(imageRef("sandbox"));
}
if (selected.has("egress")) {
  await dockerBuild(["-t", imageRef("egress"), "docker/egress"]);
  built.push(imageRef("egress"));
}
if (selected.has("runner")) {
  const kubectl = await resolveKubectl();
  console.log(`kubectl ${kubectl.version} sha256 ${kubectl.sha256}`);
  await dockerBuild([
    ...ompArgs,
    "--build-arg", `KUBECTL_VERSION=${kubectl.version}`,
    "--build-arg", `KUBECTL_SHA256=${kubectl.sha256}`,
    "-f", "deploy/runner.Dockerfile",
    "-t", imageRef("runner"),
    ".",
  ]);
  built.push(imageRef("runner"));
}
if (selected.has("server")) {
  await dockerBuild(["-f", "deploy/server.Dockerfile", "-t", imageRef("server"), "."]);
  built.push(imageRef("server"));
}
console.log(`Built ${built.join(", ")}`);
