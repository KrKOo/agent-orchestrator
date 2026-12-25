import type { NetworkPolicy, SandboxProviderId } from "@orch/protocol";

/** Bind mount; sandboxes mount host paths at `containerPath` (usually the identical path). */
export interface Mount {
  hostPath: string;
  containerPath: string;
  readonly: boolean;
  /** May be skipped by providers that cannot mount the source (kubernetes: outside the data PVC). */
  optional?: boolean;
}

export interface SandboxFile {
  /** Relative path under the sandbox config dir (mounted at `/orch/config`). */
  path: string;
  content: string;
}

export interface CreateSandbox {
  runId: string;
  image: string;
  mounts: Mount[];
  files: SandboxFile[];
  env: Record<string, string>;
  network: NetworkPolicy;
  /** Resolved: the flow's value, else the runner's default. */
  cpus: number;
  memoryMb: number;
  /** Run-log line for the user (e.g. a skipped optional mount). */
  log(text: string): void;
}

export interface SandboxProcess {
  stdin: WritableStream<Uint8Array>;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
  exited: Promise<number>;
  kill(): void;
}

export interface Sandbox {
  exec(argv: string[], cwd: string): SandboxProcess;
  /**
   * Replaces files in the config dir (`/orch/config`, read-only inside the sandbox) atomically: each file is
   * written beside its target and renamed over it, so a process starting meanwhile reads the old or the new file.
   */
  writeFiles(files: SandboxFile[]): Promise<void>;
  /**
   * Idempotent; removes every resource the sandbox created. True once nothing runs in it anymore; false when that is not
   * certain (failures are logged, never thrown): then its processes may still change what is mounted writable.
   */
  destroy(): Promise<boolean>;
}

/** `create` failed with `cause`, and what it had started could not be removed: a `destroy()` that returned false. */
export class SandboxLeftError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "SandboxLeftError";
  }
}

export interface SandboxProvider {
  id: SandboxProviderId;
  /** Host name or IP the sandbox (through its egress proxy) reaches the runner's MCP and gateway ports on. */
  readonly sandboxHost: string;
  /** Removes what it started when it fails; throws a `SandboxLeftError` when that failed too. */
  create(spec: CreateSandbox): Promise<Sandbox>;
  /** Removes sandboxes a previous runner process left behind; failures warn and never throw. True once none is left. */
  reap(): Promise<boolean>;
}

/** Wraps a Bun `FileSink` (spawn stdin) as a web `WritableStream`. */
export function sinkToWritable(sink: { write(chunk: Uint8Array): unknown; flush(): unknown; end(): unknown }): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      sink.write(chunk);
      await sink.flush();
    },
    async close() {
      await sink.end();
    },
    async abort() {
      try {
        await sink.end();
      } catch {
        // already closed
      }
    },
  });
}

/** Mount order for `docker run`: parents before children so nested overlays apply. */
export function sortMountsByDepth(mounts: Mount[]): Mount[] {
  const depth = (p: string) => p.split("/").filter(Boolean).length;
  return [...mounts].sort((a, b) => depth(a.containerPath) - depth(b.containerPath));
}
