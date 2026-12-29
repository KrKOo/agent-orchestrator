// Task attachments (issue #157), runner side. The bytes never reach the model context on their own: an agent gets a
// bounded listing only through `list_task_attachments`, and a file only when it calls `download_task_attachment`
// with an id from that listing. The runner, not the sandbox, talks to the server with the runner credential; the
// sandbox gets the bytes through the stdin of a process the runner starts in the sandbox's private home, so the
// credential never enters the sandbox and nothing of the file is buffered whole on the host.
import { ATTACHMENT_ID_RE, TaskAttachmentsResponse } from "@orch/protocol";
import type { RunnerConfig } from "./config";
import type { Sandbox, SandboxProcess } from "./sandbox/types";

/** Where the published files live inside the sandbox: `$HOME/orch-attachments/<id>`, beside, never inside, a checkout. */
export const ATTACHMENTS_DIR = "/home/agent/orch-attachments";
/** Cancels on run cancel or stall; `touch` marks progress (each chunk) to keep a long transfer alive. */
export interface TransferGuard {
  signal: AbortSignal;
  touch(): void;
  /** Ends the guard: clears its timer and its listener on the parent signal; call when the request is over. */
  done(): void;
  /** Deadline of one sandbox command (undefined: the production default). Tests pass a short one. */
  commandTimeoutMs?: number;
}

/**
 * The helpers run by absolute path: the sandbox's `PATH` starts in directories the agent writes (`$HOME/.local/bin`,
 * its own mise shims), so a bare `cat`/`mv`/`rm`/`wc`/`mkdir` could be the agent's own program. `test` and `set`
 * are builtins of `/bin/sh` itself, and the redirect `>` is the shell's own.
 */
const CAT = "/usr/bin/cat";
const MV = "/usr/bin/mv";
const RM = "/usr/bin/rm";
const WC = "/usr/bin/wc";
const MKDIR = "/usr/bin/mkdir";
const SH = "/bin/sh";

/**
 * The writer. `$1` is a runner-built absolute path under `ATTACHMENTS_DIR` (opaque ULIDs only, checked with
 * `ATTACHMENT_ID_RE` first); it is a positional argument, never script text.
 *
 * The file is created exclusively: `test ! -e && test ! -L` refuses every preexisting node at the name (a regular
 * file, a symlink even a dangling one, a FIFO that would block the open, a directory) before the redirect, and
 * `set -C` (noclobber) is the backstop for a regular file created in between. A symlink to a target that exists
 * (e.g. `/dev/null`) would otherwise be opened and the bytes discarded: `noclobber` does not cover that case on
 * every shell. A same-uid process racing the check is the sandbox's own isolation, not more.
 *
 * The staging name ends in `.part`; the rename to the final name is atomic on the same filesystem.
 */
/**
 * `$1` is the staging path, `$2` its directory. The directory is checked in the writer's own shell, right before
 * the exclusive create: the check in `DIR_SCRIPT` ran in an earlier exec, and the agent can rename its own home's
 * directories between two execs, which would point the open into the checkout. Checking here narrows the window
 * to this shell's own instruction order.
 */
const WRITER_SCRIPT = `umask 077; if [ ! -d "$2" ] || [ -L "$2" ]; then echo "attachment directory is not a real directory" >&2; exit 74; fi; if [ -e "$1" ] || [ -L "$1" ]; then echo "staging name is taken" >&2; exit 73; fi; set -C; ${CAT} > "$1"`;
/** Removes `$1` (a staging file left by a failed transfer). */
const REMOVE_SCRIPT = `${RM} -f -- "$1"`;
/** Byte count of `$1`, printed alone. */
const SIZE_SCRIPT = `${WC} -c < "$1"`;
/** Makes `$1` if missing, then refuses it unless it is a real directory: a symlink to a checkout would put the bytes in the repo. */
const DIR_SCRIPT = `umask 077; ${MKDIR} -p -- "$1" && [ -d "$1" ] && [ ! -L "$1" ]`;
/**
 * Whether `$3` is a real directory (not a symlink: the agent could have swapped it for the checkout after the
 * download) and `$1` in it is a regular file (not a symlink) of exactly `$2` bytes; prints `yes` when both hold.
 * One exec, so the directory cannot change between its check and the file's.
 */
