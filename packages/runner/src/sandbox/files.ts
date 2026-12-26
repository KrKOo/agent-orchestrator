import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join, normalize } from "node:path";
import type { Sandbox, SandboxFile, SandboxProcess } from "./types";

/** Appended to "sandbox exited before it was ready" errors: the usual cause is an image without a writable home. */
export const HOME_HINT =
  "If $HOME was not writable: the image needs a /home/agent writable by any uid; rebuild " +
  "orch/sandbox-omp (`bun run images`) or build custom images FROM it.";

/**
 * Writes `files` under `configDir` (the sandbox's `/orch/config`). Each file goes to a temp name beside its target
 * and is renamed over it: the dir is bind-mounted, so a process in the sandbox opening the file mid-update reads
 * either version, never a truncated one.
 */
export async function writeConfigFiles(configDir: string, files: SandboxFile[]): Promise<void> {
  await mkdir(configDir, { recursive: true });
  for (const file of files) {
    const target = normalize(join(configDir, file.path));
    if (!target.startsWith(`${configDir}/`)) throw new Error(`Sandbox file escapes config dir: ${file.path}`);
    await mkdir(dirname(target), { recursive: true });
    const tmp = `${target}.${process.pid}.${crypto.randomUUID()}.tmp`;
    await writeFile(tmp, file.content);
    await chmod(tmp, 0o644);
    await rename(tmp, target);
  }
}

export class WaitTimeoutError extends Error {}

/** Polls `check` until it returns true; throws `WaitTimeoutError` once `timeoutMs` elapses. */
export async function waitFor(what: string, check: () => Promise<boolean>, timeoutMs: number, intervalMs = 200): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await Bun.sleep(intervalMs);
  }
  throw new WaitTimeoutError(`Timed out waiting for ${what}`);
}

/**
 * Whether PID 1's `/proc/1/cmdline` shows that the image entrypoint has prepared $HOME and exec'd the sandbox process:
 * `tini -s -- sleep infinity`, or plain `sleep infinity` in images without tini (older or custom ones; runner and
 * sandbox images are deployed separately). tini alone is not enough: a custom image may run the entrypoint itself
 * under tini (`tini -- orch-entry sleep infinity`), where PID 1 is tini while $HOME is still being prepared.
 */
export function isSandboxReady(cmdline: string): boolean {
  return /^(?:(?:[^\0]*\/)?tini\0(?:-[^\0]*\0)*)?sleep\0/.test(cmdline);
}

/**
 * The sandbox image's seccomp launcher (docker/sandbox-omp/orch-guard.c). By absolute path: directories the agent can
 * write come first on the sandbox's PATH.
 */
export const GUARD = "/usr/local/bin/orch-guard";
/** Prints whether the image has the guard; with it, running `echo` under it also proves that the filter installs. */
export const GUARD_PROBE = ["sh", "-c", 'if [ -x "$1" ]; then exec "$1" echo guarded; else echo missing; fi', "orch-probe", GUARD];

/** orch-guard's exit code when it cannot install the filter: retrying does not help. */
const GUARD_UNUSABLE = 125;

export interface GuardProbeLimits {
  /** No new attempt starts after this. */
  totalMs: number;
  /** One attempt; a hanging exec is killed and counts as failed. */
  attemptMs: number;
  intervalMs: number;
}
const GUARD_PROBE_LIMITS: GuardProbeLimits = { totalMs: 30_000, attemptMs: 10_000, intervalMs: 1000 };

/** Runs a process without input to its end. */
export async function capture(proc: SandboxProcess): Promise<{ code: number; stdout: string; stderr: string }> {
  void proc.stdin.close().catch(() => {});
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
}

/** `capture`, killing the process and rejecting after `timeoutMs`. */
async function captureWithin(proc: SandboxProcess, timeoutMs: number): ReturnType<typeof capture> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    timeout.reject(new Error(`no answer within ${timeoutMs} ms`));
    proc.kill();
  }, timeoutMs);
  try {
    return await Promise.race([capture(proc), timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The argv prefix for everything the runner executes in a sandbox, decided once by running `GUARD_PROBE` when the
 * sandbox is ready. `docker exec` and `kubectl exec` bypass the image entrypoint, so its guard covers none of these
 * processes. An image without the guard runs unguarded, with a run-log line. An exec that fails without an answer is
 * retried; without any answer, or when the guard cannot install its filter, this throws rather than run unguarded.
 */
export async function probeGuard(sandbox: Pick<Sandbox, "exec">, log: (text: string) => void, limits: Partial<GuardProbeLimits> = {}): Promise<string[]> {
  const { totalMs, attemptMs, intervalMs } = { ...GUARD_PROBE_LIMITS, ...limits };
  let prefix: string[] = [];
  let lastError = "";
  const attempt = async (): Promise<boolean> => {
    let probe: Awaited<ReturnType<typeof capture>>;
    try {
      probe = await captureWithin(sandbox.exec(GUARD_PROBE, "/"), attemptMs);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      return false;
    }
    const answer = probe.stdout.trim();
    if (probe.code === 0 && answer === "guarded") {
      prefix = [GUARD];
      return true;
    }
    if (probe.code === 0 && answer === "missing") {
      log(`The sandbox image has no ${GUARD}: forbidden syscalls are not blocked in this run. Rebuild orch/sandbox-omp, or the custom image FROM it.`);
      return true;
    }
    lastError = `exit code ${probe.code}: ${probe.stderr.trim() || answer || "no output"}`;
    if (probe.code === GUARD_UNUSABLE) throw new Error(`The sandbox's syscall guard does not work (${lastError})`);
    return false;
  };
  try {
    await waitFor("the syscall guard check", attempt, totalMs, intervalMs);
  } catch (err) {
    if (!(err instanceof WaitTimeoutError)) throw err;
    throw new Error(`Could not check the sandbox for its syscall guard (${lastError})`);
  }
  return prefix;
}

/** `host:port` with IPv6 literals bracketed, for URLs and listen addresses. */
export function hostPort(host: string, port: number): string {
  return `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

/** `http://host:port` with IPv6 literals bracketed. */
export function hostUrl(host: string, port: number): string {
  return `http://${hostPort(host, port)}`;
}
