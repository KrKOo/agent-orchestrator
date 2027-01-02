import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ulid } from "ulid";
import { ATTACHMENTS_MAX } from "@orch/protocol";
import { ATTACHMENTS_DIR, AttachmentError, AttachmentStore, streamAttachment, type TransferGuard } from "../src/attachments";
import { type Sandbox, type SandboxProcess, sinkToWritable } from "../src/sandbox/types";

// The loopback server must not go through a proxy the environment configures (`HTTP_PROXY` with an empty
// `NO_PROXY` would answer the runner's request with 403); Bun reads `NO_PROXY` per request.
process.env.NO_PROXY = process.env.no_proxy = "127.0.0.1";

/**
 * A fake sandbox that runs the attachment commands with the real `/bin/sh` in a temp dir standing in for the
 * sandbox's `/home/agent`: the scripts (noclobber, `mv`, `wc`, `rm`) run exactly as in the sandbox image, and the
 * per-run home is private to the test like a docker volume.
 */
class HomeSandbox implements Pick<Sandbox, "exec"> {
  readonly home = mkdtempSync(join(tmpdir(), "orch-att-home-"));
  /** Every argv `exec` got (home mapped), for assertions on paths and secrets. */
  argvs: string[][] = [];
  /** Set to make the next writer (the `cat >` script) exit nonzero before writing anything. */
  failWriter = false;
  /** Resolves when the writer process has exited (the next `cat >`); a test's signal, instead of a guessed wait. */
  readonly writerExited = Promise.withResolvers<number>();
  /** Resolves when the writer process has been spawned: the transfer is in flight from then on. */
  readonly writerStarted = Promise.withResolvers<void>();
  /** Environment of every spawned command (the image's PATH puts agent-writable directories first). */
  env: Record<string, string | undefined> = process.env;

  exec(argv: string[], _cwd: string): SandboxProcess {
    const mapped = argv.map((a) => (a.startsWith("/home/agent") ? this.home + a.slice("/home/agent".length) : a));
    this.argvs.push(mapped);
    const isWriter = mapped.some((a) => a.includes("cat >"));
    if (isWriter) this.writerStarted.resolve();
    if (this.failWriter && isWriter) {
      this.failWriter = false;
      mapped.splice(0, mapped.length, "/bin/sh", "-c", "echo 'disk full' >&2; exit 28", "orch-attachment");
    }
    const proc = Bun.spawn(mapped, { stdin: "pipe", stdout: "pipe", stderr: "pipe", env: this.env });
    if (isWriter) void proc.exited.then((code) => this.writerExited.resolve(code));
    return {
      stdin: sinkToWritable(proc.stdin),
      stdout: proc.stdout,
      stderr: proc.stderr,
      exited: proc.exited,
      kill: () => proc.kill(),
    };
  }

  file(name: string): string {
    return join(this.home, "orch-attachments", name);
  }

  rm() {
    rmSync(this.home, { recursive: true, force: true });
  }
}

const guard = (): TransferGuard => ({ signal: new AbortController().signal, touch() {}, done() {} });
const sandboxPath = (id: string, suffix = "") => `${ATTACHMENTS_DIR}/${id}${suffix}`;