const FILE_SCRIPT = `[ -d "$3" ] && [ ! -L "$3" ] && [ -f "$1" ] && [ ! -L "$1" ] && [ "$(${WC} -c < "$1")" = "$2" ] && echo yes`;

export class AttachmentError extends Error {}

/**
 * Streams `body` into `sandbox` under `ATTACHMENTS_DIR`, as `<id>.part` while in flight and `<id>` once complete.
 * One chunk is in flight at a time (`sink.write` + `flush` await the pipe, so a slow writer throttles the read:
 * memory stays at the chunk size whatever the file size), and the byte count is compared with `size` and with
 * the sandbox's own count of the published file before the path is returned. On any failure, cancellation or
 * mismatch the writer is killed and the staging file removed: nothing partial is left to read, and the next call
 * starts clean.
 */
export async function streamAttachment(
  sandbox: Pick<Sandbox, "exec">,
  id: string,
  size: number,
  body: ReadableStream<Uint8Array>,
  guard: TransferGuard,
): Promise<string> {
  const { signal: abort } = guard;
  if (!ATTACHMENT_ID_RE.test(id)) throw new AttachmentError("Invalid attachment id");
  const staging = `${ATTACHMENTS_DIR}/${id}.part`;
  const final = `${ATTACHMENTS_DIR}/${id}`;
  abort.throwIfAborted();

  // `mkdir -p` of the runner-named dir: the home is the agent's, so the dir may already exist (an earlier
  // download); `-p` is idempotent. A symlink at the dir name is refused: `mkdir -p` accepts one, and a link to
  // the writable checkout would put the bytes in the repository, which the task forbids.
  const made = await sandboxCommand(sandbox, DIR_SCRIPT, abort, guard.commandTimeoutMs, ATTACHMENTS_DIR);
  if (made.code !== 0) {
    throw new AttachmentError(`Cannot create the attachment directory: ${made.stderr.trim() || `exit ${made.code}`}`);
  }

  let proc: SandboxProcess | undefined;
  // The pump's own abort, for the writer's failure below; the transfer's `abort` is chained onto it.
  const pumpAbort = new AbortController();
  const onAbort = () => pumpAbort.abort(abort.reason);
  try {
    proc = sandbox.exec([SH, "-c", WRITER_SCRIPT, "orch-attachment", staging, ATTACHMENTS_DIR], "/");
    // `getWriter` and one awaited write per chunk: the pipe buffers what the kernel gives it and the next read
    // of the body waits until that write flushed, so the runner holds one chunk at a time whatever the size.
    const stdin = proc.stdin.getWriter();
    const bodyReader = body.getReader();
    if (abort.aborted) onAbort();
    else abort.addEventListener("abort", onAbort, { once: true });
    let writerThrew: unknown = null;
    const writer = (async () => {
      try {
        for (;;) {
          // Raced against the pump's abort: a write blocked on a sandbox writer that stopped reading never settles
          // by itself, and a cancellation or the writer's exit must still end the transfer (the cleanup below
          // then kills the writer).
          const { done, value } = await abortable(bodyReader.read(), pumpAbort.signal);
          if (done) break;
          guard.touch();
          if (value.byteLength > 0) await abortable(stdin.write(value), pumpAbort.signal);
          guard.touch();
        }
        await abortable(stdin.close(), pumpAbort.signal);
      } catch (err) {
        // The body failed (stall, cancel, a dropped connection): end the writer so `cat` exits and the staging
        // file is removed below, rather than leaving it open for a later caller.
        await stdin.abort(err).catch(() => {});
        writerThrew = err;
        throw err;
      }
    })();
    const stderr = new Response(proc.stderr).text();
    // The writer's exit is what matters: a writer that died first turns the next write into EPIPE, whose text would
    // name neither the file nor the cause, so its stderr names the failure instead. Raced against the abort too: a
    // writer that stopped reading never exits on its own, and the transfer must end with the cancellation, not
    // with the writer (the cleanup below kills it).
    // A writer that exits non-zero (disk full) ends the transfer at once: the body pump would otherwise keep
    // waiting for the next chunk, and a slow body would report `stalled` a minute later instead of the cause.
    // Cancelling the reader is not enough on its own: a `pull` already waiting stays pending, so the pump's
    // abort ends its current read; the reader is cancelled so the server sees the transfer dropped.
    void proc.exited.then(
      (code) => {
        if (code !== 0) pumpAbort.abort(new Error("writer exited"));
      },
      () => {},
    );
    void pumpAbort.signal.addEventListener("abort", () => bodyReader.cancel(pumpAbort.signal.reason).catch(() => {}), { once: true });
    const [, err, code] = await abortable(Promise.all([writer.catch((err: unknown) => err), stderr, proc.exited]), abort);
    abort.throwIfAborted();
    if (code !== 0) throw new AttachmentError(`Writing the attachment failed: ${err.trim() || `exit ${code}`}`);
    if (writerThrew !== null) {
      // The body failed (the server closed early, the connection dropped): readable for the agent, like the rest.
      if (writerThrew instanceof AttachmentError) throw writerThrew;
      throw new AttachmentError(`Downloading the attachment failed: ${errorText(writerThrew)}`);
    }

    const counted = await sandboxCommand(sandbox, SIZE_SCRIPT, abort, guard.commandTimeoutMs, staging);
    abort.throwIfAborted();
    if (counted.code !== 0) throw new AttachmentError(`Cannot size the attachment: ${counted.stderr.trim() || `exit ${counted.code}`}`);
    const written = Number(counted.stdout.trim());
    if (!Number.isSafeInteger(written) || written !== size) {
      throw new AttachmentError(`Attachment transfer incomplete: got ${counted.stdout.trim() || "no"} bytes, expected ${size}`);
    }
    // Rename on the same filesystem: readers see the staging name or the complete file, never a partial final one.
    // `-T`: the final name is never treated as a directory, so a planted symlink to one cannot take the file.
    const moved = await sandboxCommand(sandbox, `${MV} -f -T -- "$1" "$2"`, abort, guard.commandTimeoutMs, staging, final);
    if (moved.code !== 0) throw new AttachmentError(`Cannot publish the attachment: ${moved.stderr.trim() || `exit ${moved.code}`}`);
    abort.throwIfAborted();
    return final;
  } catch (err) {
    // A killed `docker exec` client does not kill the in-container writer. The removal below is best-effort
    // against that orphan: if its shell passed its checks but has not opened the file yet, the removal runs on a
    // name that does not exist yet, and the orphan then creates a `.part` with partial bytes that outlives the
    // call. The bound is the exclusive create: the leftover is never returned as a result, and the next attempt
    // is refused (taken name) instead of writing through it. The kill still comes first, so a writer that is
    // already appending cannot keep the file busy while it is removed.
    proc?.kill();
    // Its own signal: the transfer's is aborted by now (that is why it ended), and a command raced against an
    // aborted signal is killed at once, which would leave the staging file in place. The command's own deadline
    // bounds this cleanup.
    await sandboxCommand(sandbox, REMOVE_SCRIPT, new AbortController().signal, guard.commandTimeoutMs, staging).catch(() => {});
    throw err;
  } finally {
    abort.removeEventListener("abort", onAbort);
  }
}

