import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { dirname, join, normalize } from "node:path";
import type { SandboxFile } from "./types";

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

/** `host:port` with IPv6 literals bracketed, for URLs and listen addresses. */
export function hostPort(host: string, port: number): string {
  return `${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}

/** `http://host:port` with IPv6 literals bracketed. */
export function hostUrl(host: string, port: number): string {
  return `http://${hostPort(host, port)}`;
}