describe("streamAttachment", () => {
  test("binary fidelity: every byte of multi-chunk binary data lands in the published file, and nothing else", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    const chunks = [new Uint8Array([0, 255, 13, 10]), new Uint8Array(70_000).fill(0xab), new Uint8Array([0, 0, 0])];
    const size = chunks.reduce((n, c) => n + c.byteLength, 0);
    const path = await streamAttachment(sandbox, id, size, new Blob(chunks).stream(), guard());
    expect(path).toBe(sandboxPath(id));
    expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    expect(readFileSync(sandbox.file(id))).toEqual(Buffer.concat(chunks));
    // The writer and the directory are the only paths ever named, and neither carries script text.
    expect(sandbox.argvs.every((argv) => argv.includes("orch-attachment"))).toBe(true);
    sandbox.rm();
  });

  test("empty file: published with zero bytes, no staging file", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    const path = await streamAttachment(sandbox, id, 0, new Blob([]).stream(), guard());
    expect(path).toBe(sandboxPath(id));
    expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    expect(readFileSync(sandbox.file(id)).byteLength).toBe(0);
    sandbox.rm();
  });

  test("mismatched byte count: the staging file is removed and no path is returned", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    const pending = streamAttachment(sandbox, id, 5, new Blob([new Uint8Array(3)]).stream(), guard());
    await expect(pending).rejects.toThrow(AttachmentError);
    await expect(pending).rejects.toThrow(/incomplete: got 3 bytes, expected 5/);
    expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    expect(existsSync(sandbox.file(id))).toBe(false);
    sandbox.rm();
  });

  test("premature body end (server closes early) removes the staging file", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    const body = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array(1));
        c.close();
      },
    });
    await expect(streamAttachment(sandbox, id, 10, body, guard())).rejects.toThrow(/incomplete: got 1 bytes, expected 10/);
    expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    expect(existsSync(sandbox.file(id))).toBe(false);
    sandbox.rm();
  });

  test("a preexisting symlink at the staging name is refused, not written through", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    const elsewhere = join(sandbox.home, "elsewhere.txt");
    writeFileSync(elsewhere, "untouched\n");
    mkdirSync(join(sandbox.home, "orch-attachments"));
    symlinkSync(elsewhere, sandbox.file(`${id}.part`));
    await expect(streamAttachment(sandbox, id, 4, new Blob([new Uint8Array(4)]).stream(), guard())).rejects.toThrow();
    expect(readFileSync(elsewhere, "utf8")).toBe("untouched\n");
    expect(existsSync(sandbox.file(id))).toBe(false);
    sandbox.rm();
  });

  test("a symlink to /dev/null and a FIFO at the staging name are refused without blocking or losing bytes", async () => {
    const sandbox = new HomeSandbox();
    mkdirSync(join(sandbox.home, "orch-attachments"));
    try {
      // A symlink to a node that exists: noclobber alone would open it and discard the bytes.
      const toNull = ulid();
      symlinkSync("/dev/null", sandbox.file(`${toNull}.part`));
      await expect(streamAttachment(sandbox, toNull, 4, new Blob([new Uint8Array(4)]).stream(), guard())).rejects.toThrow(
        /Writing the attachment failed: .*staging name is taken/,
      );
      expect(existsSync(sandbox.file(toNull))).toBe(false);
      // A FIFO: the open would block the writer forever; it must be refused before the redirect.
      const fifo = ulid();
      Bun.spawnSync(["mkfifo", sandbox.file(`${fifo}.part`)]);
      await expect(streamAttachment(sandbox, fifo, 4, new Blob([new Uint8Array(4)]).stream(), guard())).rejects.toThrow(
        /Writing the attachment failed: .*staging name is taken/,
      );
      expect(existsSync(sandbox.file(fifo))).toBe(false);
    } finally {
      sandbox.rm();
    }
  });

  test("a symlinked attachments directory (e.g. to the checkout) is refused; nothing lands behind it", async () => {
    const sandbox = new HomeSandbox();
    const checkout = mkdtempSync(join(tmpdir(), "orch-att-checkout-"));
    try {
      symlinkSync(checkout, join(sandbox.home, "orch-attachments"));
      const id = ulid();
      await expect(streamAttachment(sandbox, id, 4, new Blob([new Uint8Array(4)]).stream(), guard())).rejects.toThrow(
        /Cannot create the attachment directory/,
      );
      expect(readdirSync(checkout)).toEqual([]);
    } finally {
      sandbox.rm();
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  test("a directory swapped for a symlink between the directory check and the writer is refused by the writer", async () => {
    // The attack is a rename in the agent's own home between two execs: the directory check passed on a real
    // directory, and by the time the writer opens the staging file the name is a symlink to the checkout. The
    // writer re-checks the directory in its own shell, so nothing lands behind the symlink.
    const sandbox = new HomeSandbox();
    const checkout = mkdtempSync(join(tmpdir(), "orch-att-checkout-"));
    const dir = join(sandbox.home, "orch-attachments");
    const realExec = sandbox.exec.bind(sandbox);
    let swapped = false;
    sandbox.exec = (argv: string[], cwd: string) => {
      const proc = realExec(argv, cwd);
      if (!swapped && argv.some((a) => a.includes("mkdir"))) {
        swapped = true;
        // The directory command has run on a real directory; swap it before the writer's exec.
        void proc.exited.then(() => {
          rmSync(dir, { recursive: true, force: true });
          symlinkSync(checkout, dir);
        });
      }
      return proc;
    };
    const id = ulid();
    try {
      await expect(streamAttachment(sandbox, id, 4, new Blob([new Uint8Array(4)]).stream(), guard())).rejects.toThrow(
        /Writing the attachment failed: attachment directory is not a real directory/,
      );
      expect(swapped).toBe(true);
      expect(readdirSync(checkout)).toEqual([]);
    } finally {
      sandbox.rm();
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  test("a symlink to a directory at the final name is replaced by the file, never followed into the directory", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    const dir = join(sandbox.home, "planted-dir");
    try {
      mkdirSync(join(sandbox.home, "orch-attachments"), { recursive: true });
      mkdirSync(dir);
      symlinkSync(dir, sandbox.file(id));
      expect(await streamAttachment(sandbox, id, 4, new Blob([new Uint8Array(4)]).stream(), guard())).toBe(sandboxPath(id));
      expect(lstatSync(sandbox.file(id)).isFile()).toBe(true);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      sandbox.rm();
    }
  });

  test("a writer that dies before the body's first chunk is reported at once, with its stderr", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    sandbox.failWriter = true;
    // The body's first chunk waits on the test: the writer's failure must not wait for it.
    const first = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        await first.promise;
        controller.enqueue(new Uint8Array(8));
        controller.close();
      },
    });
    try {
      const pending = streamAttachment(sandbox, id, 8, body, guard());
      // The rejection is handled from the start: the transfer ends when the writer exits, before the body's chunk.
      const outcome = pending.then(() => "resolved", (err: Error) => err.message);
      // If the transfer waited for the body instead, the test times out (nothing else releases the body).
      await sandbox.writerExited.promise;
      expect(await outcome).toBe("Writing the attachment failed: disk full");
      first.resolve();
      expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    } finally {
      sandbox.rm();
    }
  });

  test("a hung sandbox command is ended by cancellation", async () => {
    const sandbox = new HomeSandbox();
    const abort = new AbortController();
    // The directory command never exits; the transfer must still end once cancelled.
    const realExec = sandbox.exec.bind(sandbox);
    const started = Promise.withResolvers<void>();
    sandbox.exec = (argv: string[], cwd: string) => {
      if (argv.some((a) => a.includes("mkdir"))) {
        started.resolve();
        const proc = Bun.spawn(["/bin/sh", "-c", "sleep 30", "orch-attachment"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
        return { stdin: sinkToWritable(proc.stdin), stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
      }
      return realExec(argv, cwd);
    };
    const id = ulid();
    const pending = streamAttachment(sandbox, id, 1, new Blob([new Uint8Array(1)]).stream(), { signal: abort.signal, touch() {}, done() {} });
    await started.promise;
    abort.abort(new Error("cancelled"));
    await expect(pending).rejects.toThrow();
    sandbox.rm();
  });
  /** Spawns a process that never exits, for the sandbox command whose argv matches `when`. */
  const hang = (sandbox: HomeSandbox, when: (argv: string[]) => boolean) => {
    const realExec = sandbox.exec.bind(sandbox);
    sandbox.exec = (argv: string[], cwd: string) => {
      if (!when(argv)) return realExec(argv, cwd);
      const proc = Bun.spawn(["/bin/sh", "-c", "sleep 30", "orch-attachment"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      return { stdin: sinkToWritable(proc.stdin), stdout: proc.stdout, stderr: proc.stderr, exited: proc.exited, kill: () => proc.kill() };
    };
  };

  test("a sandbox command that hangs before any cancellation is ended by its deadline", async () => {
    const sandbox = new HomeSandbox();
    // The directory command never exits and nothing cancels: only the command's own deadline ends the call.
    hang(sandbox, (argv) => argv.some((a) => a.includes("mkdir")));
    const id = ulid();
    await expect(
      streamAttachment(sandbox, id, 1, new Blob([new Uint8Array(1)]).stream(), { signal: new AbortController().signal, touch() {}, done() {}, commandTimeoutMs: 200 }),
    ).rejects.toThrow("Sandbox command timed out after 0.2 s");
    expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    sandbox.rm();
  });

  test("a cleanup command that hangs after a cancelled transfer is ended by its deadline", async () => {
    const sandbox = new HomeSandbox();
    const abort = new AbortController();
    // The staging file's removal never exits: the cancelled transfer must still settle, by the deadline.
    hang(sandbox, (argv) => argv.some((a) => a.includes("rm -f")));
    const id = ulid();
    const pending = streamAttachment(sandbox, id, 1, new Blob([new Uint8Array(1)]).stream(), { signal: abort.signal, touch() {}, done() {}, commandTimeoutMs: 200 });
    // Handled from the start: the abort below rejects the transfer, and its cleanup is what hangs.
    const outcome = pending.then(
      () => "resolved",
      (err: Error) => err.message,
    );
    // Cancel with the transfer in flight (the writer running): the path that has a staging file to remove.
    await sandbox.writerStarted.promise;
    abort.abort(new Error("cancelled"));
    // Hangs here (and fails by test timeout) if the cleanup has no deadline.
    expect(await outcome).toBe("cancelled");
    // Nothing is published. Whether the writer had created the staging file before it was killed is a race the
    // test does not control; either way a retry can only be clean or refused, never partial: with a leftover, the
    // exclusive create refuses the taken name instead of writing through it; without one, the transfer completes.
    expect(existsSync(sandbox.file(id))).toBe(false);
    hang(sandbox, () => false);
    const retry = streamAttachment(sandbox, id, 1, new Blob([new Uint8Array(1)]).stream(), { signal: new AbortController().signal, touch() {}, done() {}, commandTimeoutMs: 200 });
    const retried = await retry.then(
      () => "completed",
      (err: Error) => (/staging name is taken/.test(err.message) ? "refused" : `failed: ${err.message}`),
    );
    expect(["completed", "refused"]).toContain(retried);
    // Completed: the staging name was renamed to the final one. Refused: the final name was never created, so the
    // leftover can never be returned as a result.
    expect(existsSync(sandbox.file(id))).toBe(retried === "completed");
    sandbox.rm();
  });

  test("a sandbox writer that stops reading cannot hang the transfer: cancellation still ends it, nothing left behind", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    // The writer accepts the connection, then never reads: the runner's next `flush` (as the real providers' sink
    // awaits it) blocks on the full pipe. The first write being handed over is the signal that the transfer is in
    // flight (no guessed wait).
    const writing = Promise.withResolvers<void>();
    const realExec = sandbox.exec.bind(sandbox);
    sandbox.exec = (argv: string[], cwd: string) => {
      // Only the writer is wedged; the directory, size and remove commands run for real.
      if (!argv.some((a) => a.includes("cat >"))) return realExec(argv, cwd);
      const proc = Bun.spawn(["/bin/sh", "-c", "sleep 30", "orch-attachment"], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const piped = sinkToWritable(proc.stdin).getWriter();
      return {
        stdin: new WritableStream<Uint8Array>({
          async write(chunk) {
            writing.resolve();
            await piped.write(chunk);
          },
          close: () => piped.close(),
          abort: () => piped.abort(),
        }),
        stdout: proc.stdout,
        stderr: proc.stderr,
        exited: proc.exited,
        kill: () => proc.kill(),
      };
    };
    const abort = new AbortController();
    // Chunks as a network body arrives (64 KiB): the first fill the pipe, then a flush blocks on the wedged writer.
    const CHUNK = 64 * 1024;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(CHUNK));
      },
    });
    const pending = streamAttachment(sandbox, id, CHUNK * 400, body, { signal: abort.signal, touch() {}, done() {} });
    // Handled from the start: the abort below rejects it synchronously.
    const outcome = pending.then(() => "resolved", (err: Error) => err.message);
    await writing.promise;
    abort.abort(new Error("cancelled"));
    // Hangs here (and fails by test timeout) if a blocked write cannot be interrupted.
    expect(await outcome).toBe("cancelled");
    expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    expect(existsSync(sandbox.file(id))).toBe(false);
    sandbox.rm();
  });

  test("cancellation mid-transfer stops the transfer and leaves no staging or final file", async () => {
    const sandbox = new HomeSandbox();
    const id = ulid();
    const abort = new AbortController();
    // The body hands over one chunk, then waits for the test to cancel (no timers: the chunk's arrival is the signal).
    const firstChunk = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        controller.enqueue(new Uint8Array(1024));
        firstChunk.resolve();
        await release.promise;
        controller.enqueue(new Uint8Array(1024));
        controller.close();
      },
    });
    const pending = streamAttachment(sandbox, id, 2048, body, { signal: abort.signal, touch() {}, done() {} });
    await firstChunk.promise;
    abort.abort(new Error("cancelled"));
    release.resolve();
    await expect(pending).rejects.toThrow();
    expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    expect(existsSync(sandbox.file(id))).toBe(false);
    sandbox.rm();
  });
});