/** Most bytes of a metadata response: well over `ATTACHMENTS_MAX` entries of the longest name. */
const METADATA_MAX_BYTES = 1_048_576;
/** Without progress for this long, a request is stalled (a hung server or writer) and ends; progress resets it. */
const STALL_TIMEOUT_MS = 60_000;

/**
 * Aborts `signal` when the parent aborts or nothing called `touch()` for `STALL_TIMEOUT_MS`. `done()` clears the
 * timer and the parent listener, so a finished request holds neither; a long-lived manager makes one per tool call.
 */
function stallGuard(parent: AbortSignal, commandTimeoutMs?: number): TransferGuard {
  const ctrl = new AbortController();
  // One timer for the whole request, re-armed only when it fires with progress since its last check: a chunk
  // costs a timestamp write, not a timer pair (a multi-GB transfer is tens of thousands of chunks).
  let lastTouch = Date.now();
  let timer: Timer | undefined;
  const arm = () => {
    timer = setTimeout(() => {
      const idle = Date.now() - lastTouch;
      // Still progressing: check again after the remaining idle time, so a stall is detected at the deadline.
      if (idle < STALL_TIMEOUT_MS) arm();
      else ctrl.abort(new Error("stalled"));
    }, STALL_TIMEOUT_MS - (Date.now() - lastTouch));
  };
  arm();
  const onAbort = () => ctrl.abort(parent.reason);
  const done = () => {
    clearTimeout(timer);
    parent.removeEventListener("abort", onAbort);
  };
  ctrl.signal.addEventListener("abort", done, { once: true });
  // A parent that aborted before this call fires no event for a listener added now.
  if (parent.aborted) onAbort();
  else parent.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ctrl.signal,
    touch() {
      lastTouch = Date.now();
    },
    done,
    commandTimeoutMs,
  };
}

