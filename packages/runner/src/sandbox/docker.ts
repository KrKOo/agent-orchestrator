import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { RunnerConfig } from "../config";
import { renderSquidConf } from "./egress";
import { HOME_HINT, isSandboxReady, waitFor, writeConfigFiles } from "./files";
import {
  type CreateSandbox,
  type Sandbox,
  type SandboxFile,
  SandboxLeftError,
  type SandboxProcess,
  type SandboxProvider,
  sinkToWritable,
  sortMountsByDepth,
} from "./types";

export const EGRESS_IMAGE = "orch/egress:latest";
const READY_TIMEOUT_MS = 20_000;

interface DockerResult {
  code: number;
  stdout: string;
  stderr: string;
}

async function docker(args: string[], env?: Record<string, string>): Promise<DockerResult> {
  const proc = Bun.spawn(["docker", ...args], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

async function dockerOk(args: string[], env?: Record<string, string>): Promise<string> {
  const res = await docker(args, env);
  if (res.code !== 0) throw new Error(`docker ${args[0]} failed (${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
  return res.stdout.trim();
}

/** `docker rm -f`; the error, or null when none of the containers is left. It prints one line per container it failed on. */
async function removeContainers(names: string[]): Promise<string | null> {
  const { code, stderr } = await docker(["rm", "-f", ...names]);
  const lines = stderr.split("\n").filter((l) => l.trim() !== "");
  if (code === 0 || (lines.length > 0 && lines.every((l) => /No such container/i.test(l)))) return null;
  return stderr.trim() || `exit code ${code}`;
}

function assertMountPath(p: string): void {
  // `--mount` is CSV; commas and quotes would let a path inject mount options.
  if (/[,"\n]/.test(p) || !p.startsWith("/")) throw new Error(`Unsupported mount path: ${p}`);
}

export class DockerSandboxProvider implements SandboxProvider {
  readonly id = "docker" as const;
  /** Mapped to the docker host (`--add-host host-gateway`) in the egress container. */
  readonly sandboxHost = "host.docker.internal";

  constructor(private readonly config: RunnerConfig) {}

  /** Removes containers, networks and home volumes left behind by a previous runner process. */
  async reap(): Promise<boolean> {
    const label = `label=orch.runner=${this.config.runnerId}`;
    let gone = false;
    try {
      const containers = await docker(["ps", "-aq", "--filter", label]);
      if (containers.code !== 0) {
        console.warn(`[main] docker unavailable, skipping cleanup: ${containers.stderr.trim()}`);
        return false;
      }
      const ids = containers.stdout.split("\n").filter(Boolean);
      if (ids.length) {
        console.log(`[main] removing ${ids.length} leftover container(s)`);
        const error = await removeContainers(ids);
        if (error !== null) console.warn(`[main] docker rm failed: ${error}`);
        gone = error === null;
      } else {
        gone = true;
      }
      const networks = await docker(["network", "ls", "-q", "--filter", label]);
      const netIds = networks.stdout.split("\n").filter(Boolean);
      if (netIds.length) {
        console.log(`[main] removing ${netIds.length} leftover network(s)`);
        await docker(["network", "rm", ...netIds]);
      }
      // Volumes last: they cannot be removed while a container still uses them.
      const volumes = await docker(["volume", "ls", "-q", "--filter", label]);
      const volNames = volumes.stdout.split("\n").filter(Boolean);
      if (volNames.length) {
        console.log(`[main] removing ${volNames.length} leftover volume(s)`);
        await docker(["volume", "rm", ...volNames]);
      }
    } catch (err) {
      console.warn(`[main] docker unavailable, skipping cleanup: ${(err as Error).message}`);
    }
    return gone;
  }

  async create(spec: CreateSandbox): Promise<Sandbox> {
    const { runId } = spec;
    // `home` is a per-run named volume rather than tmpfs: tmpfs pages count against `--memory`, so toolchains the
    // agent installs into $HOME would eat the run's RAM. It lives exactly as long as the sandbox (`destroy()`, and
    // the startup reaper finds leftovers by label).
    const names = {
      net: `orch-net-${runId}`,
      egress: `orch-egress-${runId}`,
      run: `orch-run-${runId}`,
      home: `orch-home-${runId}`,
    };
    const labels = ["--label", `orch.runner=${this.config.runnerId}`, "--label", `orch.run=${runId}`];
    const runDir = join(this.config.dataDir, "runs", runId);
    const configDir = join(runDir, "config");
    const sandbox = new DockerSandbox(names, configDir);
    try {
      await dockerOk(["network", "create", "--internal", ...labels, names.net]);
      await dockerOk(["volume", "create", ...labels, names.home]);

      // Egress proxy: default bridge for the way out, plus the run's internal network.
      await mkdir(runDir, { recursive: true });
      const squidConf = join(runDir, "squid.conf");
      await writeFile(squidConf, renderSquidConf(spec.network, this.config.ports, this.sandboxHost));
      await chmod(squidConf, 0o644);
      await dockerOk([
        "run", "-d", "--name", names.egress, ...labels,
        "--add-host", `${this.sandboxHost}:host-gateway`,
        // host-gateway also maps to an IPv6 address (Docker Desktop) that squid prefers and that cannot reach
        // services bound to 127.0.0.1; IPv4-only egress keeps squid on the IPv4 route.
        "--sysctl", "net.ipv6.conf.all.disable_ipv6=1",
        "--mount", `type=bind,source=${squidConf},target=/etc/squid/orch.conf,readonly`,
        EGRESS_IMAGE,
      ]);
      await dockerOk(["network", "connect", names.net, names.egress]);

      await writeConfigFiles(configDir, spec.files);

      const mountArgs: string[] = [];
      for (const m of sortMountsByDepth(spec.mounts)) {
        assertMountPath(m.hostPath);
        assertMountPath(m.containerPath);
        mountArgs.push("--mount", `type=bind,source=${m.hostPath},target=${m.containerPath}${m.readonly ? ",readonly" : ""}`);
      }
      const proxy = `http://${names.egress}:3128`;
      // Values travel via the docker CLI's environment (`-e NAME`), keeping secrets out of argv.
      const env: Record<string, string> = {
        ...spec.env,
        HTTP_PROXY: proxy,
        HTTPS_PROXY: proxy,
        http_proxy: proxy,
        https_proxy: proxy,
        NO_PROXY: "",
        no_proxy: "",
      };
      const uid = process.getuid?.() ?? 1000;
      const gid = process.getgid?.() ?? 1000;
      await dockerOk(
        [
          "run", "-d", "--name", names.run, ...labels,
          "--network", names.net,
          "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "1024",
          "--cpus", String(spec.cpus), "--memory", `${spec.memoryMb}m`,
          ...(this.config.dockerRuntime ? ["--runtime", this.config.dockerRuntime] : []),
          "--user", `${uid}:${gid}`,
          "-e", "HOME=/home/agent",
          // A fresh named volume copies the image's /home/agent (mode 1777), so any host uid can write to it.
          "--mount", `type=volume,source=${names.home},target=/home/agent`,
          "--tmpfs", "/tmp:rw,exec,size=2g,mode=1777",
          "--mount", `type=bind,source=${configDir},target=/orch/config,readonly`,
          ...mountArgs,
          ...Object.keys(env).flatMap((k) => ["-e", k]),
          spec.image,
          "sleep", "infinity",
        ],
        env,
      );

      await waitFor(
        `egress proxy ${names.egress}`,
        async () => {
          const logs = await docker(["logs", names.egress]);
          if (/FATAL|Bungled/.test(logs.stderr)) throw new Error(`Egress proxy failed: ${logs.stderr.trim().slice(-500)}`);
          return logs.stderr.includes("Accepting HTTP Socket connections");
        },
        READY_TIMEOUT_MS,
      );
      // The image entrypoint prepares $HOME, then execs the CMD under tini; wait until PID 1 is tini running `sleep`
      // (or `sleep` itself in images without tini). A container that exits instead fails the run right away, with the
      // entrypoint's output.
      await waitFor(
        `sandbox ${names.run}`,
        async () => {
          const res = await docker(["exec", names.run, "cat", "/proc/1/cmdline"]);
          if (res.code === 0) return isSandboxReady(res.stdout);
          const state = await docker(["inspect", "-f", "{{.State.Status}} {{.State.ExitCode}}", names.run]);
          const [status, exitCode] = state.stdout.trim().split(" ");
          if (status !== "exited" && status !== "dead") return false;
          const logs = await docker(["logs", "--tail", "20", names.run]);
          const output = `${logs.stdout}${logs.stderr}`.trim();
          // The home volume copies the image's /home/agent; without one it is root-owned and the host uid can't write.
          throw new Error(`Sandbox exited with code ${exitCode} before it was ready${output ? `: ${output.slice(-1000)}` : ""}. ${HOME_HINT}`);
        },
        READY_TIMEOUT_MS,
      );
      return sandbox;
    } catch (err) {
      throw (await sandbox.destroy()) ? err : new SandboxLeftError(err);
    }
  }
}

class DockerSandbox implements Sandbox {
  private destroyed: Promise<boolean> | null = null;

  constructor(
    private readonly names: { net: string; egress: string; run: string; home: string },
    private readonly configDir: string,
  ) {}

  exec(argv: string[], cwd: string): SandboxProcess {
    const proc = Bun.spawn(["docker", "exec", "-i", "-w", cwd, this.names.run, ...argv], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    return {
      stdin: sinkToWritable(proc.stdin),
      stdout: proc.stdout,
      stderr: proc.stderr,
      exited: proc.exited,
      kill: () => proc.kill(),
    };
  }

  writeFiles(files: SandboxFile[]): Promise<void> {
    return writeConfigFiles(this.configDir, files);
  }

  destroy(): Promise<boolean> {
    this.destroyed ??= (async () => {
      let gone = false;
      // `docker` throws when the CLI cannot be started (EMFILE, ENOMEM). Each step fails on its own: only the first one
      // tells whether something still runs, and a rejection would hide that from the callers.
      try {
        const error = await removeContainers([this.names.run, this.names.egress]);
        if (error !== null) console.error(`[sandbox] docker rm failed: ${error}`);
        gone = error === null;
      } catch (err) {
        console.error(`[sandbox] docker rm failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      try {
        const net = await docker(["network", "rm", this.names.net]);
        if (net.code !== 0 && !/No such network|not found/i.test(net.stderr)) {
          console.error(`[sandbox] docker network rm failed: ${net.stderr.trim()}`);
        }
      } catch (err) {
        console.error(`[sandbox] docker network rm failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      // After `rm -f`: a volume still attached to a container cannot be removed.
      try {
        const vol = await docker(["volume", "rm", this.names.home]);
        if (vol.code !== 0 && !/no such volume/i.test(vol.stderr)) {
          console.error(`[sandbox] docker volume rm failed: ${vol.stderr.trim()}`);
        }
      } catch (err) {
        console.error(`[sandbox] docker volume rm failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return gone;
    })();
    return this.destroyed;
  }
}