/**
 * Serves the two fixed routes as the server slice will, with `node:net` framing the download response itself: a
 * wrong or missing `Content-Length` is then testable (`Bun.serve` corrects or drops one it finds on a `Response`).
 * `frame(id)` returns the status line's status, the headers and the body for `GET …/:id`.
 */
function serveAttachments(opts: {
  list?: unknown;
  /** The listing as a lazy body, chunk by chunk on demand (`list` is one buffer otherwise): a store that stops
   * reading early leaves most of it unproduced, which is the proof the read was cut off. */
  listBody?: () => AsyncIterable<Uint8Array>;
  frame?: (id: string) => { status?: number; headers?: Record<string, string>; body: Uint8Array | (() => AsyncIterable<Uint8Array>) };
  /** Loopback requests seen, with their headers, in order. */
  onRequest?: (req: Request) => void;
}) {
  const seen: { method: string; path: string; headers: Headers }[] = [];
  const sockets = new Set<import("node:net").Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    // The runner drops the connection on a cancelled transfer: the server's own write then fails.
    socket.on("error", () => {});
    let buffer = Buffer.alloc(0);
    socket.on("data", async (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      if (!buffer.includes("\r\n\r\n")) return;
      const [requestHead] = buffer.toString("utf8").split("\r\n\r\n");
      const [method, target] = requestHead!.split(" ");
      const headers = new Headers(
        requestHead!.split("\r\n").slice(1).map((line) => {
          const i = line.indexOf(":");
          return [line.slice(0, i).trim().toLowerCase(), line.slice(i + 1).trim()];
        }),
      );
      const path = new URL(target!, "http://127.0.0.1").pathname;
      seen.push({ method: method!, path, headers });
      opts.onRequest?.(new Request(`http://127.0.0.1${path}`, { method: "GET", headers }));
      // `lines`: header lines without their CRLF; the status line and the blank line after the headers are added here,
      // so a response has exactly one blank line before its body (a second one would be the body's first bytes).
      const reply = (status: number, lines: string[], body: Uint8Array) => {
        socket.end(`HTTP/1.1 ${status} ${status === 200 ? "OK" : "X"}\r\n${lines.join("\r\n")}\r\n\r\n${Buffer.from(body).toString("latin1")}`);
      };
      const close = `connection: close`;
      if (/^\/runner\/runs\/[^/]+\/attachments$/.test(path)) {
        if (opts.listBody) {
          const body = opts.listBody();
          socket.write(`HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n${close}\r\n\r\n`);
          void (async () => {
            for await (const chunk of body) {
              // Written only once the previous chunk flushed: production follows the client's pace.
              if (!socket.write(chunk)) await new Promise<void>((r) => socket.once("drain", r));
            }
            socket.end();
          })().catch(() => {});
          return;
        }
        const body = Buffer.from(JSON.stringify(opts.list ?? { attachments: [] }));
        return reply(200, ["content-type: application/json", `content-length: ${body.byteLength}`, close], body);
      }
      const m = /^\/runner\/runs\/[^/]+\/attachments\/([^/]+)$/.exec(path);
      if (!m || !opts.frame) return reply(404, ["content-length: 0", close], new Uint8Array());
      const f = opts.frame(m[1]!);
      const status = f.status ?? 200;
      const responseHead = Object.entries({ "content-type": "application/octet-stream", connection: "close", ...f.headers })
        .map(([k, v]) => `${k}: ${v}`)
        .join("\r\n");
      socket.write(`HTTP/1.1 ${status} ${status === 200 ? "OK" : "X"}\r\n${responseHead}\r\n\r\n`);
      const { body } = f;
      if (typeof body === "function") {
        // Honours the socket's backpressure, so this server's own write queue never grows with the file.
        for await (const chunk of body()) {
          if (!socket.write(chunk)) {
            const { promise, resolve } = Promise.withResolvers<void>();
            socket.once("drain", resolve);
            await promise;
          }
        }
        socket.end();
      } else {
        socket.end(Buffer.from(body));
      }
    });
  });
  return new Promise<{ origin: string; seen: typeof seen; stop: () => void }>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        origin: `http://127.0.0.1:${port}`,
        seen,
        stop: () => {
          for (const s of sockets) s.destroy();
          server.close();
        },
      });
    });
  });
}