/**
 * The runner's access to its run's task's attachments: the fixed routes on the runner's configured server origin,
 * with the runner's own credential, which never enters the sandbox. Per run; `signal` is the run's cancellation.
 */
export class AttachmentStore {
  private readonly inflight = new Map<string, Promise<string>>();
  /** Byte size of each id this store published in the sandbox, for the reuse check. */
  private readonly published = new Map<string, number>();

  constructor(
    private readonly cfg: Pick<RunnerConfig, "serverUrl" | "token">,
    private readonly sandbox: Pick<Sandbox, "exec">,
    private readonly runId: string,
    private readonly signal: AbortSignal,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  /**
   * The HTTP origin of the configured server: `serverUrl` is the runner's WebSocket (`ws:`/`wss:` in every
   * documented config), and the attachment routes are plain HTTP on the same host and port.
   */
  private origin(): string {
    const url = new URL(this.cfg.serverUrl);
    url.protocol = url.protocol === "wss:" ? "https:" : "http:";
    return url.origin;
  }

  private url(path: string): URL {
    return new URL(`${this.origin()}/runner/runs/${encodeURIComponent(this.runId)}/attachments${path}`);
  }

  private async request(path: string, guard: { signal: AbortSignal; touch(): void }): Promise<Response> {
    return this.fetchFn(this.url(path), {
      headers: { authorization: `Bearer ${this.cfg.token}` },
      redirect: "error",
      signal: guard.signal,
    });
  }

  /** The listing, validated and bounded; nothing here is fetched unless the agent asks for it. */
  async list(): Promise<TaskAttachmentsResponse> {
    const guard = stallGuard(this.signal);
    try {
      const res = await this.request("", guard).catch((err: unknown) => {
        throw new AttachmentError(`Listing attachments failed: ${errorText(err)}`);
      });
      if (res.status !== 200) throw new AttachmentError(`Listing attachments failed: HTTP ${res.status}`);
      const text = await boundedText(res, guard.touch, guard.signal);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AttachmentError("Listing attachments failed: invalid JSON");
      }
      const result = TaskAttachmentsResponse.safeParse(parsed);
      if (!result.success) throw new AttachmentError("Listing attachments failed: unexpected response shape");
      return result.data;
    } finally {
      guard.done();
    }
  }

  /**
   * Downloads `id` (which the server listed for this run's task) into the sandbox and returns its path there.
   * The id alone names the attachment: no name, host, URL or destination comes from the server or the agent.
   *
   * A file is reused only when this store published it itself (the ids it published are remembered per run) and it
   * is still a regular, non-symlink file of the published size in the sandbox, checked there every time. That
   * catches a removed, replaced or truncated file, and a retry after a failure transfers again; it does not
   * detect a same-size change in place (the home is the agent's own, and hashing a multi-GB file would cost a
   * whole read). A file the agent planted at the name is not a download and is replaced. Concurrent calls for one
   * id share the transfer; a failed one is forgotten at once, so a retry starts over.
   */
  async download(id: string): Promise<string> {
    if (!ATTACHMENT_ID_RE.test(id)) throw new AttachmentError("Invalid attachment id");
    const published = this.published.get(id);
    if (published !== undefined && (await this.intact(id, published))) return `${ATTACHMENTS_DIR}/${id}`;
    this.published.delete(id);
    const running = this.inflight.get(id);
    if (running) return running;
    const started = this.transfer(id).finally(() => this.inflight.delete(id));
    this.inflight.set(id, started);
    return started;
  }

  /** Whether `<id>` is a regular file (a symlink to one does not count) of exactly `size` bytes in the sandbox. */
  private async intact(id: string, size: number): Promise<boolean> {
    const guard = stallGuard(this.signal);
    try {
      const checked = await sandboxCommand(this.sandbox, FILE_SCRIPT, guard.signal, guard.commandTimeoutMs, `${ATTACHMENTS_DIR}/${id}`, String(size), ATTACHMENTS_DIR);
      return checked.code === 0 && checked.stdout.trim() === "yes";
    } finally {
      guard.done();
    }
  }

  private async transfer(id: string): Promise<string> {
    const guard = stallGuard(this.signal);
    try {
      let res: Response;
      try {
        res = await this.request(`/${id}`, guard);
      } catch (err) {
        throw new AttachmentError(`Downloading attachment ${id} failed: ${errorText(err)}`);
      }
      if (res.status !== 200) throw new AttachmentError(`Downloading attachment ${id} failed: HTTP ${res.status}`);
      const size = contentLength(res);
      if (size === null) throw new AttachmentError("Downloading attachment failed: the server sent no Content-Length");
      if (!res.body) throw new AttachmentError("Downloading attachment failed: empty response body");
      await streamAttachment(this.sandbox, id, size, res.body, guard);
      this.published.set(id, size);
      return `${ATTACHMENTS_DIR}/${id}`;
    } finally {
      guard.done();
    }
  }
}

/** `err`'s message (`Error.message`, else `String(err)`); the stall text names no request detail. */
function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * `promise`, rejected as soon as `signal` aborts when it is still pending: for a wait that nothing else ends (a
 * pipe write to a process that stopped reading). A promise that settled first is left alone; its rejection is
 * then the caller's, which `await`s it.
 */
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  const { promise: raced, reject } = Promise.withResolvers<T>();
  const onAbort = () => reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  // The loser's rejection is handled here: a later failure of the abandoned read or write is no longer anyone's.
  const settled = () => signal.removeEventListener("abort", onAbort);
  promise.then(settled, settled);
  // A signal that aborted before this call fires no event for a listener added now.
  if (signal.aborted) return Promise.reject(signal.reason instanceof Error ? signal.reason : new Error("aborted"));
  signal.addEventListener("abort", onAbort, { once: true });
  return Promise.race([promise, raced]);
}

/** `Content-Length` when it is one non-negative integer; absent, the transfer is refused. */
function contentLength(res: Response): number | null {
  const header = res.headers.get("content-length");
  if (header === null || !/^\d{1,16}$/.test(header)) return null;
  const size = Number(header);
  return Number.isSafeInteger(size) ? size : null;
}

/** The metadata body, cut off past `METADATA_MAX_BYTES` (which then fails validation). */
async function boundedText(res: Response, touch: () => void, signal: AbortSignal): Promise<string> {
  if (!res.body) throw new AttachmentError("Listing attachments failed: empty response body");
  const reader = res.body.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await abortable(reader.read(), signal);
    if (done) break;
    touch();
    total += value.byteLength;
    if (total > METADATA_MAX_BYTES) {
      await reader.cancel();
      throw new AttachmentError("Listing attachments failed: response too large");
    }
    parts.push(value);
  }
  return Buffer.concat(parts, total).toString("utf8");
}

/** Most a sandbox command may take: these are `mkdir`, `wc`, `mv` and `rm` on one path, so long is a wedged client. */
const SANDBOX_COMMAND_TIMEOUT_MS = 30_000;

/**
 * One bounded, stdin-less sandbox command with positional arguments; the caller checks `code`. Every wait is
 * raced against `signal` and against a deadline of its own (`timeoutMs`, the production default otherwise: tests
 * pass a short one), so the process is killed and the call ends when either fires: a hung `docker exec`/`kubectl
 * exec` must never keep a cancelled transfer's cleanup pending.
 */
async function sandboxCommand(
  sandbox: Pick<Sandbox, "exec">,
  script: string,
  signal: AbortSignal,
  timeoutMs: number | undefined,
  ...args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  const limit = timeoutMs ?? SANDBOX_COMMAND_TIMEOUT_MS;
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(limit)]);
  const proc = sandbox.exec([SH, "-c", script, "orch-attachment", ...args], "/");
  void proc.stdin.close().catch(() => {});
  const onAbort = () => proc.kill();
  // A signal that aborted before this call fires no event for a listener added now.
  if (bounded.aborted) onAbort();
  else bounded.addEventListener("abort", onAbort, { once: true });
  try {
    const [stdout, stderr, code] = await abortable(Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]), bounded);
    return { code, stdout, stderr };
  } catch (err) {
    if (bounded.reason instanceof Error && bounded.reason.name === "TimeoutError") {
      throw new AttachmentError(`Sandbox command timed out after ${limit / 1000} s: ${script.slice(0, 40)}`);
    }
    throw err;
  } finally {
    bounded.removeEventListener("abort", onAbort);
  }
}