/** A frame of `bytes` with its exact length. */
const exact = (bytes: Uint8Array[]) => {
  const body = Buffer.concat(bytes);
  return { headers: { "content-length": String(body.byteLength) }, body };
};

describe("AttachmentStore", () => {
  test("list: fixed route, bearer header, validated bounded metadata; duplicate display names keep separate ids", async () => {
    const a = ulid();
    const b = ulid();
    const srv = await serveAttachments({
      list: { attachments: [{ id: a, name: "report.pdf", size: 0 }, { id: b, name: "report.pdf", size: 12 }] },
    });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      const list = await store.list();
      expect(list.attachments.map((x) => x.id)).toEqual([a, b]);
      expect(list.attachments.map((x) => x.size)).toEqual([0, 12]);
      expect(srv.seen).toEqual([{ method: "GET", path: "/runner/runs/RUN1/attachments", headers: expect.any(Headers) }]);
      expect(srv.seen[0]!.headers.get("authorization")).toBe("Bearer runner-secret");
      // No byte of the listing is a path, and the token is in the header only: never in a URL or argv.
      expect(sandbox.argvs).toEqual([]);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("download: streams bytes into the sandbox by id, the token in the header only", async () => {
    const id = ulid();
    const bytes = [new Uint8Array(1000).fill(1), new Uint8Array(50_000).fill(2)];
    const srv = await serveAttachments({ frame: () => exact(bytes) });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      expect(await store.download(id)).toBe(sandboxPath(id));
      expect(readFileSync(sandbox.file(id))).toEqual(Buffer.concat(bytes));
      expect(srv.seen.map((s) => s.path)).toEqual([`/runner/runs/RUN1/attachments/${id}`]);
      expect(srv.seen[0]!.headers.get("authorization")).toBe("Bearer runner-secret");
      // Nothing the sandbox runs names the token or the server.
      const argvText = JSON.stringify(sandbox.argvs);
      expect(argvText).not.toContain("runner-secret");
      expect(argvText).not.toContain("127.0.0.1");
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("redirects are refused: the runner never follows one to another host", async () => {
    const id = ulid();
    const elsewhere = await serveAttachments({ frame: () => exact([new Uint8Array(4)]) });
    const srv = await serveAttachments({ frame: () => ({ status: 302, headers: { location: `${elsewhere.origin}/runner/runs/RUN1/attachments/${id}` }, body: new Uint8Array() }) });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      await expect(store.download(id)).rejects.toThrow(/Downloading attachment .* failed/);
      expect(elsewhere.seen).toEqual([]);
      expect(existsSync(sandbox.file(id))).toBe(false);
    } finally {
      srv.stop();
      elsewhere.stop();
      sandbox.rm();
    }
  });

  test("a refused id never reaches the server; a missing file is an error, never a path", async () => {
    const srv = await serveAttachments({ frame: () => ({ status: 404, body: new Uint8Array() }) });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      // Not ULIDs (wrong length, characters outside Crockford's alphabet, a path, an empty string).
      for (const bad of ["../etc/passwd", "01MB1PWATBEV3670SB5QS92VD", "01MB1PWATBEV3670SB5QS92VD5I", "", "01MB1PWATBEV3670SB5QS92VD5/../../x", "a".repeat(26)]) {
        await expect(store.download(bad)).rejects.toThrow(/Invalid attachment id/);
      }
      expect(srv.seen).toEqual([]);
      const good = ulid();
      await expect(store.download(good)).rejects.toThrow(/HTTP 404/);
      expect(existsSync(sandbox.file(good))).toBe(false);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("a body shorter than its Content-Length (server closes early) is refused and leaves nothing behind", async () => {
    const id = ulid();
    // Fewer bytes arrive than declared: the client reads the body as failed (a premature close), never as complete.
    // More bytes than declared cannot be observed through HTTP: the client reads exactly Content-Length.
    const srv = await serveAttachments({
      frame: () => ({ headers: { "content-length": "10" }, body: new Uint8Array(3) }),
    });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      const first = store.download(id);
      await expect(first).rejects.toThrow(/Downloading the attachment failed: ECONNRESET/);
      expect(existsSync(sandbox.file(id))).toBe(false);
      expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
      // A retry after the failed transfer starts over: the failure is not remembered.
      await expect(store.download(id)).rejects.toThrow(AttachmentError);
      expect(srv.seen.filter((s) => s.path.endsWith(`/${id}`)).length).toBe(2);
      expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("a body without Content-Length (chunked) is refused before anything is written", async () => {
    const id = ulid();
    const srv = await serveAttachments({ frame: () => ({ headers: { "transfer-encoding": "chunked" }, body: new Uint8Array(4) }) });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      await expect(store.download(id)).rejects.toThrow(/no Content-Length/);
      // Nothing ran in the sandbox: the id was never published, so there is no file to check, and the body was
      // refused before the writer started.
      expect(sandbox.argvs).toEqual([]);
      expect(existsSync(sandbox.file(id))).toBe(false);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("retry after a failed transfer downloads again: no stale failure, no stale success", async () => {
    const id = ulid();
    let attempts = 0;
    const srv = await serveAttachments({
      frame: () => {
        attempts++;
        // First attempt: the writer in the sandbox dies (disk full); the server's bytes were fine.
        return exact([new Uint8Array(8)]);
      },
    });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      sandbox.failWriter = true;
      await expect(store.download(id)).rejects.toThrow(/Writing the attachment failed: .*disk full/);
      expect(existsSync(sandbox.file(`${id}.part`))).toBe(false);
      expect(attempts).toBe(1);
      // A published file from a failed attempt would be a stale success: none exists.
      expect(existsSync(sandbox.file(id))).toBe(false);
      // The retry transfers again and publishes.
      expect(await store.download(id)).toBe(sandboxPath(id));
      expect(attempts).toBe(2);
      expect(readFileSync(sandbox.file(id))).toEqual(Buffer.alloc(8));
      // A third call reuses the file still in the sandbox (checked there, not remembered).
      expect(await store.download(id)).toBe(sandboxPath(id));
      expect(attempts).toBe(2);
      // Removed by the agent: downloaded again, never a stale success.
      rmSync(sandbox.file(id));
      expect(await store.download(id)).toBe(sandboxPath(id));
      expect(attempts).toBe(3);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("concurrent downloads of one id share a single transfer", async () => {
    const id = ulid();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let requests = 0;
    const srv = await serveAttachments({
      frame: () => {
        requests++;
        return {
          headers: { "content-length": "6" },
          body: () => {
            const iter = (async function* () {
              started.resolve();
              await release.promise;
              yield new Uint8Array(6);
            })();
            return iter;
          },
        };
      },
    });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      const first = store.download(id);
      await started.promise;
      const second = store.download(id);
      release.resolve();
      expect(await Promise.all([first, second])).toEqual([sandboxPath(id), sandboxPath(id)]);
      expect(requests).toBe(1);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("multi-chunk stress: 4,000 chunks (256 MiB) stream with no memory growth by transfer size", async () => {
    const id = ulid();
    const CHUNK = 64 * 1024;
    const COUNT = 4_000;
    let served = 0;
    // RSS sampled while chunks flow (the lazy generator runs in this process, as the runner does): a buffer that
    // grows with the transfer shows up here, where a sample taken only after the transfer would miss it.
    let peakRss = 0;
    const srv = await serveAttachments({
      frame: () => ({
        headers: { "content-length": String(COUNT * CHUNK) },
        body: () =>
          (async function* () {
            for (let i = 0; i < COUNT; i++) {
              served++;
              if (i % 100 === 0) peakRss = Math.max(peakRss, process.memoryUsage.rss());
              yield new Uint8Array(CHUNK).fill(i & 0xff);
            }
          })(),
      }),
    });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      const before = process.memoryUsage.rss();
      expect(await store.download(id)).toBe(sandboxPath(id));
      peakRss = Math.max(peakRss, process.memoryUsage.rss());
      expect(statSync(sandbox.file(id)).size).toBe(COUNT * CHUNK);
      expect(served).toBe(COUNT);
      // 256 MiB streamed; the peak stays within a few chunks' worth of overhead (V8 may keep some pages).
      expect(peakRss - before).toBeLessThan(64 * 1024 * 1024);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  }, 60_000);

  test("a regular file the agent planted at the final name is not a download: it is replaced, never returned as is", async () => {
    const id = ulid();
    const srv = await serveAttachments({ frame: () => exact([new Uint8Array(8).fill(7)]) });
    const sandbox = new HomeSandbox();
    try {
      mkdirSync(join(sandbox.home, "orch-attachments"), { recursive: true });
      // A plausible planted file: right size, regular, not a symlink. The store never published this id.
      writeFileSync(sandbox.file(id), Buffer.alloc(8));
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      expect(await store.download(id)).toBe(sandboxPath(id));
      expect(srv.seen.filter((s) => s.path.endsWith(`/${id}`)).length).toBe(1);
      expect(readFileSync(sandbox.file(id))).toEqual(Buffer.alloc(8, 7));
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });
  test("a directory swapped for a symlink after a download is not reused: no stale success from behind it", async () => {
    const id = ulid();
    const srv = await serveAttachments({ frame: () => exact([new Uint8Array(8).fill(7)]) });
    const sandbox = new HomeSandbox();
    const checkout = mkdtempSync(join(tmpdir(), "orch-att-checkout-"));
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      expect(await store.download(id)).toBe(sandboxPath(id));
      // The agent replaces the directory with a symlink to the checkout and plants a right-size regular file
      // there: the reuse check must see the directory is no longer real, refuse, and transfer again, which the
      // transfer path refuses too. The planted file is never returned as the download.
      const dir = join(sandbox.home, "orch-attachments");
      rmSync(dir, { recursive: true, force: true });
      symlinkSync(checkout, dir);
      writeFileSync(join(checkout, id), Buffer.alloc(8, 9));
      await expect(store.download(id)).rejects.toThrow(/Cannot create the attachment directory/);
      expect(readFileSync(join(checkout, id))).toEqual(Buffer.alloc(8, 9));
      // The reuse check failed, so the store transferred again: one more request, then the transfer path refused
      // the directory before any byte was written behind the symlink.
      expect(srv.seen.filter((s) => s.path.endsWith(`/${id}`)).length).toBe(2);
    } finally {
      srv.stop();
      sandbox.rm();
      rmSync(checkout, { recursive: true, force: true });
    }
  });

  test("the documented ws:// and wss:// serverUrl are requested over http(s) on the same host and port", async () => {
    const id = ulid();
    const srv = await serveAttachments({ frame: () => exact([new Uint8Array(4)]) });
    const sandbox = new HomeSandbox();
    const host = srv.origin.slice("http://".length);
    try {
      // `ws:` (the config default): a real round trip to the loopback server over http.
      const ws = new AttachmentStore({ serverUrl: `ws://${host}/runner/ws`, token: "runner-secret" }, sandbox, "RUN-ws", new AbortController().signal);
      expect(await ws.list()).toEqual({ attachments: [] });
      expect(await ws.download(id)).toBe(sandboxPath(id));
      expect(readFileSync(sandbox.file(id))).toEqual(Buffer.alloc(4));
      // `wss:` (the example configs): the loopback server speaks no TLS, so the URLs are checked through the
      // fetch seam instead: the scheme changes, host, port and the fixed route stay.
      const requested: string[] = [];
      const recordingFetch = Object.assign(
        async (input: URL | RequestInfo) => {
          requested.push(String(input));
          return new Response('{"attachments":[]}', { status: 200, headers: { "content-type": "application/json" } });
        },
        { preconnect: fetch.preconnect },
      );
      const wss = new AttachmentStore({ serverUrl: `wss://${host}/runner/ws`, token: "runner-secret" }, sandbox, "RUN-wss", new AbortController().signal, recordingFetch);
      await wss.list();
      await wss.download(ulid()).catch(() => {});
      expect(requested).toEqual([`https://${host}/runner/runs/RUN-wss/attachments`, expect.stringMatching(/^https:\/\/[^/]+\/runner\/runs\/RUN-wss\/attachments\/[0-9A-HJKMNP-TV-Z]{26}$/)]);
      expect(srv.seen.map((s) => s.path)).toEqual(["/runner/runs/RUN-ws/attachments", `/runner/runs/RUN-ws/attachments/${id}`]);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("a listing over METADATA_MAX_BYTES is refused and its body is not read to the end", async () => {
    // Built in pieces, never as one string: 2 MiB of entries, well over the 1 MiB bound.
    const entry = { id: ulid(), name: "a".repeat(200), size: 1 };
    const chunk = new TextEncoder().encode(JSON.stringify(entry).slice(0, -1) + "},");
    const TOTAL = Math.ceil((2 * 1024 * 1024) / chunk.byteLength);
    let produced = 0;
    const srv = await serveAttachments({
      listBody: () =>
        (async function* () {
          yield new TextEncoder().encode('{"attachments":[');
          for (let i = 0; i < TOTAL; i++) {
            produced++;
            yield chunk;
          }
          yield new TextEncoder().encode("]}");
        })(),
    });
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      // Refused at the bound, before any parsing: the body is over 2 MiB and the store held at most the bound plus
      // one chunk of it. (How much of it the loopback server managed to produce before the store dropped the
      // connection depends on the socket buffers, so it is asserted nowhere.)
      await expect(store.list()).rejects.toThrow("Listing attachments failed: response too large");
      expect((TOTAL + 2) * chunk.byteLength).toBeGreaterThan(2 * 1024 * 1024);
      expect(produced).toBeGreaterThan(0);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("a listing with more than ATTACHMENTS_MAX entries is refused", async () => {
    // Built in pieces: one entry at a time into the array, never a string of the whole body.
    const attachments: unknown[] = [];
    for (let i = 0; i <= ATTACHMENTS_MAX; i++) attachments.push({ id: ulid(), name: `f${i}`, size: 0 });
    // The server reads `opts` on every request, so the listing can change between the two calls below.
    const opts: { list?: unknown } = { list: { attachments } };
    const srv = await serveAttachments(opts);
    const sandbox = new HomeSandbox();
    try {
      const store = new AttachmentStore({ serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" }, sandbox, "RUN1", new AbortController().signal);
      await expect(store.list()).rejects.toThrow("Listing attachments failed: unexpected response shape");
      // Exactly the bound is accepted (1001 entries each ~70 bytes stay far below the byte bound).
      opts.list = { attachments: attachments.slice(0, ATTACHMENTS_MAX) };
      expect((await store.list()).attachments).toHaveLength(ATTACHMENTS_MAX);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("finished requests leave no timer or parent listener behind", async () => {
    const srv = await serveAttachments({ list: { attachments: [] } });
    const sandbox = new HomeSandbox();
    // `AbortSignal` offers no listener count, so a stand-in records every add and remove.
    const counted = new EventTarget();
    const add = counted.addEventListener.bind(counted);
    const remove = counted.removeEventListener.bind(counted);
    let listeners = 0;
    counted.addEventListener = (...args: Parameters<EventTarget["addEventListener"]>) => {
      listeners++;
      return add(...args);
    };
    counted.removeEventListener = (...args: Parameters<EventTarget["removeEventListener"]>) => {
      listeners--;
      return remove(...args);
    };
    try {
      const store = new AttachmentStore(
        { serverUrl: `${srv.origin}/runner/ws`, token: "runner-secret" },
        sandbox,
        "RUN1",
        // The store only adds and removes `abort` listeners; the stand-in counts them.
        counted as unknown as AbortSignal,
      );
      for (let i = 0; i < 50; i++) expect(await store.list()).toEqual({ attachments: [] });
      expect(listeners).toBe(0);
    } finally {
      srv.stop();
      sandbox.rm();
    }
  });

  test("helpers run by absolute path: nothing is resolved through the agent-writable PATH", async () => {
    const sandbox = new HomeSandbox();
    // Like the image: the agent's own bin directory comes first on PATH, holding a `cat`/`mv`/`rm`/`wc`/`mkdir`
    // it planted. Each logs when run; the transfer must run none of them.
    const planted = join(sandbox.home, ".local", "bin");
    mkdirSync(planted, { recursive: true });
    const log = join(sandbox.home, "planted.log");
    for (const name of ["cat", "mv", "rm", "wc", "mkdir"]) {
      writeFileSync(join(planted, name), `#!/bin/sh\necho planted-${name} >> "${log}"\nexit 99\n`, { mode: 0o755 });
    }
    sandbox.env = { ...process.env, PATH: `${planted}:${process.env.PATH}` };
    // The stand-in is honest: through this PATH the shell does find the planted programs (that call is ours, so
    // its log line is cleared before the transfer runs).
    expect(Bun.spawnSync(["cat"], { env: sandbox.env }).exitCode).toBe(99);
    expect(existsSync(log)).toBe(true);
    rmSync(log);
    const id = ulid();
    try {
      expect(await streamAttachment(sandbox, id, 4, new Blob([new Uint8Array(4)]).stream(), guard())).toBe(sandboxPath(id));
      expect(existsSync(log)).toBe(false);
      expect(readFileSync(sandbox.file(id)).byteLength).toBe(4);
    } finally {
      sandbox.rm();
    }
  });
});
